#!/usr/bin/env node
/**
 * FX device dispose check (audit R6) — runs the real FxChain + worklets in Chromium.
 *
 * Counts process() calls per processor (by wrapping registerProcessor in the shared
 * worklet scope) and asserts that devices leaving a chain stop running:
 *   A) removeDevice → removed processors stop
 *   B) setDevices   → only the new set runs (old set retired)
 *   C) syncStates with param-only changes → no new processors instantiated
 * Ported devices run on their default implementation (cliplim → Rust/WASM shim), so the
 * dispose path that ships is the one counted.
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
// Windows are normalized to the audio clock (equivalent running processors), so
// main-thread jitter doesn't skew them. B still gets up to 3 attempts as a margin
// against audio underruns on loaded CI runners; a real leak reads ≥ 8 every time.
const ATTEMPTS = 3;
async function attempt() {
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
  const DSP = ["centinel", "impartialer", "speccomp", "cliplim"];
  // a device counts under its JS or its Rust/WASM processor name, whichever it was built on
  const calls = (d, k) => (d["ain-" + k] || 0) + (d["ain-" + k + "-wasm"] || 0);
  const sum = (d) => DSP.reduce((a, k) => a + calls(d, k), 0);
  // measured against the AUDIO clock: wall-clock sleeps stretch when the page's main
  // thread is busy, which skews raw call counts. Each window reports an equivalent
  // number of running processors = calls / (audio seconds × sampleRate / 128).
  const delta = async (ms) => {
    const t0 = ctx.currentTime; const a = await snap();
    await sleep(ms);
    const b = await snap(); const t1 = ctx.currentTime;
    const d = {}; for (const k of Object.keys(b.calls)) d[k] = b.calls[k] - (a.calls[k] || 0);
    return { d, ctors: b.ctors, quanta: ((t1 - t0) * ctx.sampleRate) / 128 };
  };
  const running = (w) => Math.round((sum(w.d) / Math.max(1, w.quanta)) * 100) / 100;

  const { FxChain } = await import(base + "/src/daw/fx-chain.ts");
  // ported devices run on WASM by default (dsp-wasm.ts DEFAULT_IMPL): register the shim in this
  // context (through the wrapped registerProcessor, so its processors are counted) so the
  // dispose path users actually run is the one tested
  const dw = await import(base + "/src/daw/dsp-wasm.ts");
  dw.setDspImpl(null);
  if (!(await dw.ensureWasmDsp(ctx))) throw new Error("WASM shim failed to load");
  const wasmBefore = dw.dspWasmStats().wasmNodesBuilt;
  const src = ctx.createOscillator(); src.start();
  const out = ctx.createGain(); out.gain.value = 0; out.connect(ctx.destination);
  const chain = new FxChain(ctx, src, out);
  const types = ["centinel", "impartialer", "speccomp", "cliplim", "chorus"];


  // A) removeDevice: add 4 DSP devices + chorus, then remove them all
  const ids = [...DSP, "chorus"].map((t) => chain.addDevice(t).id);
  // addDevice wires in after the rewire duck (a main-thread timer, see FxChain.wire);
  // let it settle before measuring the live baseline, or a busy page undercounts it
  await sleep(500);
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
  const newCtors = DSP.reduce((a, k) => a + (calls(ctorsAfter, k) - calls(ctorsBefore, k)), 0);

  return {
    live_running_expect4: running(live),
    A_afterRemove_running_expect0: running(afterRemove),
    B_afterSetDevices_running_expect4: running(afterSet),
    C_paramOnlyUndo_newProcessors: newCtors,
    cliplimWasmNodes: dw.dspWasmStats().wasmNodesBuilt - wasmBefore,
  };
}, base).catch((e) => ({ error: String(e) }));
await page.close();
return res;
}

let fails = [];
for (let i = 1; i <= ATTEMPTS; i++) {
  const res = await attempt();
  console.log(`attempt ${i}:`, JSON.stringify(res));
  fails = [];
  if (res.error) { fails.push(res.error); break; }
  if (!(res.cliplimWasmNodes >= 1)) { fails.push("cliplim wasn't built on WASM — the shipped dispose path went untested"); break; }
  if (!(res.live_running_expect4 > 3.5)) { fails.push(`processors not running as expected (live ≈ ${res.live_running_expect4}, want 4) — check worklet URLs / AudioContext`); break; }
  // exact counts: a single failure is a real failure
  if (res.A_afterRemove_running_expect0 > 0.05) { fails.push(`A: removed processors still running (≈ ${res.A_afterRemove_running_expect0})`); break; }
  if (res.C_paramOnlyUndo_newProcessors !== 0) { fails.push(`C: param-only sync built ${res.C_paramOnlyUndo_newProcessors} new processors`); break; }
  if (res.B_afterSetDevices_running_expect4 <= 4.5) break; // pass
  fails.push(`B: setDevices left old processors running (≈ ${res.B_afterSetDevices_running_expect4} running, want 4) in every attempt`);
}
await browser.close();
if (fails.length) {
  console.error("FAIL\n  " + fails.join("\n  "));
  process.exit(1);
}
console.log("fx-dispose check: ok");
