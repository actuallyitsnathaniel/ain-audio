#!/usr/bin/env node
/**
 * Offline bounce check (audit B1–B3) — the real engine in Chromium.
 *
 * Builds a session that touches every source kind and a custom Rust/WASM device —
 * a synth MIDI clip, a drum pattern, an audio clip (off), an audio clip in complex
 * warp (Signalsmith worklet), centinel on the audio track, cliplim on the master —
 * then bounces it offline and checks:
 *
 *   1) length is sample-exact (music + FX tail at the live sample rate)
 *   2) it renders faster than realtime, and isn't silent
 *   3) two bounces match to float rounding (seeded randomness, no wall clock, worklet
 *      messages acked before the render moves on). Not bit-exact: Chromium sums
 *      simultaneous inputs of one node in a pointer-ordered set, so a chord or a
 *      drum hit rounds differently run to run (~1e-6 at worst; tolerance 1e-5, −100 dBFS)
 *   3b) pruning off devices from the offline chains changes nothing (same tolerance)
 *   4) the live graph comes back untouched (same context, same master node, timers)
 *   5) a cancel mid-render resolves null and writes nothing
 *   6) the loop range renders one brace pass (+ tail)
 *   7) latency compensation: the bounce lines up sample-for-sample with one that has no
 *      devices at all (cross-correlation lag 0; the default master rack alone delays
 *      ~5,300 samples). A threshold "first sound" would be fooled by linear-phase FIR
 *      pre-ringing, so it's the lag of the best match
 *   11) user verbs mid-render are rejected (audit B8): library preview, the transport bar's lab
 *      play, the piano-roll audition, arrangement play / toggle / seek — all pressed while the
 *      offline context is swapped in. The file matches a clean bounce, and afterwards nothing
 *      claims to be playing (lab play used to start inside the file and then read "playing")
 *   10) every device is exactly transparent off (audit B4): one at a time, built in place
 *      vs pruned to its bypass delay, bit for bit
 *   8) the Rust export stage end to end: bounceMix's actual download parses as WAVE
 *      (24-bit dithered and 32-bit float), its samples match a fresh render (float within
 *      the repeat tolerance, 24-bit within dither + rounding), and the report is sane
 *   9) the safety limiter is the last stage (audit B5): with master volume pushed past
 *      unity the bounce's true peak still holds the ceiling; switched off, it goes over
 *
 *   npm run dev   # then:
 *   node scripts/offline-bounce.check.mjs [--base=http://127.0.0.1:3000]
 */
import { chromium } from "playwright";

const arg = process.argv.find((a) => a.startsWith("--base="));
const base = arg ? arg.slice(7) : "http://127.0.0.1:3000";
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"],
});
const page = await (await browser.newContext()).newPage();
const fails = [];

