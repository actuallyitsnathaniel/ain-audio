#!/usr/bin/env node
/**
 * FX device dispose check (audit R6) — runs the real FxChain + worklets in Chromium.
 *
 * Counts process() calls per processor (by wrapping registerProcessor in the shared
 * worklet scope) and asserts that devices leaving a chain stop running:
 *   A) removeDevice → removed processors stop
 *   B) setDevices   → only the new set runs (old set retired)
 *   C) syncStates with param-only changes → no new processors instantiated
 *
 *   npm run dev   # then:
 *   node scripts/fx-dispose.check.mjs [--base=http://127.0.0.1:3000]
 *   CHROME=/path/to/chrome node scripts/fx-dispose.check.mjs   # use a system Chrome
 */
import { chromium } from "playwright";
const arg = process.argv.find((a) => a.startsWith("--base="));
const base = arg ? arg.slice(7) : "http://127.0.0.1:3000";
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ["--autoplay-policy=no-user-gesture-required", "--no-sandbox"],
});
const page = await browser.newPage();
page.on("pageerror", (e) => console.error("pageerror", e.message));
await page.goto(base + "/", { waitUntil: "domcontentloaded" });
const res = await page.evaluate(async (base) => {
  const ctx = new AudioContext();
  await ctx.resume();
  // shared worklet global scope: wrap every processor to count process() calls
  const patch = `
    globalThis.__calls = {}; globalThis.__ctors = {};
    const reg = globalThis.registerProcessor;
    globalThis.registerProcessor = (name, Cls) => reg(name, class extends Cls {
      constructor(o) { super(o); globalThis.__ctors[name] = (globalThis.__ctors[name]||0)+1; }
      process(i, o, p) { globalThis.__calls[name] = (globalThis.__calls[name]||0)+1; return super.process(i, o, p); }
    });
    reg("probe", class extends AudioWorkletProcessor {
      constructor() { super(); this.port.onmessage = () => this.port.postMessage({ calls: {...globalThis.__calls}, ctors: {...globalThis.__ctors} }); }
      process() { return true; }
    });`;
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([patch], { type: "text/javascript" })));
  for (const n of ["centinel", "impartialer", "speccomp", "cliplim"])
    await ctx.audioWorklet.addModule(base + `/src/daw/worklets/${n}-processor.js`);
  const probe = new AudioWorkletNode(ctx, "probe");
  probe.connect(ctx.destination);
  const snap = () => new Promise((r) => { probe.port.onmessage = (e) => r(e.data); probe.port.postMessage(0); });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const delta = async (ms) => { const a = await snap(); await sleep(ms); const b = await snap();
    const d = {}; for (const k of Object.keys(b.calls)) d[k] = b.calls[k] - (a.calls[k] || 0); return { d, ctors: b.ctors }; };

  const { FxChain } = await import(base + "/src/daw/fx-chain.ts");
  const src = ctx.createOscillator(); src.start();
  const out = ctx.createGain(); out.gain.value = 0; out.connect(ctx.destination);
  const chain = new FxChain(ctx, src, out);
  const types = ["centinel", "impartialer", "speccomp", "cliplim", "chorus"];

  const DSP = ["centinel", "impartialer", "speccomp", "cliplim"];
  const sum = (d) => DSP.reduce((a, k) => a + (d["ain-" + k] || 0), 0);

  // A) removeDevice: add 4 DSP devices + chorus, then remove them all
  const ids = [...DSP, "chorus"].map((t) => chain.addDevice(t).id);
  const live = await delta(400);
  ids.forEach((id) => chain.removeDevice(id));
  await sleep(200);
  const afterRemove = await delta(400);

  // B) setDevices: build 4, then replace them with 4 fresh ones (project load / undo)
  DSP.forEach((t) => chain.addDevice(t));
  const st = chain.states();
  chain.setDevices(st.map((s, i) => ({ ...s, id: "re" + i })));
  await sleep(200);
  const afterSet = await delta(400);

  // C) syncStates, param-only change: must not instantiate new processors
  const ctorsBefore = (await snap()).ctors;
  const st2 = chain.states().map((s) => ({ ...s, params: { ...s.params, mix: 0.5 } }));
  chain.syncStates(st2, 120);
  await sleep(200);
  const ctorsAfter = (await snap()).ctors;
  const newCtors = DSP.reduce((a, k) => a + ((ctorsAfter["ain-" + k] || 0) - (ctorsBefore["ain-" + k] || 0)), 0);

  return {
    perWindowWith4Live: sum(live.d),
    A_removeDevice_stillRunning: sum(afterRemove.d),
    B_setDevices_running_expect_1x: sum(afterSet.d),
    C_paramOnlyUndo_newProcessors: newCtors,
  };
}, base).catch((e) => ({ error: String(e) }));
await browser.close();
console.log(JSON.stringify(res, null, 1));
const fails = [];
if (res.error) fails.push(res.error);
else {
  if (!(res.perWindowWith4Live > 0)) fails.push("processors never ran — check worklet URLs / AudioContext");
  if (res.A_removeDevice_stillRunning !== 0) fails.push(`A: removed processors still running (${res.A_removeDevice_stillRunning} calls)`);
  if (res.B_setDevices_running_expect_1x > res.perWindowWith4Live * 1.25)
    fails.push(`B: setDevices left old processors running (${res.B_setDevices_running_expect_1x} vs ${res.perWindowWith4Live})`);
  if (res.C_paramOnlyUndo_newProcessors !== 0) fails.push(`C: param-only sync built ${res.C_paramOnlyUndo_newProcessors} new processors`);
}
if (fails.length) {
  console.error("FAIL\n  " + fails.join("\n  "));
  process.exit(1);
}
console.log("fx-dispose check: ok");
