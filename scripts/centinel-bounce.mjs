#!/usr/bin/env node
/**
 * Bounce a WAV through centinel in node — the shipped Rust/WASM (default) or the JS fallback —
 * for scoring against an Auto-Tune goal with scripts/centinel-score.mjs. No browser needed.
 *
 *   node scripts/centinel-bounce.mjs --dry=in.wav --out=wet.wav [--engine=wasm|js]
 *        [--preset=pop|nat|soft|robot] [--speed=20 --humanize=0.18 ...] [--key=9 --scale=major]
 */
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const opt = (n, d) => args.find((a) => a.startsWith(n + "="))?.slice(n.length + 1) ?? d;
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SR_EXPECT = 44100;
const BLOCK = 128;

// same presets as scripts/centinel-render.mjs
const PRESETS = {
  pop: { speed: 20, flex: 0, humanize: 0.18, vibrato: 0, amount: 1, formant: 0.85, tracking: 1, mix: 1, transpose: 0 },
  nat: { speed: 55, flex: 18, humanize: 0.3, vibrato: 0, amount: 0.85, formant: 0.85, tracking: 1, mix: 1, transpose: 0 },
  soft: { speed: 90, flex: 35, humanize: 0.4, vibrato: 0, amount: 0.7, formant: 0.85, tracking: 1, mix: 1, transpose: 0 },
  robot: { speed: 0, flex: 0, humanize: 0, vibrato: -1, amount: 1, formant: 0, tracking: 1, mix: 1, transpose: 0 },
};
const NAMES = ["mix", "amount", "speed", "flex", "humanize", "vibrato", "tracking", "formant", "transpose"];
const params = { ...PRESETS[opt("--preset", "pop")] };
for (const n of NAMES) if (opt("--" + n) !== undefined) params[n] = Number(opt("--" + n));
const config = { on: true, key: Number(opt("--key", 9)), scale: opt("--scale", "major"), inputType: opt("--input", "altoTenor"), viz: false };

function readWav(file) {
  const b = fs.readFileSync(file);
  let o = 12, fmt, data;
  while (o + 8 <= b.length) {
    const id = b.toString("ascii", o, o + 4), sz = b.readUInt32LE(o + 4);
    if (id === "fmt ") fmt = { ch: b.readUInt16LE(o + 10), sr: b.readUInt32LE(o + 12), bits: b.readUInt16LE(o + 22) };
    if (id === "data") data = b.subarray(o + 8, o + 8 + sz);
    o += 8 + sz + (sz & 1);
  }
  if (!fmt || fmt.bits !== 16) throw new Error(`${file}: need 16-bit PCM`);
  if (fmt.sr !== SR_EXPECT) console.warn(`${file}: ${fmt.sr} Hz (processing at that rate)`);
  const n = data.length / 2 / fmt.ch, L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    L[i] = data.readInt16LE(i * 2 * fmt.ch) / 32768;
    R[i] = data.readInt16LE((i * fmt.ch + (fmt.ch > 1 ? 1 : 0)) * 2) / 32768;
  }
  return { L, R, sr: fmt.sr };
}
function writeWav(file, L, R, sr) {
  const n = L.length, b = Buffer.alloc(44 + n * 4);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 4, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 4, 28);
  b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 4, 40);
  const q = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
  for (let i = 0; i < n; i++) { b.writeInt16LE(q(L[i]), 44 + i * 4); b.writeInt16LE(q(R[i]), 46 + i * 4); }
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, b);
}

const { L, R, sr } = readWav(opt("--dry"));
const engine = opt("--engine", "wasm");
const P = Object.fromEntries(NAMES.map((n) => [n, new Float32Array([params[n]])]));
let step;
if (engine === "js") {
  let Proc;
  globalThis.sampleRate = sr;
  new Function("registerProcessor", "AudioWorkletProcessor", "sampleRate", fs.readFileSync(path.join(root, "src/daw/worklets/centinel-processor.js"), "utf8"))(
    (n, c) => (Proc = c), class { constructor() { this.port = { postMessage() {} }; } }, sr);
  const p = new Proc({ processorOptions: {} });
  p.port.onmessage({ data: { type: "config", ...config } });
  const oL = new Float32Array(BLOCK), oR = new Float32Array(BLOCK);
  step = (iL, iR) => { p.process([[iL, iR]], [[oL, oR]], P); return [oL, oR]; };
} else {
  const mod = await WebAssembly.compile(fs.readFileSync(path.join(root, "src/daw/dsp/ain_dsp.wasm")));
  const ex = new WebAssembly.Instance(mod, {}).exports;
  if (ex.ain_init(4, sr, BLOCK, 0) !== 0) throw new Error("ain_init");
  const SC = { major: 0, minor: 1, dorian: 2, chromatic: 3, custom: 4 }, IN = { soprano: 0, altoTenor: 1, lowMale: 2, instrument: 3, bassInst: 4 };
  ex.ain_set_flag(2, config.key); ex.ain_set_flag(3, SC[config.scale] ?? 0); ex.ain_set_flag(6, IN[config.inputType] ?? 1); ex.ain_set_flag(1, 0);
  step = (iL, iR) => {
    const b = ex.memory.buffer;
    new Float32Array(b, ex.ain_in_ptr(0), BLOCK).set(iL); new Float32Array(b, ex.ain_in_ptr(1), BLOCK).set(iR);
    const pp = new Float32Array(b, ex.ain_params_ptr(), NAMES.length); NAMES.forEach((n, i) => (pp[i] = params[n]));
    ex.ain_process(BLOCK, 1);
    return [new Float32Array(b, ex.ain_out_ptr(0), BLOCK), new Float32Array(b, ex.ain_out_ptr(1), BLOCK)];
  };
}
const n = Math.floor(L.length / BLOCK) * BLOCK, oL = new Float32Array(n), oR = new Float32Array(n);
for (let o = 0; o < n; o += BLOCK) {
  const [a, c] = step(L.subarray(o, o + BLOCK), R.subarray(o, o + BLOCK));
  oL.set(a, o); oR.set(c, o);
}
writeWav(opt("--out"), oL, oR, sr);
console.log(`bounced ${opt("--dry")} → ${opt("--out")} (${engine}, ${JSON.stringify(params)})`);
