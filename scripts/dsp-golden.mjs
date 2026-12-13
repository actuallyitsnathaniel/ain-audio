#!/usr/bin/env node
/**
 * DSP golden renders + perf baseline (refactor plan Phase 0.5 / 0.6).
 *
 * Renders every custom DSP device through its REAL device contract
 * (FX_DEVICES[type].build(ctx) → apply(params)) in a 44.1 kHz OfflineAudioContext,
 * fed by deterministic synthetic signals (generated in the page — no audio binaries
 * in git), and fingerprints the output.
 *
 * Fingerprint: per 2048-sample block, a 16-band log spectrum (dB) of the mid channel
 * plus the side channel's RMS, and the overall RMS / peak. A level envelope alone
 * would miss pitch correction (which moves energy between bands, not level). A
 * SHA-256 of the raw float output is recorded too, for information: bit-exactness
 * isn't expected across Chrome versions / CPUs, so the comparison is tolerance-based.
 *
 * Modes:
 *   node scripts/dsp-golden.mjs            compare against scripts/golden/dsp-golden.json (exit 1 on drift)
 *   node scripts/dsp-golden.mjs --update   re-render and overwrite the golden file
 *   node scripts/dsp-golden.mjs --perf     time 20 s of offline render per device (×realtime)
 *   node scripts/dsp-golden.mjs --perf --write   …and write docs/refactor/PERF.md
 *   node scripts/dsp-golden.mjs --verbose  …also list renders that moved within tolerance
 *   node scripts/dsp-golden.mjs --null     JS vs Rust/WASM null test for every ported device
 *                                          (plan §4): same signals, same OfflineAudioContext
 *                                          setup; peak |JS − WASM| must be ≤ −120 dBFS, and the
 *                                          WASM shim's parameter descriptors must match the JS
 *                                          processor's. --perf also times the WASM versions.
 *
 * Options: --base=http://127.0.0.1:3000 · CHROME=/path/to/chrome · --only=centinel,cliplim
 *
 * Needs `npm run dev` running. Golden renders use each device's **default** implementation
 * (src/daw/dsp-wasm.ts DEFAULT_IMPL; JS for unported devices), so they pin what ships. A
 * deliberate DSP change updates the golden in the same PR (ADR-0003).
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { chromium } from "playwright";

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => args.find((a) => a.startsWith(n + "="))?.slice(n.length + 1);
const base = opt("--base") || "http://127.0.0.1:3000";
const only = opt("--only")?.split(",");
const GOLDEN = resolve("scripts/golden/dsp-golden.json");
const PERF_MD = resolve("docs/refactor/PERF.md");
const SIGNALS_VERSION = 1; // bump if the synthetic signals change (forces --update)

// Tolerances for drift (tight enough to catch real behaviour changes, loose enough
// for float differences between Chrome builds / CPUs).
const TOL_BAND_DB = 1.0; // per block × band, where either side is above the floor
const BAND_FLOOR_DB = -90;
// whole-render RMS. Float differences across Chrome builds/CPUs are ~1e-7 relative
// (≪ 0.01 dB); 0.05 dB catches a 0.26 dB gain change in every render.
const TOL_RMS_DB = 0.05;

const RENDERS = [
  { device: "cliplim", variant: "defaults", params: {} },
  { device: "cliplim", variant: "hard", params: { ceiling: -6, soft: 0, lookahead: 0 } },
  { device: "speccomp", variant: "defaults", params: {} },
  { device: "speccomp", variant: "heavy-high", params: { threshold: -40, ratio: 10, quality: "high" } },
  // dynamic nodes incl. `||` fallbacks (q/range/ratio 0), focus/tilt/hard knee/makeup, bypass + viz
  {
    device: "speccomp",
    variant: "nodes-focus-tilt",
    params: {
      focus: 1, tilt: 0.6, knee: 0, makeup: 4, ratio: 6, threshold: -30,
      curves: [
        { id: "a", on: true, freq: 1200, q: 1.2, threshold: -42, range: 18, ratio: 8 },
        { id: "b", on: false, freq: 180, q: 2, threshold: -50, range: 6, ratio: 2 },
        { id: "c", on: true, freq: 5000, q: 0, threshold: -36, range: 0, ratio: 0 },
      ],
    },
  },
  { device: "speccomp", variant: "high-viz-mix", params: { quality: "high", viz: true, mix: 0.5, focus: 0, tilt: -1 } },
  { device: "speccomp", variant: "off-viz", params: { on: false, viz: true } },
  { device: "impartialer", variant: "defaults", params: {} },
  { device: "impartialer", variant: "full-high-A", params: { strength: 1, quality: "high", key: 9 } },
  {
    device: "impartialer",
    variant: "remap-transpose",
    params: { mode: "remap", transpose: 5, residual: 0.4, floor: 0.04, scale: "minor", key: 2 },
  },
  { device: "impartialer", variant: "off-viz", params: { on: false, viz: true } },
  { device: "centinel", variant: "defaults", params: {} },
  {
    device: "centinel",
    variant: "pop",
    params: { speed: 20, humanize: 0.18, formant: 0.85, key: 9, scale: "major", inputType: "altoTenor" },
  },
].filter((r) => !only || only.includes(r.device));
const SIGNALS = ["vox", "drums", "sweep"];
// Devices with a Rust/WASM port (src/daw/dsp-wasm.ts WASM_PROCESSORS): JS name → WASM name.
// Only ports still meant to match their JS exactly are null-tested — none since cliplim and
// speccomp were refined (ADR-0003); they're pinned by goldens + native precision specs.
// PERF_PAIRS are timed on both implementations.
const PORTED = {};
// Every device the WASM shim hosts: its parameter descriptors must match the JS processor's
// (fx-devices drives both by name). Checked by --null regardless of PORTED.
const SHIM_DEVICES = {
  cliplim: ["ain-cliplim", "ain-cliplim-wasm"],
  speccomp: ["ain-speccomp", "ain-speccomp-wasm"],
  impartialer: ["ain-impartialer", "ain-impartialer-wasm"],
  centinel: ["ain-centinel", "ain-centinel-wasm"],
};
// centinel's exactness is checked in node with identical math (scripts/centinel-lockstep.mjs):
// in the browser the JS uses Chrome's correctly rounded Math, the Rust uses libm.
const PERF_PAIRS = ["cliplim", "speccomp", "impartialer", "centinel"];
// Extra variants for the null test only (code paths the golden variants miss). Empty since
// speccomp became a refined, non-exact implementation (ADR-0003); its variants are goldens now.
const NULL_EXTRA = [];
const NULL_FLOOR_DB = -120; // plan §4: bit-near-identical

const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ["--no-sandbox"],
});
const page = await browser.newPage();
// a static same-origin page: worklets and /src modules load, the app doesn't boot
await page.goto(base + "/robots.txt", { waitUntil: "domcontentloaded" });
const chromeVersion = browser.version();

// ── in-page renderer ──
async function renderInPage({ device, params, signal, seconds, fingerprint, impl, nullTest = false }) {
  return page.evaluate(
    async ({ base, device, params, signal, seconds, fingerprint, impl, nullTest }) => {
      const SR = 44100;
      const len = Math.round(seconds * SR);

      // deterministic signals
      const lcg = (seed) => () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
      const gen = {
        // harmonic "voice": 220 Hz with 5.5 Hz ±40c vibrato, a +3 semitone glide at 40%,
        // formant-ish harmonic weights, syllable AM, last 15% silent
        vox(n) {
          const x = new Float32Array(n);
          let ph = 0;
          for (let i = 0; i < n; i++) {
            const t = i / SR, p = i / n;
            if (p > 0.85) break;
            const glide = p < 0.4 ? 0 : Math.min(1, (p - 0.4) / 0.08) * 3;
            const f0 = 220 * Math.pow(2, (glide + 0.4 * Math.sin(2 * Math.PI * 5.5 * t)) / 12);
            ph += (2 * Math.PI * f0) / SR;
            let s = 0;
            for (let h = 1; h <= 12; h++) {
              const fh = f0 * h;
              const w = Math.exp(-((fh - 700) ** 2) / 2e5) + 0.6 * Math.exp(-((fh - 1200) ** 2) / 3e5) + 0.15 / h;
              s += w * Math.sin(h * ph);
            }
            const am = 0.55 + 0.45 * Math.sin(2 * Math.PI * 2.2 * t) ** 2;
            x[i] = 0.18 * s * am;
          }
          return x;
        },
        // kick sweeps + seeded noise snares, 120 bpm 8ths
        drums(n) {
          const x = new Float32Array(n), rnd = lcg(12345), step = Math.round(SR * 0.25);
          for (let k = 0; k * step < n; k++) {
            const o = k * step, kick = k % 2 === 0;
            for (let j = 0; j < SR * 0.2 && o + j < n; j++) {
              const t = j / SR;
              x[o + j] += kick
                ? 0.8 * Math.exp(-t * 18) * Math.sin(2 * Math.PI * (45 + 120 * Math.exp(-t * 35)) * t)
                : 0.45 * Math.exp(-t * 30) * rnd();
            }
          }
          return x;
        },
        // log sweep 40 Hz → 16 kHz at −6 dBFS over 75%, then silence (denormal tail)
        sweep(n) {
          const x = new Float32Array(n), m = Math.floor(n * 0.75), f1 = 40, f2 = 16000;
          const k = Math.log(f2 / f1), T = m / SR;
          for (let i = 0; i < m; i++) {
            const t = i / SR;
            x[i] = 0.5 * Math.sin(((2 * Math.PI * f1 * T) / k) * (Math.exp((t / T) * k) - 1));
          }
          return x;
        },
      };

      const sig = gen[signal](len);
      const { FX_DEVICES } = await import(base + "/src/daw/fx-devices.ts");
      const dw = await import(base + "/src/daw/dsp-wasm.ts");

      const settleUrl = URL.createObjectURL(new Blob([`registerProcessor("ain-golden-settle", class extends AudioWorkletProcessor {
        constructor() { super(); this.port.onmessage = () => this.port.postMessage(1); }
        process() { return false; }
      });`], { type: "text/javascript" }));

      async function renderWith(which) {
        const off = new OfflineAudioContext(2, len, SR);
        for (const n of ["centinel", "impartialer", "speccomp", "cliplim"])
          await off.audioWorklet.addModule(base + `/src/daw/worklets/${n}-processor.js`);
        dw.setDspImpl(which);
        // the app's own loader (compile once + register the shim in this context)
        if (which === "wasm" && !(await dw.ensureWasmDsp(off))) throw new Error("ain_dsp.wasm / shim failed to load");
        const before = dw.dspWasmStats().wasmNodesBuilt;
        const def = FX_DEVICES[device];
        const p = { ...def.defaults(), on: true, ...params };
        const nodes = def.build(off);
        nodes.apply(p, off, 120);
        const built = dw.dspWasmStats().wasmNodesBuilt - before;
        // Settle: apply() delivers key/scale/mode/on/viz through port.postMessage, which is
        // async. Without this, *which block* a config lands in depends on thread timing (the
        // render starts immediately), so variants that set a key weren't deterministic. A
        // round-trip through a worklet processor posted after apply() guarantees the
        // worklet thread has run every earlier message task before rendering starts.
        await off.audioWorklet.addModule(settleUrl);
        const probe = new AudioWorkletNode(off, "ain-golden-settle");
        await new Promise((r) => { probe.port.onmessage = r; probe.port.postMessage(0); });
        // guard against a silently-JS "WASM" render (which would null-test perfectly)
        if (which === "wasm" && built < 1) throw new Error(`${device}: WASM path not taken`);
        if (which === "js" && built !== 0) throw new Error(`${device}: JS render used WASM`);

        const buf = off.createBuffer(2, len, SR);
        buf.copyToChannel(sig, 0);
        buf.copyToChannel(sig, 1);
        const src = off.createBufferSource();
        src.buffer = buf;
        src.connect(nodes.in);
        nodes.out.connect(off.destination);
        src.start(0);
        const t0 = performance.now();
        const rendered = await off.startRendering();
        return { rendered, ms: performance.now() - t0 };
      }

      if (nullTest) {
        const a = (await renderWith("js")).rendered, b = (await renderWith("wasm")).rendered;
        let peak = 0, at = -1, refPeak = 0;
        for (let ch = 0; ch < 2; ch++) {
          const x = a.getChannelData(ch), y = b.getChannelData(ch);
          for (let i = 0; i < len; i++) {
            const d = Math.abs(x[i] - y[i]);
            if (d > peak) { peak = d; at = i; }
            refPeak = Math.max(refPeak, Math.abs(x[i]));
          }
        }
        return { peak, at, refPeak };
      }

      // what ships unless asked otherwise
      const { rendered: out, ms } = await renderWith(impl ?? (dw.DEFAULT_IMPL[device] || "js"));
      if (!fingerprint) return { ms, seconds };

      const L = out.getChannelData(0), R = out.getChannelData(1);
      // hash (informational)
      const both = new Float32Array(len * 2);
      both.set(L, 0); both.set(R, len);
      const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", both.buffer))]
        .map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);

      // radix-2 FFT magnitude
      const N = 2048;
      const win = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
      const re = new Float64Array(N), im = new Float64Array(N);
      const fft = () => {
        for (let i = 1, j = 0; i < N; i++) {
          let bit = N >> 1;
          for (; j & bit; bit >>= 1) j ^= bit;
          j ^= bit;
          if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
        }
        for (let size = 2; size <= N; size <<= 1) {
          const ang = (-2 * Math.PI) / size;
          for (let s = 0; s < N; s += size)
            for (let k = 0; k < size / 2; k++) {
              const wr = Math.cos(ang * k), wi = Math.sin(ang * k);
              const a = s + k, b = a + size / 2;
              const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
              re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
            }
        }
      };
      // 16 log bands 40 Hz – 20 kHz
      const edges = Array.from({ length: 17 }, (_, i) => 40 * Math.pow(20000 / 40, i / 16));
      const binOf = (f) => Math.max(1, Math.min(N / 2 - 1, Math.round((f * N) / SR)));
      const db = (v) => Math.round(10 * Math.log10(v + 1e-20) * 10) / 10;
      const blocks = [];
      let sumSq = 0, peak = 0;
      for (let o = 0; o + N <= len; o += N) {
        let sideSq = 0;
        for (let i = 0; i < N; i++) {
          const m = 0.5 * (L[o + i] + R[o + i]), sd = 0.5 * (L[o + i] - R[o + i]);
          re[i] = m * win[i]; im[i] = 0; sideSq += sd * sd;
        }
        fft();
        const bands = [];
        for (let b = 0; b < 16; b++) {
          let e = 0;
          for (let k = binOf(edges[b]); k < binOf(edges[b + 1]) || k === binOf(edges[b]); k++) e += re[k] ** 2 + im[k] ** 2;
          bands.push(db(e / (N * N)));
        }
        blocks.push({ bands, side: db(sideSq / N) });
      }
      for (let i = 0; i < len; i++) {
        sumSq += L[i] * L[i] + R[i] * R[i];
        peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
      }
      const rms = Math.round(10 * Math.log10(sumSq / (2 * len) + 1e-20) * 100) / 100; // 0.01 dB
      return { ms, hash, rms, peak: Math.round(peak * 1e4) / 1e4, blocks };
    },
    { base, device, params, signal, seconds, fingerprint, impl, nullTest },
  );
}

/** WASM shim descriptors must equal the JS processor's (names, defaults, ranges, order). */
async function descriptorDrift() {
  return page.evaluate(
    async ({ base, SHIM_DEVICES }) => {
      const dw = await import(base + "/src/daw/dsp-wasm.ts");
      const mod = await dw.loadDspModule();
      if (!mod) return ["ain_dsp.wasm failed to load"];
      const off = new OfflineAudioContext(2, 128, 44100);
      const out = [];
      for (const [dev, [jsName, wasmName]] of Object.entries(SHIM_DEVICES)) {
        await off.audioWorklet.addModule(base + `/src/daw/worklets/${dev}-processor.js`);
        dw.setDspImpl("wasm");
        if (!(await dw.ensureWasmDsp(off))) return ["WASM shim failed to load"];
        const desc = (n) =>
          [...n.parameters].map(([k, p]) => `${k}:${p.defaultValue}:${p.minValue}:${p.maxValue}:${p.automationRate}`);
        const a = desc(new AudioWorkletNode(off, jsName, { outputChannelCount: [2] }));
        const b = desc(new AudioWorkletNode(off, wasmName, { outputChannelCount: [2], processorOptions: { module: mod } }));
        if (a.join("|") !== b.join("|")) out.push(`${dev}: JS [${a}] ≠ WASM [${b}]`);
      }
      return out;
    },
    { base, SHIM_DEVICES },
  );
}

