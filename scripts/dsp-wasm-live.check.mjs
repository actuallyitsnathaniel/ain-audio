#!/usr/bin/env node
/**
 * Live check for the Rust/WASM device path (refactor plan 1.2 / 1.6), in a running
 * AudioContext — the path users get, not the offline render the null test uses.
 *
 *   A) no flag (fresh profile) → cliplim's default, WASM: engine.ensureSpectralWorklets()
 *      compiles ain_dsp.wasm once and registers the shim; cliplim limits a hot sine to its
 *      ceiling and its viz telemetry reaches the main thread.
 *   B) default, ain_dsp.wasm unreachable (404) → JS processor, audio still flows.
 *   C) ?dsp=js → every ported device on JS; the module isn't even fetched.
 *   D) ?dsp=wasm with the 404 → still falls back to JS.
 *   E) ?dsp=js then ?dsp=auto → the override is cleared, back to the default (WASM).
 *   F) default, but cliplim built in a *different* AudioContext (no shim registered there)
 *      → JS processor that still limits, not a throw-and-passthrough.
 *   G) speccomp (default WASM): builds on WASM, compresses a hot sine, takes dynamic nodes over
 *      the port, and its viz follows `focus` (48 bands).
 *
 *   npm run dev   # then:
 *   node scripts/dsp-wasm-live.check.mjs [--base=http://127.0.0.1:3000]
 *   CHROME=/path/to/chrome node scripts/dsp-wasm-live.check.mjs
 */
import { chromium } from "playwright";

const arg = process.argv.find((a) => a.startsWith("--base="));
const base = arg ? arg.slice(7) : "http://127.0.0.1:3000";
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ["--autoplay-policy=no-user-gesture-required", "--no-sandbox"],
});

async function run(path, { blockWasm = false, visitFirst = null, foreign = false, device = "cliplim" } = {}) {
  const context = await browser.newContext(); // fresh localStorage per case
  const page = await context.newPage();
  const errors = [];
  let wasmFetches = 0;
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => { if (/ain_dsp\.wasm/.test(r.url())) wasmFetches++; });
  if (blockWasm) await page.route(/ain_dsp\.wasm/, (r) => r.fulfill({ status: 404, body: "" }));
  if (visitFirst) await page.goto(base + visitFirst, { waitUntil: "domcontentloaded" });
  await page.goto(base + path, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__ainEngine, null, { timeout: 30000 });
  const res = await page.evaluate(async ({ base, foreign, device }) => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const engine = window.__ainEngine;
    const ok = await engine.ensureSpectralWorklets();
    let ctx = engine.ensureCtx();
    if (foreign) {
      // a context the engine never prepared: only the JS worklet is registered in it
      ctx = new AudioContext();
      await ctx.audioWorklet.addModule(base + "/src/daw/worklets/cliplim-processor.js");
    }
    await ctx.resume();
    const dw = await import(base + "/src/daw/dsp-wasm.ts");
    const { FX_DEVICES } = await import(base + "/src/daw/fx-devices.ts");

    const def = FX_DEVICES[device];
    const builtBefore = dw.dspWasmStats().wasmNodesBuilt;
    const nodes = def.build(ctx);
    // whether *this* device went to WASM (the page-wide count includes the engine's own chains)
    const testOnWasm = dw.dspWasmStats().wasmNodesBuilt - builtBefore;
    if (device === "cliplim") {
      // preserve 0: the detail-restore stage adds HF on top of the clip (by design), so
      // only a pure clip has a hard ceiling to assert
      nodes.apply({ ...def.defaults(), on: true, ceiling: -6, soft: 0, preserve: 0, lookahead: 2, viz: true }, ctx, 120);
    } else {
      nodes.apply(
        {
          ...def.defaults(), on: true, viz: true, focus: 1, threshold: -40, ratio: 8, knee: 0,
          curves: [{ id: "n", on: true, freq: 220, q: 1, threshold: -50, range: 24, ratio: 10 }],
        },
        ctx,
        120,
      );
    }
    const osc = new OscillatorNode(ctx, { frequency: 220 });
    const hot = new GainNode(ctx, { gain: 0.95 });
    const an = new AnalyserNode(ctx, { fftSize: 2048 });
    const mute = new GainNode(ctx, { gain: 0 }); // keep the graph pulled, inaudibly
    osc.connect(hot).connect(nodes.in);
    nodes.out.connect(an).connect(mute).connect(ctx.destination);
    osc.start();
    await sleep(device === "cliplim" ? 600 : 1200); // spectral: fill a 2048 frame + 3-frame viz cadence
    const buf = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(buf);
    const peak = buf.reduce((a, x) => Math.max(a, Math.abs(x)), 0);
    osc.stop();
    nodes.dispose();
    return { ok, peak, vizN: nodes.viz?.n ?? 0, vizE: nodes.viz?.nE ?? 0, testOnWasm, stats: dw.dspWasmStats() };
  }, { base, foreign, device });
  await context.close();
  return { ...res, errors, wasmFetches };
}

