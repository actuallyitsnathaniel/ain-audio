#!/usr/bin/env node
/**
 * Scheduler culling check (01-AUDIT P7) — the real engine in Chromium.
 *
 * schedTick skips clips whose events can't reach the lookahead window. That must never
 * change what's scheduled. A deliberately tricky session (slip, swing, slides, vibrato, muted
 * notes / clips / tracks, drum notes and step patterns, lane mute / solo, clips straddling the
 * brace edges) is bounced offline twice — culling on, and off (`engine._schedCullOff`) — and
 * every voice started is logged: MIDI (pitch, velocity, start time, bends, vibrato window,
 * release time) and drum (lane, velocity, time, kit). The lists must be identical.
 *   A) full bounce   B) loop bounce (brace 20–44)
 *
 *   npm run dev   # then:
 *   node scripts/sched-cull.check.mjs [--base=http://127.0.0.1:3000]
 */
import { chromium } from "playwright";

const arg = process.argv.find((a) => a.startsWith("--base="));
const base = arg ? arg.slice(7) : "http://127.0.0.1:3000";
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ["--autoplay-policy=no-user-gesture-required", "--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(base + "/studio", { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => !!window.__ainEngine?.studioOpen, null, { timeout: 30000 });
const res = await page.evaluate(async () => {
  const e = window.__ainEngine;
  for (let i = 0; i < 100 && e.saveStatus === "hydrating"; i++) await new Promise((r) => setTimeout(r, 20));
  await e.ensureCtx().resume();
    // deterministic pseudo-random session
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const notes = (n, len, tag) => Array.from({ length: n }, (_, j) => ({
      id: tag + "-" + j, pitch: 40 + Math.floor(rnd() * 40), start: Math.floor(rnd() * len * 8) / 8 + (rnd() < 0.2 ? rnd() * 0.1 : 0),
      length: 0.125 + rnd() * 1.5, vel: 0.3 + rnd() * 0.7, ...(rnd() < 0.1 ? { slide: true } : {}), ...(rnd() < 0.08 ? { muted: true } : {}),
    }));
    for (let t = 0; t < 6; t++) {
      const tr = e.addTrack("midi", "m" + t);
      for (let c = 0; c < 5; c++) {
        const len = 4 + Math.floor(rnd() * 12);
        e.addClip(tr.id, {
          startBeat: Math.floor(rnd() * 64 * 4) / 4 + (rnd() < 0.3 ? rnd() * 0.3 : 0), lengthBeats: len + Math.floor(rnd() * 8), loop: rnd() < 0.5,
          ...(rnd() < 0.4 ? { slip: rnd() * 3 } : {}), ...(rnd() < 0.5 ? { swing: 0.5 + rnd() * 0.3 } : {}),
          content: { kind: "midi", clip: { bars: Math.ceil(len / 4), beatsPerBar: 4, notes: notes(10 + Math.floor(rnd() * 30), len, "m" + t + c),
            autos: rnd() < 0.3 ? [{ target: "vibrato", points: [{ beat: 0, value: 0.2 }, { beat: len, value: 0.9 }], rate: 5, intensity: 0.5 }] : [] } },
        });
      }
    }
    for (let t = 0; t < 3; t++) {
      const tr = e.addTrack("drum", "d" + t);
      for (let c = 0; c < 4; c++) {
        const steps = 16 * (1 + Math.floor(rnd() * 2));
        const lanes = ["kick", "snare", "hat", "clap", "tom", "ride", "perc", "crash"];
        const on = {}, accent = {};
        lanes.forEach((l) => { on[l] = Array.from({ length: steps }, () => rnd() < 0.3); accent[l] = Array.from({ length: steps }, () => rnd() < 0.2); });
        const pattern = { steps, beatsPerBar: 4, bpm: 120, swing: 0.5, on, accent, ...(rnd() < 0.4 ? { laneMix: { hat: { mute: false, solo: rnd() < 0.5 }, kick: { mute: rnd() < 0.5, solo: false } } } : {}) };
        const useNotes = rnd() < 0.5;
        e.addClip(tr.id, {
          startBeat: Math.floor(rnd() * 64 * 4) / 4, lengthBeats: steps * 0.25 + Math.floor(rnd() * 8), loop: true,
          ...(rnd() < 0.4 ? { slip: rnd() * 2 } : {}), ...(rnd() < 0.5 ? { swing: 0.5 + rnd() * 0.3 } : {}),
          content: { kind: "drum", pattern, ...(useNotes ? { notes: { bars: steps / 16, beatsPerBar: 4, notes: Array.from({ length: 24 }, (_, j) => ({ id: "dn" + t + c + j, pitch: 36 + Math.floor(rnd() * 8), start: Math.floor(rnd() * steps) * 0.25 + (rnd() < 0.2 ? 0.03 : 0), length: 0.25, vel: 0.4 + rnd() * 0.6, ...(rnd() < 0.1 ? { muted: true } : {}) })), autos: [] } } : {}) },
        });
      }
    }
    // a muted track and a muted clip
    e.arrangement.tracks[2].mute = true;
    e.arrangement.tracks[0].clips[1].muted = true;
    e.setArrangementBpm(240);
  await new Promise((r) => setTimeout(r, 300));
  const log = [];
  const origStart = e.startVoiceAt.bind(e);
  const origDrum = e.voiceDrum.bind(e);
  const origRel = e.releaseVoice.bind(e);
  e.startVoiceAt = (midi, vel, when, sel, bends, autoVib) => {
    const h = origStart(midi, vel, when, sel, bends, autoVib);
    log.push(["v", midi, vel, when, bends ? JSON.stringify(bends) : "", autoVib ? autoVib.startBeat + ":" + autoVib.endBeat : ""]);
    if (h) h.__log = log.length - 1;
    return h;
  };
  e.releaseVoice = (h, when, instant) => {
    if (h && h.__log != null && log[h.__log]) log[h.__log].push("off=" + when);
    return origRel(h, when, instant);
  };
  e.voiceDrum = (lane, when, vel, dest, kitId) => {
    log.push(["d", lane.id, vel, when, kitId]);
    return origDrum(lane, when, vel, dest, kitId);
  };
  const bounce = async (range, cullOff) => {
    e._schedCullOff = cullOff;
    log.length = 0;
    await e.renderMixOffline({ range });
    e._schedCullOff = false;
    return log.map((x) => x.join("|"));
  };
  const out = {};
  out.fullOn = await bounce("full", false);
  out.fullOff = await bounce("full", true);
  e.arrangement.loop = { on: true, start: 20, end: 44 };
  e.loopOn = true;
  e.emit("arrange");
  out.loopOn = await bounce("loop", false);
  out.loopOff = await bounce("loop", true);
  return out;
});
await browser.close();

let fails = 0;
const cmp = (name, a, b) => {
  const same = a.length === b.length && a.every((x, i) => x === b[i]);
  let d = -1;
  if (!same) for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) { d = i; break; }
  console.log((same && a.length > 100 ? "ok:   " : "FAIL: ") + `${name}: ${a.length} voices culled, ${b.length} unculled` + (same ? ", identical" : `, first difference #${d}: ${a[d]} ≠ ${b[d]}`));
  if (!same || a.length <= 100) fails++;
};
cmp("A: full bounce", res.fullOn, res.fullOff);
cmp("B: loop bounce", res.loopOn, res.loopOff);
if (errors.length) { console.log("FAIL: page errors: " + errors.join(" | ")); fails++; }
console.log(fails ? `sched-cull check: ${fails} failure(s)` : "sched-cull check: ok");
process.exit(fails ? 1 : 0);
