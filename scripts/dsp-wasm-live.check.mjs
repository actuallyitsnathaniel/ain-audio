#!/usr/bin/env node
/**
 * Live check for the Rust/WASM devices (refactor plan 1.2 / 2.6), in a running AudioContext —
 * the path users get, not an offline render.
 *
 *   A) fresh profile → cliplim on WASM: engine.ensureSpectralWorklets() compiles ain_dsp.wasm
 *      once and registers the shim; cliplim limits a hot sine to its ceiling and its viz
 *      telemetry reaches the main thread; no failure notice.
 *   B) ain_dsp.wasm unreachable (404) → the device passes audio through untouched (no throw,
 *      no silence), dspStatus().failed is on and the studio shows the notice.
 *   C) a profile left with the retired `?dsp=js` override (localStorage + URL) → ignored and
 *      cleared: still WASM.
 *   D) cliplim built in a *different* AudioContext (no shim registered there) → passthrough,
 *      not a throw.
 *   E) speccomp: builds on WASM, compresses a hot sine, takes dynamic nodes over the port, and
 *      its viz follows `focus` (48 bands).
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

async function run(path, { blockWasm = false, legacyLs = false, foreign = false, device = "cliplim", notice: wantNotice = false } = {}) {
  const context = await browser.newContext(); // fresh localStorage per case
  const page = await context.newPage();
  const errors = [];
  let wasmFetches = 0;
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => { if (/ain_dsp\.wasm/.test(r.url())) wasmFetches++; });
  if (blockWasm) await page.route(/ain_dsp\.wasm/, (r) => r.fulfill({ status: 404, body: "" }));
  if (legacyLs) await page.addInitScript(() => localStorage.setItem("ain-dsp", "js"));
  await page.goto(base + path, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__ainEngine, null, { timeout: 30000 });
  const res = await page.evaluate(async ({ base, foreign, device }) => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // Chrome can suspend a running context on its own (seen headless: a statechange to
    // "suspended" with no suspend() call from the page). Resume until the clock really moves;
    // returns how many resumes it took, so a flaky browser shows in the log, not as a DSP fail.
    let resumes = 0;
    const live = async (c) => {
      for (let i = 0; i < 20; i++) {
        if (c.state !== "running") {
          resumes++;
          await c.resume().catch(() => {});
        }
        const t0 = c.currentTime;
        await sleep(50);
        if (c.state === "running" && c.currentTime > t0) return true;
      }
      return false;
    };
    const engine = window.__ainEngine;
    const ok = await engine.ensureSpectralWorklets();
    let ctx = engine.ensureCtx();
    if (foreign) ctx = new AudioContext(); // a context the engine never prepared
    await ctx.resume();
    const dw = await import(base + "/src/daw/dsp-wasm.ts");
    const { FX_DEVICES } = await import(base + "/src/daw/fx-devices.ts");

    const def = FX_DEVICES[device];
    const builtBefore = dw.dspStatus().wasmNodesBuilt;
    const nodes = def.build(ctx);
    // whether *this* device went to WASM (the page-wide count includes the engine's own chains)
    const testOnWasm = dw.dspStatus().wasmNodesBuilt - builtBefore;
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
    const settle = device === "cliplim" ? 600 : 1200; // spectral: fill a 2048 frame + 3-frame viz cadence
    let ran = await live(ctx);
    await sleep(settle);
    // dropped while settling: the analyser holds silence, so resume and settle again
    if (ctx.state !== "running") {
      ran = await live(ctx);
      await sleep(settle);
    }
    // several reads: a single analyser frame can land on a late block on a loaded machine
    const buf = new Float32Array(an.fftSize);
    let peak = 0;
    for (let k = 0; k < 5; k++) {
      an.getFloatTimeDomainData(buf);
      peak = Math.max(peak, buf.reduce((a, x) => Math.max(a, Math.abs(x)), 0));
      await sleep(100);
    }
    ran = ran && ctx.state === "running";
    osc.stop();
    nodes.dispose();
    const legacyLeft = localStorage.getItem("ain-dsp");
    return { ok, peak, vizN: nodes.viz?.n ?? 0, vizE: nodes.viz?.nE ?? 0, testOnWasm, stats: dw.dspStatus(), legacyLeft, ctxState: ctx.state, ctxTime: ctx.currentTime, ran, resumes };
  }, { base, foreign, device });
  let notice = null;
  if (wantNotice) {
    // the studio shows the notice at its top, beside the autosave warning
    await page.goto(base + "/studio", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.__ainEngine, null, { timeout: 30000 });
    await page.evaluate(() => window.__ainEngine.ensureSpectralWorklets());
    notice = await page
      .getByRole("alert")
      .filter({ hasText: "effects engine couldn't load" })
      .first()
      .textContent({ timeout: 15000 })
      .catch(() => null);
  }
  await context.close();
  return { ...res, errors, wasmFetches, notice };
}

const fails = [];
const ceil = 10 ** (-6 / 20);
const expectLimited = (name, r) => {
  if (!r.ok) fails.push(`${name}: ensureSpectralWorklets() failed`);
  if (!(r.peak > 0.3 && r.peak <= ceil + 1e-3)) fails.push(`${name}: output peak ${r.peak.toFixed(4)} not limited to ${ceil.toFixed(4)}`);
  if (r.errors.length) fails.push(`${name}: page errors: ${r.errors.join("; ")}`);
};
const expectPassthrough = (name, r) => {
  if (!(r.peak > 0.9 && r.peak < 1.0)) fails.push(`${name}: output peak ${r.peak.toFixed(4)} — expected the 0.95 sine through untouched`);
  if (r.testOnWasm !== 0) fails.push(`${name}: device claims a WASM processor`);
  if (r.errors.length) fails.push(`${name}: page errors: ${r.errors.join("; ")}`);
};
const show = (tag, r) => {
  console.log(tag.padEnd(12), JSON.stringify({ peak: +r.peak.toFixed(4), vizN: r.vizN, fetches: r.wasmFetches, ctx: r.ctxState, t: +(r.ctxTime ?? 0).toFixed(2), resumes: r.resumes, ...r.stats }));
  // a context that never ran measures silence: say so instead of blaming the device
  if (!r.ran) fails.push(`${tag}: AudioContext never ran (state ${r.ctxState}, t ${(r.ctxTime ?? 0).toFixed(2)} after ${r.resumes} resumes) — browser-side, not DSP`);
};
const onWasm = (name, r) => {
  if (!(r.stats.loaded && r.testOnWasm === 1)) fails.push(`${name}: WASM path not taken`);
  if (!(r.vizN > 0)) fails.push(`${name}: no viz telemetry from the WASM processor`);
  if (r.stats.failed) fails.push(`${name}: failure recorded (${r.stats.failure})`);
};

const a = await run("/");
show("A default", a);
expectLimited("A", a);
onWasm("A", a);

const b = await run("/", { blockWasm: true, notice: true });
show("B 404", b);
if (b.ok) fails.push("B: ensureSpectralWorklets() should report the failure");
expectPassthrough("B", b);
if (!b.stats.failed) fails.push("B: failure not recorded");
if (!b.notice) fails.push("B: the studio didn't show the DSP notice");

const c = await run("/?dsp=js", { legacyLs: true });
show("C legacy js", c);
expectLimited("C", c);
onWasm("C", c);
if (c.legacyLeft !== null) fails.push("C: the retired ain-dsp override wasn't cleared");

const d = await run("/", { foreign: true });
show("D foreign", d);
expectPassthrough("D", d);
if (!d.stats.loaded) fails.push("D: the page's module should still be loaded");

const g = await run("/", { device: "speccomp" });
show("E speccomp", g);
if (!g.ok) fails.push("E: ensureSpectralWorklets() failed");
if (g.errors.length) fails.push(`E: page errors: ${g.errors.join("; ")}`);
if (!(g.stats.loaded && g.testOnWasm === 1)) fails.push("E: speccomp not on WASM");
// 0.95 sine ≈ −3.5 dBFS RMS, ~36 dB over the −40/−50 dB thresholds → heavy GR, not silence
if (!(g.peak > 0.02 && g.peak < 0.5)) fails.push(`E: speccomp output peak ${g.peak.toFixed(4)} — expected heavy compression, not silence or passthrough`);
if (g.vizN !== 48) fails.push(`E: viz should report 48 bands at focus 1, got ${g.vizN}`);
if (g.vizE !== g.vizN + 1) fails.push(`E: viz should carry ${g.vizN + 1} band edges (Hz) for the editor, got ${g.vizE}`);

await browser.close();
// nothing failed, yet "not loaded": the test imported a different instance of dsp-wasm.ts than
// the engine did (Vite HMR adds ?t= after an edit). Not a product bug.
if ([a, c].some((r) => !r.stats.loaded && !r.stats.failed))
  fails.push("hint: stats came from a second dsp-wasm.ts instance (Vite HMR after an edit) — restart `npm run dev` and re-run");
if (fails.length) {
  console.error("FAIL\n  " + fails.join("\n  "));
  process.exit(1);
}
console.log("dsp-wasm-live check: ok");