const fails = [];
const ceil = 10 ** (-6 / 20);
const expectLimited = (name, r) => {
  if (!r.ok) fails.push(`${name}: ensureSpectralWorklets() failed`);
  if (!(r.peak > 0.3 && r.peak <= ceil + 1e-3)) fails.push(`${name}: output peak ${r.peak.toFixed(4)} not limited to ${ceil.toFixed(4)}`);
  if (r.errors.length) fails.push(`${name}: page errors: ${r.errors.join("; ")}`);
};

const show = (tag, r) =>
  console.log(tag.padEnd(12), JSON.stringify({ peak: +r.peak.toFixed(4), vizN: r.vizN, fetches: r.wasmFetches, ...r.stats }));
const onWasm = (name, r) => {
  if (!(r.stats.impl.cliplim === "wasm" && r.stats.loaded && r.testOnWasm === 1)) fails.push(`${name}: WASM path not taken`);
  if (!(r.vizN > 0)) fails.push(`${name}: no viz telemetry from the WASM processor`);
};
const onJs = (name, r) => {
  if (!(r.stats.impl.cliplim === "js" && r.testOnWasm === 0)) fails.push(`${name}: should be on JS`);
};

const a = await run("/");
show("A default", a);
expectLimited("A", a);
onWasm("A", a);
if (a.stats.override !== null) fails.push("A: fresh profile should have no override");

const b = await run("/", { blockWasm: true });
show("B 404", b);
expectLimited("B", b);
onJs("B", b);
if (!b.stats.failed) fails.push("B: failure not recorded");

const c = await run("/?dsp=js");
show("C ?dsp=js", c);
expectLimited("C", c);
onJs("C", c);
if (c.wasmFetches !== 0) fails.push(`C: fetched ain_dsp.wasm ${c.wasmFetches}× with dsp=js`);

const d = await run("/?dsp=wasm", { blockWasm: true });
show("D wasm+404", d);
expectLimited("D", d);
onJs("D", d);

const e = await run("/?dsp=auto", { visitFirst: "/?dsp=js" });
show("E auto", e);
expectLimited("E", e);
onWasm("E", e);
if (e.stats.override !== null) fails.push("E: ?dsp=auto should clear the override");

const f = await run("/", { foreign: true });
show("F foreign", f);
expectLimited("F", f);
if (!(f.stats.impl.cliplim === "wasm" && f.stats.loaded)) fails.push("F: page default should still be WASM");
if (f.testOnWasm !== 0) fails.push("F: the cliplim built in a foreign context must not be on WASM");

const g = await run("/", { device: "speccomp" });
show("G speccomp", g);
if (!g.ok) fails.push("G: ensureSpectralWorklets() failed");
if (g.errors.length) fails.push(`G: page errors: ${g.errors.join("; ")}`);
if (!(g.stats.impl.speccomp === "wasm" && g.stats.loaded && g.testOnWasm === 1)) fails.push("G: speccomp not on WASM");
// 0.95 sine ≈ −3.5 dBFS RMS, ~36 dB over the −40/−50 dB thresholds → heavy GR, not silence
if (!(g.peak > 0.02 && g.peak < 0.5)) fails.push(`G: speccomp output peak ${g.peak.toFixed(4)} — expected heavy compression, not silence or passthrough`);
if (g.vizN !== 48) fails.push(`G: viz should report 48 bands at focus 1, got ${g.vizN}`);
if (g.vizE !== g.vizN + 1) fails.push(`G: viz should carry ${g.vizN + 1} band edges (Hz) for the editor, got ${g.vizE}`);

await browser.close();
// WASM selected, nothing failed, yet "not loaded": the test imported a different instance of
// dsp-wasm.ts than the engine did (Vite HMR adds ?t= after an edit). Not a product bug.
if ([a, e, f].some((r) => r.stats.impl.cliplim === "wasm" && !r.stats.loaded && !r.stats.failed))
  fails.push("hint: stats came from a second dsp-wasm.ts instance (Vite HMR after an edit) — restart `npm run dev` and re-run");
if (fails.length) {
  console.error("FAIL\n  " + fails.join("\n  "));
  process.exit(1);
}
console.log("dsp-wasm-live check: ok");