const key = (r, s) => `${r.device}/${r.variant}/${s}`;
let exitCode = 0;

try {
  if (flag("--null")) {
    // ── null test: JS vs WASM for every ported device × variant × signal ──
    const fails = [...(await descriptorDrift())];
    for (const r of [...RENDERS.filter((x) => PORTED[x.device]), ...NULL_EXTRA])
      for (const s of SIGNALS) {
        const { peak, at, refPeak } = await renderInPage({ ...r, signal: s, seconds: 3, fingerprint: false, nullTest: true });
        const db = peak === 0 ? -Infinity : 20 * Math.log10(peak);
        const shown = peak === 0 ? "bit-exact" : `${db.toFixed(1)} dBFS (sample ${at})`;
        console.log(`${key(r, s).padEnd(28)} peak |JS − WASM| = ${shown}   (signal peak ${refPeak.toFixed(3)})`);
        if (refPeak < 1e-3) fails.push(`${key(r, s)}: render is silent — test is meaningless`);
        if (db > NULL_FLOOR_DB) fails.push(`${key(r, s)}: ${db.toFixed(1)} dBFS > ${NULL_FLOOR_DB} dBFS`);
      }
    if (fails.length) {
      console.error("FAIL\n  " + fails.join("\n  "));
      exitCode = 1;
    } else console.log("dsp-null check: ok");
  } else if (flag("--perf")) {
    // ── perf: 20 s of the vox signal per device at defaults, best of 3 (+ WASM ports) ──
    const rows = [];
    const jobs = RENDERS.filter((x) => x.variant === "defaults").flatMap((r) =>
      PERF_PAIRS.includes(r.device) ? [{ ...r, impl: "js" }, { ...r, impl: "wasm" }] : [{ ...r, impl: "js" }],
    );
    for (const r of jobs) {
      const times = [];
      for (let i = 0; i < 3; i++) times.push((await renderInPage({ ...r, signal: "vox", seconds: 20, fingerprint: false })).ms);
      const best = Math.min(...times);
      const label = PERF_PAIRS.includes(r.device) ? `${r.device} (${r.impl})` : r.device;
      rows.push({ device: label, bestMs: Math.round(best), xRealtime: Math.round((20000 / best) * 10) / 10 });
      console.log(`${label.padEnd(18)} best ${Math.round(best)} ms for 20 s  → ${rows.at(-1).xRealtime}× realtime`);
    }
    if (flag("--write")) {
      const now = new Date().toISOString().slice(0, 10);
      const table = rows.map((r) => `| ${r.device} | ${r.bestMs} | ${r.xRealtime}× |`).join("\n");
      writeFileSync(
        PERF_MD,
        `# DSP performance baseline

Offline render speed of each custom DSP device at its default params. Unmarked rows are the
**JavaScript** AudioWorklet processors; devices with a Rust port get a \`(js)\` and a \`(wasm)\` row
from the same run. Each port must at least match its JS row (plan §2 Phase 1.6 / 2.2).

- Measured: ${now}, ${chromeVersion}, headless, \`npm run dsp:perf\`
- Signal: 20 s of the synthetic "vox" signal (stereo, 44.1 kHz), \`OfflineAudioContext\`
- Metric: best of 3 wall-clock renders; ×realtime = 20 s ÷ render time (higher is better)
- Machine: the 2-core cloud workspace the plan was written in. Absolute numbers vary by machine —
  compare JS vs WASM **on the same machine in the same run**, not against this table.

| Device | Best render (ms) | Speed |
| --- | --- | --- |
${table}

Includes the device's native-node wrapper and one OfflineAudioContext graph; excludes worklet
module loading. A device rendering at N× realtime uses roughly 1/N of one core when live.
`,
      );
      console.log(`wrote ${PERF_MD}`);
    }
  } else {
    // ── golden: render all, then update or compare ──
    const results = {};
    for (const r of RENDERS)
      for (const s of SIGNALS) {
        results[key(r, s)] = await renderInPage({ ...r, signal: s, seconds: 3, fingerprint: true });
        process.stdout.write(".");
      }
    process.stdout.write("\n");

    if (flag("--update")) {
      const doc = {
        meta: { signalsVersion: SIGNALS_VERSION, chrome: chromeVersion, updated: new Date().toISOString(), renders: RENDERS },
        renders: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { hash: v.hash, rms: v.rms, peak: v.peak, blocks: v.blocks }])),
      };
      mkdirSync(dirname(GOLDEN), { recursive: true });
      writeFileSync(GOLDEN, JSON.stringify(doc));
      console.log(`wrote ${GOLDEN} (${Object.keys(results).length} renders, ${chromeVersion})`);
    } else {
      if (!existsSync(GOLDEN)) throw new Error(`no golden file at ${GOLDEN} — run with --update first`);
      const gold = JSON.parse(readFileSync(GOLDEN, "utf8"));
      if (gold.meta.signalsVersion !== SIGNALS_VERSION) throw new Error("golden signals version differs — run --update");
      const fails = [];
      let bitExact = 0;
      for (const [k, cur] of Object.entries(results)) {
        const g = gold.renders[k];
        if (!g) { fails.push(`${k}: not in golden file (run --update)`); continue; }
        if (g.hash === cur.hash) { bitExact++; continue; }
        let worst = 0, where = "";
        const nb = Math.min(g.blocks.length, cur.blocks.length);
        for (let b = 0; b < nb; b++)
          for (let i = 0; i < 16; i++) {
            const a = g.blocks[b].bands[i], c = cur.blocks[b].bands[i];
            if (a < BAND_FLOOR_DB && c < BAND_FLOOR_DB) continue;
            const d = Math.abs(a - c);
            if (d > worst) { worst = d; where = `block ${b} band ${i}`; }
          }
        const drms = Math.abs(g.rms - cur.rms);
        if (worst > TOL_BAND_DB || drms > TOL_RMS_DB)
          fails.push(`${k}: drift — worst band Δ ${worst.toFixed(2)} dB (${where}), RMS ${g.rms.toFixed(2)} → ${cur.rms.toFixed(2)} dB`);
        else if (flag("--verbose"))
          console.log(`  ~ ${k}: within tolerance — worst band Δ ${worst.toFixed(3)} dB (${where}), RMS Δ ${drms.toFixed(4)} dB`);
      }
      const total = Object.keys(results).length;
      console.log(`${total} renders: ${bitExact} bit-exact, ${total - bitExact - fails.length} within tolerance, ${fails.length} drifted`);
      console.log(`(golden: ${gold.meta.chrome}; now: ${chromeVersion})`);
      if (fails.length) {
        console.error("FAIL\n  " + fails.join("\n  "));
        console.error("If the change is intended, re-run with --update and commit the new golden file.");
        exitCode = 1;
      } else console.log("dsp-golden check: ok");
    }
  }
} catch (e) {
  console.error("FAIL\n  " + String(e).split("\n").slice(0, 8).join("\n  "));
  exitCode = 1;
}
await browser.close();
process.exit(exitCode);
