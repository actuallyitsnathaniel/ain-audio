#!/usr/bin/env node
/**
 * Monitor-through-FX check — the real engine in Chromium, with Chrome's fake microphone.
 *
 * Track A (audio, armed) records and carries a cliplim — a fingerprint: through its devices
 * the fake mic's full-scale beep is capped at the ceiling. Track B carries centinel, so track
 * latency compensation pads A.
 *
 *   dry  (monitor on, through fx off): full-scale input on the dry monitor bus, nothing in the mix
 *   fx   (through fx on): the monitor carries the input *capped at A's ceiling* (−20 dB), still
 *        nothing in the mix (the monitor copy skips the master chain), A's PDC pad untouched
 *   edit A's ceiling to −6 dB mid-monitor → the monitor follows (the copy is mirrored)
 *   reported monitor latency grows by centinel's 1024 samples when centinel joins A, and drops
 *   to ~a sung period (~5 ms) when that centinel is switched to Low Latency
 *   A's fader at 0 → monitor silent
 *   off  (through fx off again): full-scale dry monitor again
 *
 * Needs the app to render: copy .env.example → .env.local (public Sanity ids).
 *
 *   npm run dev   # then:
 *   node scripts/monitor-fx.check.mjs [--base=http://127.0.0.1:3000]
 *   CHROME=/path/to/chrome node scripts/monitor-fx.check.mjs   # use a system Chrome
 */
import { chromium } from "playwright";

const arg = process.argv.find((a) => a.startsWith("--base="));
const base = arg ? arg.slice(7) : "http://127.0.0.1:3000";
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: [
    "--autoplay-policy=no-user-gesture-required",
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--no-sandbox",
  ],
});

const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(base + "/studio", { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => !!window.__ainEngine, null, { timeout: 30000 });

const res = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // the app's own instance (dev hook in engine.ts) — never import a second copy
  const engine = window.__ainEngine;
  const ctx = engine.ensureCtx();
  await ctx.resume();
  await engine.ensureSpectralWorklets();
  const a = engine.addTrack("audio");
  const b = engine.addTrack("audio");
  engine.addTrackDevice(b.id, "centinel");
  engine.addTrackDevice(a.id, "cliplim");
  const clip = engine.trackDevices(a.id).find((d) => d.type === "cliplim");
  const ceiling = (db) =>
    engine.setTrackDeviceParams(a.id, clip.id, { ...clip.params, on: true, ceiling: db, soft: 0, preserve: 0 });
  ceiling(-20);
  engine.setAudioPrefs({ inputMonitor: true, monitorFx: false });
  engine.armChannel(a.id);
  const live = await engine.enableInput();

  // taps (measure only): the monitor bus and the summed mix
  const tap = (node) => {
    const an = new AnalyserNode(ctx, { fftSize: 2048 });
    node.connect(an);
    return an;
  };
  const busAn = tap(engine.nodes.monitorBus);
  const sumAn = tap(engine.nodes.sum);
  // the fake mic beeps intermittently: take the loudest of many reads over ~1.6 s
  const peak = async (an) => {
    const buf = new Float32Array(an.fftSize);
    let p = 0;
    for (let k = 0; k < 40; k++) {
      an.getFloatTimeDomainData(buf);
      for (const x of buf) p = Math.max(p, Math.abs(x));
      await sleep(40);
    }
    return p;
  };
  const pad = (id) => engine._arrStrips[id]?.adc.delayTime.value ?? -1;
  const snap = async () => {
    await sleep(400); // param smoothing, worklet rebuild, PDC setTargetAtTime
    return { bus: await peak(busAn), sum: await peak(sumAn), padA: pad(a.id) };
  };

  const dry = await snap();
  engine.setAudioPrefs({ monitorFx: true });
  const fx = await snap();
  ceiling(-6);
  const edited = await snap();
  const latClip = engine.monitorFxLatencyMs();
  engine.addTrackDevice(a.id, "centinel");
  await sleep(300);
  const latBoth = engine.monitorFxLatencyMs();
  // centinel's Low Latency mode: the reported monitor latency drops to ~a sung period
  const cen = engine.trackDevices(a.id).find((d) => d.type === "centinel");
  engine.setTrackDeviceParams(a.id, cen.id, { ...cen.params, lowLatency: true });
  const latLow = engine.monitorFxLatencyMs();
  const volBefore = engine.arrangement.tracks.find((t) => t.id === a.id).vol;
  engine.setTrackVol(a.id, 0);
  const muted = await snap();
  engine.setTrackVol(a.id, volBefore);
  engine.setAudioPrefs({ monitorFx: false });
  const off = await snap();
  return { live, sr: ctx.sampleRate, dry, fx, edited, muted, off, latClip, latBoth, latLow, status: engine.inputStatus };
});
await browser.close();

const fails = [];
const sr = res.sr;
const r4 = (x) => +x.toFixed(4);
console.log("input", res.status, "· sr", sr);
for (const k of ["dry", "fx", "edited", "muted", "off"]) {
  const v = res[k];
  console.log(k.padEnd(7), JSON.stringify({ bus: r4(v.bus), sum: r4(v.sum), padA: r4(v.padA) }));
}
console.log("monitor fx latency", res.latClip, "ms (cliplim) →", res.latBoth, "ms (+ centinel) →", res.latLow, "ms (centinel low latency)");

if (!res.live) fails.push("input never went live (fake mic)");
const QUIET = 1e-4;
const c20 = 10 ** (-20 / 20);
const c6 = 10 ** (-6 / 20);
if (!(res.dry.bus > 0.9)) fails.push(`dry: monitor bus ${res.dry.bus}, want the full-scale beep`);
for (const k of ["dry", "fx", "edited", "off"])
  if (!(res[k].sum < QUIET)) fails.push(`${k}: live input leaked into the mix (${res[k].sum})`);
if (!(res.fx.bus > 0.3 * c20 && res.fx.bus <= c20 + 1e-3))
  fails.push(`fx: monitor peak ${res.fx.bus}, want capped at A's −20 dB ceiling (${c20.toFixed(4)})`);
if (!(Math.abs(res.fx.padA - res.dry.padA) < 1e-6))
  fails.push(`fx: monitoring changed A's PDC pad (${res.dry.padA} → ${res.fx.padA})`);
if (!(res.edited.bus > c20 * 1.5 && res.edited.bus <= c6 + 1e-3))
  fails.push(`edit: monitor peak ${res.edited.bus} didn't follow A's new −6 dB ceiling (${c6.toFixed(4)})`);
const cenMs = (1024 / sr) * 1000;
if (!(Math.abs(res.latBoth - res.latClip - cenMs) < 0.3))
  fails.push(`latency: +${(res.latBoth - res.latClip).toFixed(1)} ms for centinel, want ${cenMs.toFixed(1)}`);
const lowMs = res.latLow - res.latClip;
if (!(lowMs > 2 && lowMs < 8)) fails.push(`low latency: centinel reports ${lowMs.toFixed(1)} ms, want ~3–8`);
if (!(res.muted.bus < QUIET)) fails.push(`fx: A's fader at 0 didn't silence the monitor (${res.muted.bus})`);
if (!(res.off.bus > 0.9)) fails.push(`off: dry monitor ${res.off.bus}, want the full-scale beep back`);
if (errors.length) fails.push(`page errors: ${errors.join("; ")}`);

if (fails.length) {
  for (const f of fails) console.error("  " + f);
  process.exit(1);
}
console.log("monitor-fx check: ok");
