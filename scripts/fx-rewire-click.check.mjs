#!/usr/bin/env node
/**
 * FX rewire click check (audit R2) — real FxChain in Chromium.
 *
 * A 440 Hz sine (amplitude 0.5) runs through a chain while devices that change the
 * waveform immediately (filter, comb) are added, removed and moved. A probe worklet
 * captures the chain output. Metric: the second difference |x[i] − 2x[i−1] + x[i−2]|,
 * which stays tiny for smooth signals (≈ A·(2πf/sr)²) and spikes on a discontinuity.
 * We compare the worst spike during edits to the steady-state value.
 *
 *   npm run dev   # then:
 *   node scripts/fx-rewire-click.check.mjs [--base=http://127.0.0.1:3000]
 *   CHROME=/path/to/chrome node scripts/fx-rewire-click.check.mjs
 */
import { chromium } from "playwright";

const arg = process.argv.find((a) => a.startsWith("--base="));
const base = arg ? arg.slice(7) : "http://127.0.0.1:3000";
const MAX_RATIO = 4; // edits may not spike > 4× the clean signal's 2nd difference
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ["--autoplay-policy=no-user-gesture-required", "--no-sandbox"],
});
const page = await browser.newPage();
await page.goto(base + "/", { waitUntil: "domcontentloaded" });

const res = await page
  .evaluate(async (base) => {
    const ctx = new AudioContext();
    await ctx.resume();
    const probeSrc = `
      registerProcessor("cap", class extends AudioWorkletProcessor {
        constructor() { super(); this.buf = new Float32Array(sampleRate * 5); this.n = 0; this.on = true;
          this.port.onmessage = () => { this.on = false; this.port.postMessage(this.buf.slice(0, this.n)); }; }
        process(inp) { const x = inp[0] && inp[0][0]; if (this.on && x) { const m = Math.min(x.length, this.buf.length - this.n);
          this.buf.set(x.subarray(0, m), this.n); this.n += m; } return true; }
      });`;
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([probeSrc], { type: "text/javascript" })));
    const { FxChain } = await import(base + "/src/daw/fx-chain.ts");
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    const osc = ctx.createOscillator();
    osc.frequency.value = 440;
    const amp = ctx.createGain();
    amp.gain.value = 0.5;
    osc.connect(amp);
    const cap = new AudioWorkletNode(ctx, "cap", { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" });
    const chain = new FxChain(ctx, amp, cap);
    osc.start();
    await sleep(300); // steady state
    const steadyUntil = 0.25;

    const W = 400; // ms between edits (lets filter/comb settle)
    const a = chain.addDevice("filter");
    await sleep(W);
    chain.removeDevice(a.id);
    await sleep(W);
    const b = chain.addDevice("comb");
    await sleep(W);
    chain.addDevice("filter");
    await sleep(W);
    chain.moveDevice(b.id, 1);
    await sleep(W);
    chain.removeDevice(b.id);
    await sleep(W);
    const data = await new Promise((r) => { cap.port.onmessage = (e) => r(e.data); cap.port.postMessage(0); });
    const sr = ctx.sampleRate;
    const steadyN = Math.floor(steadyUntil * sr);
    let steady = 0, edits = 0, at = 0;
    for (let i = 2; i < data.length; i++) {
      const d = Math.abs(data[i] - 2 * data[i - 1] + data[i - 2]);
      if (i < steadyN) steady = Math.max(steady, d);
      else if (d > edits) { edits = d; at = i / sr; }
    }
    return { sr, samples: data.length, steadyMax2ndDiff: steady, editMax2ndDiff: edits, worstAtSec: at, ratio: edits / steady };
  }, base)
  .catch((e) => ({ error: String(e) }));

await browser.close();
console.log(JSON.stringify(res, null, 1));
const fails = [];
if (res.error) fails.push(res.error);
else {
  if (!(res.steadyMax2ndDiff > 0)) fails.push("no signal captured");
  if (res.ratio > MAX_RATIO) fails.push(`rewire discontinuity ${res.ratio.toFixed(1)}× the clean signal's 2nd difference (limit ${MAX_RATIO}×) at ${res.worstAtSec.toFixed(3)} s`);
}
if (fails.length) {
  console.error("FAIL\n  " + fails.join("\n  "));
  process.exit(1);
}
console.log("fx-rewire-click check: ok");
