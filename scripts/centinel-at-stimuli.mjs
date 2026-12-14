#!/usr/bin/env node
/**
 * Auto-Tune comparison stimuli: voice-like test files with known pitch contours, to render
 * through Auto-Tune at fixed settings and through centinel at the matching ones. Each answers one
 * question about one knob (results: docs/CENTINEL-vs-SOURCES.md, g7d).
 *
 *   node scripts/centinel-at-stimuli.mjs [--out=dir]     → <dir>/*.wav (44.1 kHz, 16-bit, mono)
 *
 * Every file starts with a sync click at 0.25 s (one sample, −6 dBFS) and 0.75 s of silence, so a
 * render can be aligned to its source by the click whatever the plug-in's latency. Pitches are in
 * A major (key A), the voice is a harmonic source through a three-formant vowel envelope (formants
 * fixed while the pitch moves, like a singer), with 8 ms attacks and 30 ms releases.
 */
import fs from "node:fs";
import path from "node:path";

const SR = 44100;
const out = (process.argv.find((a) => a.startsWith("--out=")) || "--out=at-stimuli").slice(6);
fs.mkdirSync(out, { recursive: true });

const VOWELS = {
  a: [[700, 80], [1220, 90], [2600, 120]],
  i: [[300, 60], [2300, 100], [3000, 120]],
  u: [[320, 60], [800, 80], [2400, 120]],
};
const midiHz = (m) => 440 * 2 ** ((m - 69) / 12);
const envAt = (f, v) =>
  VOWELS[v].reduce((s, [fc, bw]) => {
    const a = (f * f - fc * fc) / (bw * fc), b = f / fc;
    return s + 1 / Math.max(1e-3, Math.hypot(a, b));
  }, 0);

// deterministic noise
let seed = 0x2545f491;
const rnd = () => {
  seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0;
  return seed / 4294967296 * 2 - 1;
};

/** A track under construction. */
class Track {
  constructor() { this.x = []; this.marks = []; }
  silence(s) { for (let i = 0; i < Math.round(s * SR); i++) this.x.push(0); return this; }
  click() { this.silence(0.25); this.x.push(0.5); this.silence(0.75); return this; }
  mark(label) { this.marks.push([(this.x.length / SR).toFixed(3), label]); return this; }
  /**
   * Voiced segment: `pitch(t)` MIDI over `dur` s, vowel `v`, level `amp`, optional `noise`
   * (breath, relative), `jitter` (period jitter, semitones rms).
   */
  voice(dur, pitch, { v = "a", amp = 0.25, noise = 0, jitter = 0, attack = 0.008, release = 0.03 } = {}) {
    const n = Math.round(dur * SR);
    const ph = new Float64Array(40);
    let jit = 0, hp = 0, prev = 0;
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      if (jitter && i % 64 === 0) jit = jit * 0.7 + rnd() * jitter;
      const f0 = midiHz(pitch(t) + jit);
      let y = 0, norm = 0;
      for (let h = 1; h <= 40 && h * f0 < 6000; h++) {
        const a = envAt(h * f0, v) / h;
        ph[h - 1] += (2 * Math.PI * h * f0) / SR;
        y += a * Math.sin(ph[h - 1] + h * 0.7);
        norm += a;
      }
      y /= norm || 1;
      if (noise) { const w = rnd(); hp = 0.85 * (hp + w - prev); prev = w; y += noise * hp; }
      const g = Math.min(1, t / attack, (dur - t) / release);
      this.x.push(amp * 1.6 * y * Math.max(0, g));
    }
    return this;
  }
  /** Unvoiced: "s" (≈5–10 kHz), "sh" (≈2.5–6 kHz), "breath" (broad), `dur` s. */
  hiss(dur, kind, amp = 0.08) {
    const n = Math.round(dur * SR);
    let a = 0, b = 0, prev = 0;
    for (let i = 0; i < n; i++) {
      const w = rnd();
      let y;
      if (kind === "s") { a = 0.35 * (a + w - prev); y = a; }
      else if (kind === "sh") { a = 0.6 * (a + w - prev); b = 0.55 * b + 0.45 * a; y = b * 1.8; }
      else { b = 0.9 * b + 0.1 * w; y = (w * 0.3 + b) * 0.8; }
      prev = w;
      const g = Math.min(1, i / (0.02 * SR), (n - i) / (0.02 * SR));
      this.x.push(amp * y * g);
    }
    return this;
  }
  write(name, about) {
    const n = this.x.length, buf = Buffer.alloc(44 + n * 2);
    buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVEfmt ", 8);
    buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34); buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
    for (let i = 0; i < n; i++)
      buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(this.x[i] * 32767))), 44 + i * 2);
    fs.writeFileSync(path.join(out, name + ".wav"), buf);
    if (name !== "all") all.push([name, this]);
    manifest.push({ file: name + ".wav", seconds: +(n / SR).toFixed(2), about, marks: this.marks });
  }
}
const manifest = [];
const all = [];
const hold = (m) => () => m;
const A3 = 57, B3 = 59, Cs4 = 61, D4 = 62, E4 = 64, Fs4 = 66, Gs4 = 68, A4 = 69;
/** Legato line: [[midi, seconds], ...] with `glide` s portamento between notes. */
const line = (notes, glide = 0.03) => {
  const starts = []; let t0 = 0;
  for (const [, d] of notes) { starts.push(t0); t0 += d; }
  return [t0, (t) => {
    let k = starts.length - 1;
    while (k > 0 && t < starts[k]) k--;
    const m = notes[k][0];
    if (k > 0 && t - starts[k] < glide) {
      const u = (t - starts[k]) / glide, p = notes[k - 1][0];
      return p + (m - p) * (0.5 - 0.5 * Math.cos(Math.PI * u));
    }
    return m;
  }];
};

