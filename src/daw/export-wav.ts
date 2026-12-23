// ── export-wav — the bounce's export stage, in Rust (dsp/crates/ain-export) ──
// Measures the rendered mix (ITU-R BS.1770-4 / EBU R128 integrated loudness, Loudness
// Range, max momentary / short-term, 4× true peak) and writes the WAV in one pass:
// 16- or 24-bit PCM with TPDF dither, or 32-bit float. No JS fallback: if the module
// can't load, the bounce says so (and DspUnavailableBanner already does).
//
// Each export gets a fresh instance of the page's compiled module — its arena allocator
// never frees, and an instance per bounce keeps that bounded and keeps it away from the
// device instances in the worklets.

import { loadDspModule } from "./dsp-wasm";

export type WavFormat = "pcm16" | "pcm24" | "float32";

export const WAV_FORMATS: Record<WavFormat, { code: number; label: string; title: string }> = {
  pcm16: { code: 0, label: "16-bit", title: "16-bit PCM — CD / streaming masters" },
  pcm24: { code: 1, label: "24-bit", title: "24-bit PCM — the usual mixdown / stem format" },
  float32: {
    code: 2,
    label: "32-bit float",
    title: "32-bit float — the render exactly, overs above 0 dBFS kept",
  },
};

/** What the export measured. Loudness in LUFS / LU, peaks in dBTP / dBFS. */
export interface BounceReport {
  integrated: number;
  lra: number;
  maxMomentary: number;
  maxShortTerm: number;
  truePeak: number;
  samplePeak: number;
  /** samples clamped at full scale (integer formats; float keeps overs) */
  clipped: number;
  format: WavFormat;
  dither: boolean;
  sampleRate: number;
  seconds: number;
}

/** Fixed dither seed: the same bounce writes the same file. */
const DITHER_SEED = 0x41494e31;
const ABI = 6;

interface ExportExports {
  memory: WebAssembly.Memory;
  ain_abi_version(): number;
  ain_export_begin(sr: number, format: number, dither: number, seed: number): number;
  ain_export_chunk(): number;
  ain_export_in_ptr(ch: number): number;
  ain_export_push(n: number): number;
  ain_export_header(frames: number): number;
  ain_export_out_ptr(): number;
  ain_export_finish(): number;
}

/**
 * Meter `buf` and encode it as a stereo WAV (a mono buffer is written to both channels).
 * `onProgress` gets 0…1.
 */
export async function exportWav(
  buf: AudioBuffer,
  format: WavFormat,
  opts: { dither?: boolean; onProgress?: (p: number) => void } = {},
): Promise<{ wav: Blob; report: BounceReport }> {
  const mod = await loadDspModule();
  if (!mod)
    throw new Error("Couldn't load the Rust DSP module, so the WAV can't be written");
  const inst = await WebAssembly.instantiate(mod, {});
  const ex = inst.exports as unknown as ExportExports;
  if (ex.ain_abi_version() !== ABI)
    throw new Error(`DSP module ABI ${ex.ain_abi_version()} ≠ ${ABI} (stale build?)`);
  const dither = format !== "float32" && opts.dither !== false;
  if (ex.ain_export_begin(buf.sampleRate, WAV_FORMATS[format].code, dither ? 1 : 0, DITHER_SEED) !== 0)
    throw new Error("The export stage refused the settings");

  const L = buf.getChannelData(0);
  const R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
  const n = buf.length;
  const chunk = ex.ain_export_chunk();
  // memory can grow inside any call: build views after each one, copy bytes out at once
  const take = (len: number) => new Uint8Array(ex.memory.buffer, ex.ain_export_out_ptr(), len).slice();
  const parts: BlobPart[] = [take(ex.ain_export_header(n))];
  for (let c = 0; c < n; c += chunk) {
    const m = Math.min(chunk, n - c);
    new Float32Array(ex.memory.buffer, ex.ain_export_in_ptr(0), m).set(L.subarray(c, c + m));
    new Float32Array(ex.memory.buffer, ex.ain_export_in_ptr(1), m).set(R.subarray(c, c + m));
    parts.push(take(ex.ain_export_push(m)));
    if ((c / chunk) % 16 === 15) {
      opts.onProgress?.(c / n);
      await new Promise((r) => setTimeout(r, 0)); // keep the page responsive
    }
  }
  const r = new Float64Array(ex.memory.buffer, ex.ain_export_finish(), 7);
  const report: BounceReport = {
    integrated: r[0]!,
    lra: r[1]!,
    maxMomentary: r[2]!,
    maxShortTerm: r[3]!,
    truePeak: r[4]!,
    samplePeak: r[5]!,
    clipped: r[6]!,
    format,
    dither,
    sampleRate: buf.sampleRate,
    seconds: n / buf.sampleRate,
  };
  opts.onProgress?.(1);
  return { wav: new Blob(parts, { type: "audio/wav" }), report };
}
