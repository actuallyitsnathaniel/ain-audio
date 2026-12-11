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
 * A CPU-starved machine produces real audio underruns, which look like clicks even
 * with no edits. So each attempt first checks the steady state against the
 * theoretical clean value; a noisy steady state is "inconclusive" and retried.
 * A real rewire click is deterministic, so it fails every attempt.
 *
 *   npm run dev   # then:
 *   node scripts/fx-rewire-click.check.mjs [--base=http://127.0.0.1:3000]
 *   CHROME=/path/to/chrome node scripts/fx-rewire-click.check.mjs
 */
import { chromium } from "playwright";

const arg = process.argv.find((a) => a.startsWith("--base="));
const base = arg ? arg.slice(7) : "http://127.0.0.1:3000";
// Edits may not spike > 10× the clean signal's 2nd difference. Measured: a real
// rewire click is 121–131×, the fixed rewire 1.2–3×, and audio underruns on a shared
// CI runner up to ~16× (with a clean steady state they can land in the edit window).
// 10× keeps a >10× margin below a real click while not tripping on most underruns;
// retries cover the rest.
const MAX_RATIO = 10;
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ["--autoplay-policy=no-user-gesture-required", "--no-sandbox"],
});
const ATTEMPTS = 3;

async function attempt() {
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
    const expected = 0.5 * Math.pow((2 * Math.PI * 440) / sr, 2); // clean sine's max 2nd diff
    return { sr, samples: data.length, expectedClean: expected, steadyMax2ndDiff: steady, editMax2ndDiff: edits, worstAtSec: at, ratio: edits / steady };
  }, base)
  .catch((e) => ({ error: String(e) }));
await page.close();
return res;
}

let last; // last CLEAN attempt
const fails = [];
let clean = 0, clicked = 0, passed = 0;
for (let i = 1; i <= ATTEMPTS && passed === 0; i++) {
  const res = await attempt();
  console.log(`attempt ${i}:`, JSON.stringify(res));
  if (res.error) { fails.push(res.error); break; }
  if (!(res.steadyMax2ndDiff > 0)) { fails.push("no signal captured"); break; }
  if (res.steadyMax2ndDiff > res.expectedClean * 2) continue; // underruns → inconclusive attempt
  clean++;
  last = res;
  if (res.ratio > MAX_RATIO) clicked++;
  else passed++;
}
await browser.close();
// pass if any clean attempt passes; fail if every clean attempt clicked; else inconclusive
if (!fails.length && passed === 0 && clean > 0)
  fails.push(`rewire discontinuity ${last.ratio.toFixed(1)}× the clean signal's 2nd difference (limit ${MAX_RATIO}×) at ${last.worstAtSec.toFixed(3)} s — ${clicked}/${clean} clean attempts clicked`);
if (!fails.length && clean === 0) {
  console.error(`INCONCLUSIVE: audio underruns in every attempt (machine too loaded) — rerun`);
  process.exit(2);
}
if (fails.length) {
  console.error("FAIL\n  " + fails.join("\n  "));
  process.exit(1);
}
console.log("fx-rewire-click check: ok");
