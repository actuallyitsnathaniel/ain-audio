#!/usr/bin/env node
/**
 * Live check for the Rust/WASM device path (refactor plan 1.2 / 1.6), in a running
 * AudioContext — the path users get, not the offline render the null test uses.
 *
 *   A) /?dsp=wasm → engine.ensureSpectralWorklets() compiles ain_dsp.wasm once and
 *      registers the shim; cliplim builds on WASM, limits a hot sine to its ceiling,
 *      and its viz telemetry reaches the main thread.
 *   B) ain_dsp.wasm unreachable (404) → falls back to the JS processor, audio still flows.
 *   C) no flag (fresh profile) → JS by default.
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

async function run(path, { blockWasm = false } = {}) {
  const context = await browser.newContext(); // fresh localStorage per case
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  if (blockWasm) await page.route(/ain_dsp\.wasm/, (r) => r.fulfill({ status: 404, body: "" }));
  await page.goto(base + path, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__ainEngine, null, { timeout: 30000 });
  const res = await page.evaluate(async (base) => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const engine = window.__ainEngine;
    const ok = await engine.ensureSpectralWorklets();
    const ctx = engine.ensureCtx();
    await ctx.resume();
    const dw = await import(base + "/src/daw/dsp-wasm.ts");
    const { FX_DEVICES } = await import(base + "/src/daw/fx-devices.ts");

    const def = FX_DEVICES.cliplim;
    const nodes = def.build(ctx);
    // preserve 0: the detail-restore stage adds HF on top of the clip (by design), so
    // only a pure clip has a hard ceiling to assert
    nodes.apply({ ...def.defaults(), on: true, ceiling: -6, soft: 0, preserve: 0, lookahead: 2, viz: true }, ctx, 120);
    const osc = new OscillatorNode(ctx, { frequency: 220 });
    const hot = new GainNode(ctx, { gain: 0.95 });
    const an = new AnalyserNode(ctx, { fftSize: 2048 });
    const mute = new GainNode(ctx, { gain: 0 }); // keep the graph pulled, inaudibly
    osc.connect(hot).connect(nodes.in);
    nodes.out.connect(an).connect(mute).connect(ctx.destination);
    osc.start();
    await sleep(600);
    const buf = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(buf);
    const peak = buf.reduce((a, x) => Math.max(a, Math.abs(x)), 0);
    osc.stop();
    nodes.dispose();
    return { ok, peak, vizN: nodes.viz?.n ?? 0, stats: dw.dspWasmStats() };
  }, base);
  await context.close();
  return { ...res, errors };
}

const fails = [];
const ceil = 10 ** (-6 / 20);
const expectLimited = (name, r) => {
  if (!r.ok) fails.push(`${name}: ensureSpectralWorklets() failed`);
  if (!(r.peak > 0.3 && r.peak <= ceil + 1e-3)) fails.push(`${name}: output peak ${r.peak.toFixed(4)} not limited to ${ceil.toFixed(4)}`);
  if (r.errors.length) fails.push(`${name}: page errors: ${r.errors.join("; ")}`);
};

const a = await run("/?dsp=wasm");
console.log("A wasm     ", JSON.stringify({ peak: +a.peak.toFixed(4), vizN: a.vizN, ...a.stats }));
expectLimited("A", a);
if (!(a.stats.impl === "wasm" && a.stats.loaded && a.stats.wasmNodesBuilt >= 1)) fails.push("A: WASM path not taken");
if (!(a.vizN > 0)) fails.push("A: no viz telemetry from the WASM processor");

const b = await run("/?dsp=wasm", { blockWasm: true });
console.log("B fallback ", JSON.stringify({ peak: +b.peak.toFixed(4), ...b.stats }));
expectLimited("B", b);
if (!(b.stats.impl === "js" && !b.stats.loaded && b.stats.wasmNodesBuilt === 0)) fails.push("B: should have fallen back to JS");

const c = await run("/");
console.log("C default  ", JSON.stringify({ peak: +c.peak.toFixed(4), ...c.stats }));
expectLimited("C", c);
if (!(c.stats.impl === "js" && c.stats.wasmNodesBuilt === 0)) fails.push("C: default must be JS");

await browser.close();
if (fails.length) {
  console.error("FAIL\n  " + fails.join("\n  "));
  process.exit(1);
}
console.log("dsp-wasm-live check: ok");
