#!/usr/bin/env node
/**
 * Centinel port fidelity: run the JS processor and the Rust port (ain_dsp.wasm) side by side in
 * node on identical input, block by block, and compare every output sample bit for bit.
 *
 * Browser math is a moving target (Chrome's Math.exp/log/sin/cos are correctly rounded, node's
 * V8 uses fdlibm/glibc, Rust uses libm), so the JS runs with its transcendental Math functions
 * bound to the Rust's own libm (dsp/tools/libm-shim). With identical math on both sides any
 * difference is a port bug.
 *
 *   node scripts/centinel-lockstep.mjs [--wav=a.wav,b.wav] [--only=name] [--verbose]
 *
 * Builds the libm shim with cargo (wasm32) on first run.
 *
 * Formant is forced to 0 everywhere: since g7c the Rust formant path is a redesign (f64 real
 * FFT, pitch-tied lifter, warped wet envelope, lattice filters), judged by its precision specs
 * (`dsp/crates/ain-centinel/tests/precision.rs`), not by parity with the JS fallback's. With
 * Formant 0 both return the splice output untouched, so everything else stays bit-exact.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const opt = (n) => args.find((a) => a.startsWith(n + "="))?.slice(n.length + 1);
const verbose = args.includes("--verbose");
const only = opt("--only");
const SR = 44100;
const BLOCK = 128;

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const shimPath = path.join(root, "dsp/target/wasm32-unknown-unknown/release/ain_libm_shim.wasm");
if (!fs.existsSync(shimPath)) {
  execFileSync("cargo", ["build", "-q", "--release", "--target", "wasm32-unknown-unknown", "-p", "ain-libm-shim"], {
    cwd: path.join(root, "dsp"),
    stdio: "inherit",
  });
}
const shim = (await WebAssembly.instantiate(fs.readFileSync(shimPath), {})).instance.exports;
const dspModule = await WebAssembly.compile(fs.readFileSync(path.join(root, "src/daw/dsp/ain_dsp.wasm")));

// JS Math with the Rust libm's transcendentals (everything else is exact IEEE either way)
const RMath = Object.create(Math);
for (const [k, f] of [["exp", shim.m_exp], ["log", shim.m_log], ["sin", shim.m_sin], ["cos", shim.m_cos]]) {
  Object.defineProperty(RMath, k, { value: f });
}
Object.defineProperty(RMath, "pow", { value: (x, y) => shim.m_pow(x, y) });

const jsSrc = fs.readFileSync(path.join(root, "src/daw/worklets/centinel-processor.js"), "utf8");
function makeJs() {
  let Proc;
  const AWP = class {
    constructor() {
      this.port = { postMessage() {}, onmessage: null };
    }
  };
  new Function("registerProcessor", "AudioWorkletProcessor", "sampleRate", "Math", jsSrc)(
    (n, c) => (Proc = c),
    AWP,
    SR,
    RMath,
  );
  return new Proc({ processorOptions: {} });
}

const SCALE = { major: 0, minor: 1, dorian: 2, chromatic: 3, custom: 4 };
const INPUT = { soprano: 0, altoTenor: 1, lowMale: 2, instrument: 3, bassInst: 4 };
const NAMES = ["mix", "amount", "speed", "flex", "humanize", "vibrato", "tracking", "formant", "transpose"];
function makeRust() {
  const ex = new WebAssembly.Instance(dspModule, {}).exports;
  if (ex.ain_init(4, SR, BLOCK, 0) !== 0) throw new Error("ain_init");
  const buf = () => ex.memory.buffer;
  return {
    ex,
    config(d) {
      if (typeof d.on === "boolean") ex.ain_set_flag(0, d.on ? 1 : 0);
      if (typeof d.viz === "boolean") ex.ain_set_flag(1, d.viz ? 1 : 0);
      if (typeof d.key === "number") ex.ain_set_flag(2, (((d.key | 0) % 12) + 12) % 12);
      if (typeof d.scale === "string") ex.ain_set_flag(3, SCALE[d.scale] ?? 0);
      if (Array.isArray(d.customPcs)) {
        const f = new Float64Array(buf(), ex.ain_curves_ptr(), d.customPcs.length);
        f.set(d.customPcs);
        ex.ain_set_custom_pcs(d.customPcs.length);
      }
      if (typeof d.midiFollow === "boolean") ex.ain_set_flag(5, d.midiFollow ? 1 : 0);
      if (typeof d.inputType === "string" && d.inputType in INPUT) ex.ain_set_flag(6, INPUT[d.inputType]);
    },
    midi(notes) {
      const f = new Float64Array(buf(), ex.ain_curves_ptr(), notes.length);
      f.set(notes);
      ex.ain_set_midi_notes(notes.length);
    },
    reset() {
      ex.ain_set_flag(7, 1);
    },
    process(inL, inR, params) {
      const b = buf();
      new Float32Array(b, ex.ain_in_ptr(0), BLOCK).set(inL);
      new Float32Array(b, ex.ain_in_ptr(1), BLOCK).set(inR);
      const p = new Float32Array(b, ex.ain_params_ptr(), NAMES.length);
      NAMES.forEach((n, i) => (p[i] = params[n][0]));
      if (ex.ain_process(BLOCK, 1) !== 0) throw new Error("ain_process");
      return [new Float32Array(b, ex.ain_out_ptr(0), BLOCK).slice(), new Float32Array(b, ex.ain_out_ptr(1), BLOCK).slice()];
    },
  };
}

// ── signals ──
function readWav(file) {
  const b = fs.readFileSync(file);
  let o = 12, fmt, data;
  while (o < b.length) {
    const id = b.toString("ascii", o, o + 4), sz = b.readUInt32LE(o + 4);
    if (id === "fmt ") fmt = { ch: b.readUInt16LE(o + 10), sr: b.readUInt32LE(o + 12), bits: b.readUInt16LE(o + 22) };
    if (id === "data") data = b.subarray(o + 8, o + 8 + sz);
    o += 8 + sz + (sz & 1);
  }
  if (!fmt || fmt.bits !== 16) throw new Error(`${file}: need 16-bit PCM`);
  const n = data.length / 2 / fmt.ch;
  const L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    L[i] = data.readInt16LE(i * 2 * fmt.ch) / 32768;
    R[i] = data.readInt16LE((i * fmt.ch + (fmt.ch > 1 ? 1 : 0)) * 2) / 32768;
  }
  return [L, R];
}
function vox(n) {
  const x = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR, p = (i % (SR * 4)) / (SR * 4);
    if (p > 0.85) continue;
    const glide = p < 0.4 ? 0 : Math.min(1, (p - 0.4) / 0.08) * 3;
    const f0 = 220 * Math.pow(2, (glide + 0.4 * Math.sin(2 * Math.PI * 5.5 * t)) / 12);
    ph += (2 * Math.PI * f0) / SR;
    let s = 0;
    for (let h = 1; h <= 12; h++) {
      const fh = f0 * h;
      s += (Math.exp(-((fh - 700) ** 2) / 2e5) + 0.6 * Math.exp(-((fh - 1200) ** 2) / 3e5) + 0.15 / h) * Math.sin(h * ph);
    }
    x[i] = 0.18 * s * (0.55 + 0.45 * Math.sin(2 * Math.PI * 2.2 * t) ** 2);
  }
  return x;
}
function melody(n) {
  // stepped notes incl. out-of-key, octave leaps, rests; 5 Hz vibrato
  const notes = [57, 59.3, 61.6, 62, 64.4, 66.2, 69, 57, 45.5, 73.1, 0, 64, 63.5, 76.2];
  const x = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR, k = Math.floor(t / 0.35) % notes.length, m = notes[k];
    if (m === 0) continue;
    const f = 440 * Math.pow(2, (m - 69 + 0.25 * Math.sin(2 * Math.PI * 5 * t)) / 12);
    ph += (2 * Math.PI * f) / SR;
    x[i] = 0.25 * (Math.sin(ph) + 0.5 * Math.sin(2 * ph) + 0.25 * Math.sin(3 * ph));
  }
  return x;
}
function noiseBursts(n) {
  let s = 12345;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const t = i / SR;
    x[i] = (t % 0.5 < 0.06 ? 0.4 : 0.002) * ((s / 4294967296) * 2 - 1);
  }
  return x;
}
const dur = 8 * SR;
const signals = [
  ["vox", vox(dur)],
  ["melody", melody(dur)],
  ["noise", noiseBursts(dur / 2)],
];
const wavs = (opt("--wav") || "").split(",").filter(Boolean);
for (const w of wavs) {
  const [L, R] = readWav(w);
  signals.push([path.basename(path.dirname(w)) + "/" + path.basename(w), L, R]);
}

// ── scenarios: params + config + mid-run events ──
const pop = { mix: 1, amount: 1, speed: 30, flex: 0, humanize: 0, vibrato: 0, tracking: 1, formant: 0, transpose: 0 };
const cfg = { on: true, key: 9, scale: "major", inputType: "altoTenor", viz: true, midiFollow: false };
const scenarios = [
  ["pop", pop, cfg],
  ["robot", { ...pop, speed: 0 }, cfg],
  ["slow-humanize", { ...pop, speed: 120, humanize: 0.7, vibrato: 0.6 }, { ...cfg, key: 2, scale: "minor" }],
  ["flex-flatvib", { ...pop, speed: 18, flex: 45, vibrato: -0.6, amount: 0.7 }, { ...cfg, scale: "dorian", key: 5 }],
  ["loose-transpose-mix", { ...pop, tracking: 0.3, transpose: 3, mix: 0.6 }, { ...cfg, scale: "chromatic" }],
  ["custom-low", { ...pop, speed: 40 }, { ...cfg, scale: "custom", customPcs: [0, 3, 5, 7, 10, 2.5, 13, -1], inputType: "lowMale" }],
  ["midi-soprano", { ...pop, speed: 10 }, { ...cfg, midiFollow: true, inputType: "soprano" }, { midi: [60, 64, 67, 71] }],
  ["toggle-reset", pop, cfg, { events: true }],
];

let fails = 0;
for (const [sname, L, Rin] of signals) {
  const R = Rin || L;
  for (const [name, params, config, extra = {}] of scenarios) {
    if (only && !`${sname}:${name}`.includes(only)) continue;
    const js = makeJs(), rs = makeRust();
    js.port.onmessage({ data: { type: "config", ...config } });
    rs.config(config);
    if (extra.midi) {
      js.port.onmessage({ data: { type: "midi", notes: extra.midi } });
      rs.midi(extra.midi);
    }
    const P = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, new Float32Array([v])]));
    const n = Math.floor(L.length / BLOCK) * BLOCK;
    const jl = new Float32Array(BLOCK), jr = new Float32Array(BLOCK);
    let first = -1, maxd = 0, act = 0, ref = 0;
    for (let o = 0; o < n; o += BLOCK) {
      const blk = o / BLOCK;
      if (extra.events) {
        // off for a while, back on, a transport reset, a key change, a speed jump
        if (blk === 300) { js.port.onmessage({ data: { type: "config", on: false } }); rs.config({ on: false }); }
        if (blk === 420) { js.port.onmessage({ data: { type: "config", on: true } }); rs.config({ on: true }); }
        if (blk === 900) { js.port.onmessage({ data: { type: "reset" } }); rs.reset(); }
        if (blk === 1300) { js.port.onmessage({ data: { type: "config", key: 4, scale: "minor" } }); rs.config({ key: 4, scale: "minor" }); }
        if (blk === 1700) { P.speed[0] = 0; P.humanize[0] = 0.5; }
      }
      const iL = L.subarray(o, o + BLOCK), iR = R.subarray(o, o + BLOCK);
      js.process([[iL, iR]], [[jl, jr]], P);
      const [rl, rr] = rs.process(iL, iR, P);
      for (let i = 0; i < BLOCK; i++) {
        const d = Math.max(Math.abs(jl[i] - rl[i]), Math.abs(jr[i] - rr[i]));
        const same = Object.is(jl[i], rl[i]) && Object.is(jr[i], rr[i]);
        if (!same && first < 0) first = o + i;
        if (d > maxd) maxd = d;
        // activity: how far the corrected output is from the latency-aligned dry input
        const k = o + i - 1024;
        if (k >= 0) {
          const e = rl[i] - L[k];
          act += e * e;
          ref += L[k] * L[k];
        }
      }
    }
    const ok = first < 0;
    if (!ok) fails++;
    const actDb = 10 * Math.log10((act + 1e-30) / (ref + 1e-30));
    console.log(
      `${ok ? "ok  " : "FAIL"} ${sname}:${name}`.padEnd(48) +
        ` change vs dry ${actDb.toFixed(1).padStart(6)} dB` +
        (ok ? "" : ` — first diff at sample ${first} (${(first / SR).toFixed(3)} s), max |Δ| ${maxd.toExponential(2)}`),
    );
    if (!ok && verbose) process.exitCode = 1;
  }
}
console.log(fails ? `centinel-lockstep: ${fails} scenario(s) differ` : "centinel-lockstep: ok (bit-exact)");
process.exitCode = fails ? 1 : 0;