// 1. step — Retune Speed: how fast, and along what curve, a note is pulled in
{
  const t = new Track().click();
  t.mark("isolated notes, each 1.2 s, off by +40/−35/+25/−45¢");
  for (const m of [A3 + 0.4, B3 - 0.35, Cs4 + 0.25, E4 - 0.45]) t.voice(1.2, hold(m)).silence(0.4);
  t.mark("legato line A3+30 → C#4−30 → B3+20 → E4−40 → A3+10, 1 s each, 30 ms glides");
  const [d, f] = line([[A3 + 0.3, 1], [Cs4 - 0.3, 1], [B3 + 0.2, 1], [E4 - 0.4, 1], [A3 + 0.1, 1]]);
  t.voice(d, f).silence(0.5);
  t.write("step", "Retune Speed — onset and note-change trajectories of off-pitch notes");
}
// 2. lengths — Humanize: short notes vs the sustained part of long ones
{
  const t = new Track().click();
  const drift = (m) => (x) => m + 0.25 + 0.12 * Math.sin(2 * Math.PI * 0.8 * x);
  t.mark("isolated notes 0.15/0.3/0.6/1.2/2.4 s at +25¢ with slow ±12¢ drift");
  for (const d of [0.15, 0.3, 0.6, 1.2, 2.4]) t.voice(d, drift(Cs4)).silence(0.35);
  t.mark("run of eight 150 ms legato notes, then a 2.4 s hold, all +25¢");
  const notes = [A3, B3, Cs4, D4, E4, D4, Cs4, B3].map((m) => [m + 0.25, 0.15]);
  notes.push([A3 + 0.25, 2.4]);
  const [d, f] = line(notes, 0.02);
  t.voice(d, (x) => f(x) + (x > d - 2.4 ? 0.12 * Math.sin(2 * Math.PI * 0.8 * x) : 0)).silence(0.5);
  t.write("lengths", "Humanize — short notes, runs and long sustains, slightly off and drifting");
}
// 3. offsets — Flex-Tune: how far off a note can be and still be left alone; scoops
{
  const t = new Track().click();
  t.mark("held notes 1 s at 0, +5, −10, +15, −20, +30, −40, +50¢ (alternating C#4/E4)");
  [0, 5, -10, 15, -20, 30, -40, 50].forEach((c, i) => t.voice(1.0, hold((i % 2 ? E4 : Cs4) + c / 100)).silence(0.25));
  t.mark("two scoops: from 150¢ below over 200 ms into C#4 and E4, held 0.8 s");
  for (const m of [Cs4, E4])
    t.voice(1.0, (x) => m - 1.5 * Math.max(0, 1 - x / 0.2) ** 2).silence(0.3);
  t.mark("held E4 with a 300 ms fall-off of −200¢ at the end");
  t.voice(1.3, (x) => E4 - (x > 1.0 ? 2 * ((x - 1.0) / 0.3) ** 2 : 0)).silence(0.5);
  t.write("offsets", "Flex-Tune — detuned holds, scoops and a fall-off");
}
// 4. vibrato — Natural Vibrato: what happens to vibrato already in the voice
{
  const t = new Track().click();
  const vib = (c, depth, delay = 0) => (x) =>
    c + (x > delay ? depth * Math.sin(2 * Math.PI * 5.5 * (x - delay)) * Math.min(1, (x - delay) / 0.3) : 0);
  t.mark("2.5 s notes: C#4 in tune ±25¢, ±60¢; E4 +30¢ ±40¢; C#4 straight 0.8 s then ±40¢");
  t.voice(2.5, vib(Cs4, 0.25)).silence(0.3);
  t.voice(2.5, vib(Cs4, 0.6)).silence(0.3);
  t.voice(2.5, vib(E4 + 0.3, 0.4)).silence(0.3);
  t.voice(2.5, vib(Cs4, 0.4, 0.8)).silence(0.5);
  t.write("vibrato", "Natural Vibrato — 5.5 Hz vibrato of known depth, centred and off-centre");
}
// 5. glide — note boundaries: where the target switches, and hysteresis
{
  const t = new Track().click();
  t.mark("slow glide A3 → A4 over 6 s, then back down over 6 s");
  t.voice(12, (x) => A3 + 12 * (x < 6 ? x / 6 : (12 - x) / 6)).silence(0.4);
  t.mark("octave leaps A3 ↔ A4, 0.6 s each");
  const [d, f] = line([[A3, 0.6], [A4, 0.6], [A3, 0.6], [A4, 0.6]], 0.04);
  t.voice(d, f).silence(0.5);
  t.write("glide", "Note targeting — slow chromatic sweep both ways (switch points) and leaps");
}
// 6. formant — Transpose / Formant: vowels in tune, so only the shift acts
{
  const t = new Track().click();
  t.mark("in-tune A3: /a/, /i/, /u/ 1.5 s each");
  for (const v of ["a", "i", "u"]) t.voice(1.5, hold(A3), { v }).silence(0.3);
  t.mark("in-tune E4 /a/ 1.5 s");
  t.voice(1.5, hold(E4)).silence(0.5);
  t.write("formant", "Transpose & Formant — vowels with known formants");
}
// 7. consonants — unvoiced sounds between vowels
{
  const t = new Track().click();
  t.mark("vowel C#4+30 – s – vowel E4−30");
  t.voice(0.6, hold(Cs4 + 0.3)).hiss(0.18, "s").voice(0.6, hold(E4 - 0.3)).silence(0.4);
  t.mark("vowel – sh – vowel");
  t.voice(0.6, hold(Cs4 + 0.3)).hiss(0.2, "sh").voice(0.6, hold(E4 - 0.3)).silence(0.4);
  t.mark("vowel – breath (0.4 s) – vowel");
  t.voice(0.6, hold(B3 - 0.3)).hiss(0.4, "breath", 0.05).voice(0.6, hold(Cs4 + 0.3)).silence(0.4);
  t.mark("long sss (0.6 s) into vowel");
  t.hiss(0.6, "s").voice(0.8, hold(A3 + 0.3)).silence(0.5);
  t.write("consonants", "Consonants — s, sh, breath between off-pitch vowels");
}
// 8. rough — Tracking: breathy and raspy voices
{
  const t = new Track().click();
  t.mark("C#4+30 1.5 s clean, breathy, raspy, breathy+raspy");
  t.voice(1.5, hold(Cs4 + 0.3)).silence(0.3);
  t.voice(1.5, hold(Cs4 + 0.3), { noise: 0.25 }).silence(0.3);
  t.voice(1.5, hold(Cs4 + 0.3), { jitter: 0.08 }).silence(0.3);
  t.voice(1.5, hold(Cs4 + 0.3), { noise: 0.25, jitter: 0.08 }).silence(0.5);
  t.write("rough", "Tracking — the same note clean, breathy, raspy, both");
}

// all — every stimulus back to back (each keeps its own sync click), for a four-bounce pass
{
  const t = new Track();
  for (const [name, tr] of all) {
    const off = t.x.length / SR;
    t.marks.push([off.toFixed(3), `── ${name}.wav starts`]);
    for (const [m, l] of tr.marks) t.marks.push([(off + +m).toFixed(3), l]);
    for (const v of tr.x) t.x.push(v);
  }
  t.write("all", "Every stimulus above, back to back (for the four-render pass)");
}

fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify({ sampleRate: SR, key: "A major", files: manifest }, null, 1));
console.log(`wrote ${manifest.length} stimuli → ${out}`);
for (const m of manifest) console.log(`  ${m.file.padEnd(16)} ${String(m.seconds).padStart(6)} s  ${m.about}`);