try {
  await page.goto(base + "/studio", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__ainEngine, null, { timeout: 20000 });
  // the studio route mounts lazily (and twice under dev StrictMode): bounce once it's up,
  // as a user would — from inside the mounted studio
  await page.waitForFunction(() => window.__ainEngine.studioOpen, null, { timeout: 20000 });
  await page.waitForTimeout(500);
  const r = await page.evaluate(async () => {
    // the app's own instance (dev hook in engine.ts) — never import a second copy
    const e = window.__ainEngine;
    for (let i = 0; i < 100 && e.saveStatus === "hydrating"; i++)
      await new Promise((res) => setTimeout(res, 20));
    await e.newProject();
    e.arrangement.bpm = 120;
    e.arrangement.beatsPerBar = 4;
    e.arrangement.tracks = [];
    e.arrangement.loop = { on: false, start: 4, end: 8 };

    // a 2-second stereo tone as an imported buffer (no network)
    const live = e.ensureCtx();
    const sr = live.sampleRate;
    const tone = live.createBuffer(2, sr * 2, sr);
    for (let ch = 0; ch < 2; ch++) {
      const d = tone.getChannelData(ch);
      for (let i = 0; i < d.length; i++)
        d[i] = 0.3 * Math.sin((2 * Math.PI * (220 + 40 * ch) * i) / sr);
    }
    e._importBufs["chk-tone"] = tone;

    const syn = e.addTrack("midi", "synth");
    syn.clips.push({
      id: "c-midi", startBeat: 0, lengthBeats: 8, loop: false,
      content: { kind: "midi", clip: { bars: 2, beatsPerBar: 4, notes: [
        { id: "n1", pitch: 60, start: 0, length: 1, vel: 0.9 },
        { id: "n2", pitch: 64, start: 1, length: 1, vel: 0.8 },
        { id: "n3", pitch: 67, start: 2, length: 2, vel: 0.8 },
        { id: "n4", pitch: 72, start: 4, length: 3, vel: 0.7 },
      ] } },
    });
    const dr = e.addTrack("drum", "drums");
    const pat = structuredClone(e.sequence);
    for (const lane of Object.keys(pat.on)) pat.on[lane] = pat.on[lane].map((_, i) => i % 4 === 0);
    dr.clips.push({ id: "c-drum", startBeat: 0, lengthBeats: 8, loop: true, content: { kind: "drum", pattern: pat } });
    const au = e.addTrack("audio", "audio");
    au.clips.push({ id: "c-aud", startBeat: 1, lengthBeats: 4, loop: false, content: { kind: "audio", bufId: "chk-tone", warpMode: "off" } });
    au.clips.push({ id: "c-warp", startBeat: 5, lengthBeats: 2, loop: false, content: { kind: "audio", bufId: "chk-tone", warpMode: "complex", rootBpm: 120 } });
    e.addTrackDevice(au.id, "centinel");
    e.addMasterDevice("cliplim");

    const liveCtx = e.ctx, liveMaster = e.nodes.master;
    const fxTimerWasOn = !!e._fxTickTimer;
    const hash = (b) => {
      let h = 2166136261 >>> 0;
      for (let ch = 0; ch < b.numberOfChannels; ch++) {
        const u = new Uint32Array(b.getChannelData(ch).buffer.slice(0));
        for (let i = 0; i < u.length; i++) h = Math.imul(h ^ u[i], 16777619) >>> 0;
      }
      return h.toString(16);
    };
    const maxDiff = (x, y) => {
      if (!x || !y || x.length !== y.length) return Infinity;
      let m = 0;
      for (let ch = 0; ch < 2; ch++) {
        const a = x.getChannelData(ch), b = y.getChannelData(ch);
        for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
      }
      return m;
    };
    // lag of `x` against `ref` (±600 samples) maximizing their correlation over 2 s
    const bestLag = (x, ref) => {
      const a = x.getChannelData(0), b = ref.getChannelData(0);
      const n = Math.min(a.length, b.length, Math.round(2 * x.sampleRate)) - 1200;
      let best = 0, bestC = -Infinity;
      for (let L = -600; L <= 600; L++) {
        let c = 0;
        for (let i = 600; i < n; i++) c += a[i + L] * b[i];
        if (c > bestC) { bestC = c; best = L; }
      }
      return best;
    };
    const rms = (b) => {
      let s = 0;
      const d = b.getChannelData(0);
      for (let i = 0; i < d.length; i++) s += d[i] * d[i];
      return Math.sqrt(s / d.length);
    };

    const t0 = performance.now();
    const a = await e.renderMixOffline({ range: "full" });
    const wall = (performance.now() - t0) / 1000;
    const b = await e.renderMixOffline({ range: "full" });
    window.__ainNoPrune = true; // every off device built and neutralized in place
    const np = await e.renderMixOffline({ range: "full" });
    window.__ainNoPrune = false;

    // cancel shortly after the render starts
    const pc = e.renderMixOffline({ range: "full" });
    setTimeout(() => e.cancelBounce(), 30);
    const cancelled = await pc;

    // 11) every user verb pressed mid-render (offline context swapped in) is rejected
    let poked = null;
    const origWarm = e.warmArrangementAsync;
    e.warmArrangementAsync = async function (...args) {
      const res = await origWarm.apply(this, args);
      if (poked === null) {
        poked = !!e._offline;
        e.previewLibrary("chk-tone");
        void e.play();
        e.toggleSequence();
        e.playArrangement(0);
        e.toggleArrangement();
        e.seekArrangement(2);
      }
      return res;
    };
    const cursorBefore = e.insertBeat;
    const leak = await e.renderMixOffline({ range: "full" });
    delete e.warmArrangementAsync;
    await new Promise((res) => setTimeout(res, 300)); // play() is async (it would load a track)
    const afterLeak = {
      poked, lab: e.playing, seq: e.sequencePlaying, preview: e.libraryPreviewing(),
      tp: e.transportState ? e.transportState().tag : "stopped", cursorKept: e.insertBeat === cursorBefore,
    };

    e.arrangement.loop.on = true;
    const lp = await e.renderMixOffline({ range: "loop" });
    e.arrangement.loop.on = false;

    // 7) compensation: the whole default master rack (its STFT devices keep their delay off)
    // + cliplim on, vs no devices at all. Every off device is exact now (filter / comp /
    // disperser got an exact bypass — audit B4). Left out: centinel on a track, whose
    // reported latency is an estimate (its splice delay follows the pitch)
    const savedMaster = e._masterDevices, savedDev = e.arrangement.tracks.map((t) => t.devices);
    for (const t of e.arrangement.tracks) t.devices = [];
    e._masterDevices = savedMaster;
    const comp = await e.renderMixOffline({ range: "full" });
    e._masterDevices = [];
    const bare = await e.renderMixOffline({ range: "full" });
    e._masterDevices = savedMaster;
    e.arrangement.tracks.forEach((t, i) => (t.devices = savedDev[i]));

    return {
      sr,
      expectLen: Math.ceil(e.bounceLengthSec("full") * sr),
      len: a?.length, channels: a?.numberOfChannels, secs: a ? a.length / sr : 0, wall,
      rms: a ? rms(a) : 0, hashA: a && hash(a), hashB: b && hash(b), hashNoPrune: np && hash(np),
      diffAB: maxDiff(a, b), diffPrune: maxDiff(a, np), diffLeak: maxDiff(a, leak), afterLeak,
      lag: comp && bare ? bestLag(comp, bare) : null,
      masterOff: e.masterDevices().filter((d) => d.params?.on === false).length,
      sameCtx: e.ctx === liveCtx, sameMaster: e.nodes.master === liveMaster,
      ctxIsLive: e.ctx instanceof AudioContext, fxTimerOn: !!e._fxTickTimer, fxTimerWasOn,
      bouncing: e.bouncing, cancelledIsNull: cancelled === null,
      loopLen: lp?.length, loopExpect: Math.ceil(e.bounceLengthSec("loop") * sr),
    };
  });
  // 8) bounceMix → the real download → parse
  const parseWav = (buf) => {
    const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const tag = (o) => String.fromCharCode(...buf.subarray(o, o + 4));
    if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not RIFF/WAVE");
    let o = 12, fmt = null, data = null;
    while (o + 8 <= buf.length) {
      const id = tag(o), len = v.getUint32(o + 4, true);
      if (id === "fmt ") fmt = { code: v.getUint16(o + 8, true), ch: v.getUint16(o + 10, true), sr: v.getUint32(o + 12, true), bits: v.getUint16(o + 22, true) };
      if (id === "data") data = { off: o + 8, len };
      o += 8 + len + (len & 1);
    }
    const frames = data.len / (fmt.ch * fmt.bits / 8);
    const L = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      const p = data.off + i * fmt.ch * (fmt.bits / 8);
      L[i] = fmt.bits === 32 ? v.getFloat32(p, true)
        : fmt.bits === 24 ? (((buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16)) << 8) >> 8) / 8388608
        : v.getInt16(p, true) / 32768;
    }
    return { fmt, frames, L, riffOk: v.getUint32(4, true) === buf.length - 8 };
  };
  const exportOnce = async (format) => {
    const [dl, rep] = await Promise.all([
      page.waitForEvent("download", { timeout: 60000 }),
      page.evaluate((format) => window.__ainEngine.bounceMix("chk", { range: "full", format }), format),
    ]);
    const path = await dl.path();
    const { readFileSync } = await import("node:fs");
    return { wav: parseWav(new Uint8Array(readFileSync(path))), rep, name: dl.suggestedFilename() };
  };
  const ref = await page.evaluate(async () => {
    const b = await window.__ainEngine.renderMixOffline({ range: "full" });
    return { L: Array.from(b.getChannelData(0)), sr: b.sampleRate };
  });
  for (const format of ["pcm24", "float32"]) {
    const { wav, rep, name } = await exportOnce(format);
    let maxErr = 0;
    for (let i = 0; i < wav.frames; i++) maxErr = Math.max(maxErr, Math.abs(wav.L[i] - ref.L[i]));
    const lsb = format === "pcm24" ? 1 / 8388608 : 0;
    const tol = format === "pcm24" ? 1.5 * lsb + 1e-5 : 1e-5; // dither ±1 LSB + rounding ½ + repeat
    console.log(`8 ${format}: ${name} ${wav.fmt.bits}-bit ${wav.fmt.sr} Hz, ${wav.frames} frames, max |Δ| vs render ${maxErr.toExponential(1)}; ` +
      `I ${rep.integrated.toFixed(2)} LUFS, LRA ${rep.lra.toFixed(1)} LU, TP ${rep.truePeak.toFixed(2)} dBTP, sample peak ${rep.samplePeak.toFixed(2)} dBFS, clipped ${rep.clipped}`);
    if (!wav.riffOk) fails.push(`8 ${format}: RIFF size wrong`);
    if (wav.fmt.ch !== 2 || wav.fmt.sr !== ref.sr || wav.fmt.bits !== (format === "pcm24" ? 24 : 32) || wav.fmt.code !== (format === "pcm24" ? 1 : 3))
      fails.push(`8 ${format}: header ${JSON.stringify(wav.fmt)}`);
    if (wav.frames !== ref.L.length) fails.push(`8 ${format}: ${wav.frames} frames, render ${ref.L.length}`);
    if (!(maxErr <= tol)) fails.push(`8 ${format}: samples off the render by ${maxErr}`);
    if (!(rep.integrated > -40 && rep.integrated < 0)) fails.push(`8 ${format}: integrated ${rep.integrated}`);
    if (!(rep.truePeak >= rep.samplePeak - 0.01)) fails.push(`8 ${format}: true peak ${rep.truePeak} under sample peak ${rep.samplePeak}`);
  }

  // 9) the ceiling holds after master volume
  const tp = await page.evaluate(async () => {
    const e = window.__ainEngine;
    const vol0 = e.masterVol, lim0 = { ...e.limiter };
    e.setMasterVol(2.0); // +6 dB into the limiter
    e.setLimiter({ on: true, ceiling: -1.5 });
    return { vol0, lim0 };
  });
  const loud = (await exportOnce("float32")).rep;
  await page.evaluate(() => window.__ainEngine.setLimiter({ on: false }));
  const open = (await exportOnce("float32")).rep;
  await page.evaluate(({ vol0, lim0 }) => {
    const e = window.__ainEngine;
    e.setMasterVol(vol0);
    e.setLimiter(lim0);
  }, tp);
  console.log(`9 master +6 dB: limiter on → TP ${loud.truePeak.toFixed(2)} dBTP, sample peak ${loud.samplePeak.toFixed(2)} (ceiling −1.5); off → ${open.truePeak.toFixed(2)} dBTP`);
  if (!(loud.truePeak <= -1.5 + 0.1)) fails.push(`9: true peak ${loud.truePeak} over the −1.5 ceiling`);
  if (!(open.truePeak > -1.5)) fails.push(`9: limiter off but true peak ${open.truePeak} (toggle didn't reach the stage?)`);

  // 10) each default device off, built in place vs pruned — bit for bit, one at a time
  const perDevice = await page.evaluate(async () => {
    const e = window.__ainEngine;
    const saved = e._masterDevices, savedDev = e.arrangement.tracks.map((t) => t.devices);
    for (const t of e.arrangement.tracks) t.devices = [];
    const out = {};
    for (const d of saved) {
      if (d.params?.on !== false) continue;
      e._masterDevices = [d];
      window.__ainNoPrune = false;
      const p = await e.renderMixOffline({ range: "full" });
      window.__ainNoPrune = true;
      const u = await e.renderMixOffline({ range: "full" });
      window.__ainNoPrune = false;
      let m = 0;
      for (let ch = 0; ch < 2; ch++) {
        const a = p.getChannelData(ch), b = u.getChannelData(ch);
        for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
      }
      out[d.type] = m;
    }
    e._masterDevices = saved;
    e.arrangement.tracks.forEach((t, i) => (t.devices = savedDev[i]));
    return out;
  });
  console.log("10 off, built vs pruned (max |Δ|): " + Object.entries(perDevice).map(([k, v]) => `${k} ${v === 0 ? "0" : v.toExponential(1)}`).join(" · "));
  for (const [k, v] of Object.entries(perDevice))
    if (!(v <= 1e-5)) fails.push(`10: ${k} isn't transparent off (Δ ${v})`);

  console.log(JSON.stringify(r, null, 1));
  if (r.len !== r.expectLen) fails.push(`1: length ${r.len} ≠ ${r.expectLen}`);
  if (r.channels !== 2) fails.push(`1: ${r.channels} channels`);
  if (!(r.wall < r.secs)) fails.push(`2: not faster than realtime (${r.wall.toFixed(2)} s for ${r.secs.toFixed(2)} s)`);
  if (!(r.rms > 1e-3)) fails.push(`2: silent (rms ${r.rms})`);
  if (!(r.diffAB <= 1e-5)) fails.push(`3: two bounces differ by ${r.diffAB}`);
  if (!(r.diffPrune <= 1e-5)) fails.push(`3b: pruning off devices changed the render by ${r.diffPrune}`);
  const L = r.afterLeak;
  if (!L.poked) fails.push("11: the verbs weren't pressed mid-render (harness)");
  if (!(r.diffLeak <= 1e-5)) fails.push(`11: verbs pressed mid-render got into the file (Δ ${r.diffLeak})`);
  if (L.lab || L.seq || L.preview || L.tp !== "stopped") fails.push(`11: after the bounce something claims to play ${JSON.stringify(L)}`);
  if (!L.cursorKept) fails.push("11: a mid-render seek moved the cursor");
  console.log(`11 verbs mid-render: Δ vs clean ${r.diffLeak.toExponential(1)} · after: ${L.tp}`);
  if (r.lag !== 0) fails.push(`7: bounce is ${r.lag} samples off the device-free one (latency not compensated)`);
  console.log(`repeat Δ ${r.diffAB.toExponential(1)} · prune Δ ${r.diffPrune.toExponential(1)} · lag vs device-free ${r.lag}`);
  console.log(`rendered ${r.secs.toFixed(2)} s in ${r.wall.toFixed(2)} s — ×${(r.secs / r.wall).toFixed(1)} realtime (first render, incl. setup)`);
  if (!r.sameCtx || !r.sameMaster || !r.ctxIsLive) fails.push("4: live graph not restored");
  if (r.fxTimerWasOn && !r.fxTimerOn) fails.push("4: FX tick timer not restarted");
  if (r.bouncing) fails.push("4: still bouncing");
  if (!r.cancelledIsNull) fails.push("5: cancel didn't resolve null");
  if (r.loopLen !== r.loopExpect) fails.push(`6: loop length ${r.loopLen} ≠ ${r.loopExpect}`);
} catch (err) {
  fails.push("threw: " + (err?.stack || err));
} finally {
  await browser.close();
}
if (fails.length) {
  console.error("offline-bounce check: FAIL\n  " + fails.join("\n  "));
  process.exit(1);
}
console.log("offline-bounce check: ok");
