# dsp/ — Rust DSP → `ain_dsp.wasm`

The custom audio devices, in Rust, compiled to **one** WebAssembly module (refactor plan Phase
1–2). **The Rust is the reference implementation** ([ADR-0003](../docs/adr/0003-precision-over-parity.md)):
each device is judged against the math (precision specs), not against the JS processors it came
from. Those were retired in plan 2.6: the Rust is the only implementation. If the module can't
load, the devices pass audio through and the studio says so (`DspUnavailableBanner`).

| Device | Rust | Ported from (retired) | Status |
| --- | --- | --- | --- |
| cliplim | `crates/ain-cliplim` | `cliplim-processor.js` | **rebuilt** (4× oversampled ADAA clipper, true-peak limiter), **default WASM**; the limiter runs again after the detail restore so the ceiling holds at any `preserve` (audit B7) |
| speccomp | `crates/ain-speccomp` | `speccomp-processor.js` | **refined**: `f64` real FFT, smooth bands (static curve ≤ 0.12 dB anywhere), bit-perfect transparency, 3.5–4.4× faster than JS; default WASM |
| impartialer | `crates/ain-impartialer` | `impartialer-processor.js` | **redesigned** (peak-locked phase vocoder, per-partial exact shift, harmonic-sieve F0s, mid-spectrum decisions), default WASM — SPECTRAL.md §4.3 |
| centinel | `crates/ain-centinel` | `centinel-processor.js` | **ported** bit-exact from the JS live path (E/H detect, cycle splice, note law, LPC formant; verified in lockstep, #53); 2.3× faster, no GC. `g7a-align` accuracy pass: read-aligned ratio, ~8¢ median from Auto-Tune (was 18); `g7b-voicing`: consonants pass through untouched, no onset wobble; `g7c-formant`: redesigned formant preserve (±0.7% under ±4 st); `g7d-autotune`: retune fitted to Auto-Tune Pro 11 (within 0.2¢ median at Retune 20), Pro 11 knob units; `g7e-throat-detune`: Natural Vibrato calibrated to Pro 11, Throat Length + Detune added; `g7g-low-latency`: Low Latency mode (~3.5–5 ms voiced delay vs 23); `g7h-preserve-real`: preserve holds on real singing (was leaking 35–60 % of a Transpose's formant move); `g7i-formant-semitones`: Formant knob in semitones at full strength (Pro 11 real-vocal refs), 48-pole envelope; `g7j-note-bypass`: per-note Bypass (Pro 11), `ain_set_bypass_pcs`; `g7k-formant-mud`: formant moves no longer spray mud under f0 (envelope averaged 20 ms, linear coefficient ramp); ~38× realtime native (pop, formant on); precision specs in `tests/precision.rs` |
| export stage | `crates/ain-export` | `src/daw/data/audio-store.ts` `encodeWavPcm16` (removed) | **new**: ITU-R BS.1770-4 / EBU R128 integrated loudness, LRA, max momentary / short-term, 4× true peak (passes EBU Tech 3341 #1–5, 9–23 and Tech 3342 #1–4); TPDF dither (error power 0.25 LSB² everywhere on the waveform), 16/24-bit PCM and 32-bit float WAV. Main thread, one fresh instance per bounce (`export-wav.ts`) |

## Layout

```
dsp/
  rust-toolchain.toml     # pinned rustc (reproducible .wasm); wasm target added explicitly
  .cargo/config.toml      # wasm32: +simd128, 64 KiB stack
  crates/
    ain-dsp-core/         # no_std helpers: libm math, JS-exact rounding, denormal flush, f64 Hann/OLA
    ain-spectral/         # f64 real-input FFT (realfft/rustfft, WASM SIMD), planned at init
    ain-cliplim/          # one crate per device: no_std + alloc, `new()` allocates, `process()` never does
    ain-speccomp/         #   tests/precision.rs: specs vs the math · examples/<device>_bench.rs: native ×realtime
                          #   examples/tune.rs: sweeps the smooth-band constants against the specs
    ain-impartialer/
    ain-centinel/         #   ported with the JS's numerics (f32 storage, JS rounding), since refined
    ain-export/           # bounce export stage (main thread, std): BS.1770-4 / R128 loudness + true
                          #   peak, TPDF dither, WAV writer · tests/precision.rs: EBU 3341 / 3342 signals
  wasm/                   # cdylib `ain_dsp`: flat C ABI over all devices + the export stage (ABI v6)
```

Outside `dsp/`:
- `src/daw/dsp/ain_dsp.wasm` — the committed build output (Vercel has no Rust toolchain).
- `src/daw/dsp-wasm.ts` — compile-once loader, per-context shim registration, load status.
- `src/daw/worklets/wasm-device-processor.js` — the generic worklet shim.
- `src/daw/components/DspUnavailableBanner.tsx` — the notice when the module can't load.
- `scripts/dsp-build.mjs`, `scripts/dsp-golden.mjs`, `scripts/dsp-wasm-live.check.mjs`.

## Toolchain

```bash
rustup toolchain install 1.97.0 --profile minimal --component clippy,rustfmt \
  --target wasm32-unknown-unknown          # version = dsp/rust-toolchain.toml
npm ci                                     # brings wasm-opt (npm `binaryen`, pinned exactly)

npm run dsp:test          # native: cargo test (alloc guard, denormal tail) + clippy -D warnings
npm run dsp:build         # cargo build wasm32 release → wasm-opt -O3 → src/daw/dsp/ain_dsp.wasm
npm run dsp:build -- --check   # rebuild to a temp file; fail if ≠ the committed .wasm (CI)
npm run check:dsp-wasm-live    # browser: WASM live path; a 404 → passthrough + the notice (needs `npm run dev`)
npm run dsp:perf          # ×realtime per device
```

**Any change under `dsp/` → `npm run dsp:build` and commit `src/daw/dsp/ain_dsp.wasm` in the same
commit.** CI's `rust` job rebuilds it and fails on any byte difference. The build is
reproducible because rustc is pinned, wasm-opt is pinned, machine paths are remapped
(`--remap-path-prefix`), and wasm-opt gets an explicit feature list.

Target features (all: Chrome 91+, Firefox 89+, Safari 16.4+): rustc's wasm32 defaults
(bulk-memory, multivalue, mutable-globals, nontrapping-float-to-int, reference-types, sign-ext)
plus `simd128`. `wasm-opt` never gets `--all-features`.

## Runtime model

```mermaid
sequenceDiagram
  participant M as main thread (dsp-wasm.ts)
  participant W as worklet scope (shim)
  participant R as wasm instance (Rust)
  M->>M: compileStreaming(ain_dsp.wasm) — once per page
  M->>W: addModule(wasm-device-processor.js) — once per AudioContext
  M->>W: new AudioWorkletNode("ain-cliplim-wasm", {processorOptions: {module}})
  W->>R: new WebAssembly.Instance(module) — own memory per node
  W->>R: ain_init(device, sampleRate, 128, option) — allocates everything, seals allocator
  loop every render quantum
    W->>R: copy in · params → ain_process(n, flags)
    R-->>W: copy out (viz: post ≤ every 4 quanta, only on change)
  end
```

- **One module, many instances.** Compiling happens once on the main thread (the worklet
  scope has no `fetch`); each node instantiates its own copy, so devices share no state.
- **ABI** (`wasm/src/lib.rs`, `ABI_VERSION = 3`): `ain_init(device, sr, max_block, option)`
  (option = speccomp quality), `ain_in_ptr/ain_out_ptr(ch)`, `ain_params_ptr`,
  `ain_process(n, flags)`, `ain_set_flag(key, v)`, `ain_viz_ptr/cap/len/seq` (viz length can
  change, e.g. speccomp's band count), `ain_viz_axis_ptr` (speccomp's band edges in Hz, posted
  as `e`, so the editor draws true spans), `ain_curves_ptr` + `ain_set_curves(n)` (speccomp's
  dynamic nodes as `f64`, JS values with NaN for `undefined`). Plain numbers and pointers; no
  wasm-bindgen, no imports, no strings.
- **Device-specific config** goes through the shim's `DEVICES[name].config(data, proc)`, which
  runs in `port.onmessage` and writes into wasm memory between blocks, never in `process`.
- **Allocation policy (plan 1.4).** Each device allocates in its constructor; `ain_init` then
  **seals** the allocator. Any allocation afterwards fails and traps instead of growing memory,
  so the shim's `Float32Array` views never detach. The shim catches a trap, outputs silence
  and reports `{type:"error"}`; it never throws on the audio thread. Natively, every device
  test runs `process` under `assert_no_alloc`.
- **Denormals (plan 1.5).** WASM has no FTZ/DAZ. Every `f64` recursive state goes through
  `ain_dsp_core::flush_denormal` (|x| < 1e-30 → 0). State the JS keeps in a `Float32Array`
  (speccomp's envelopes) needs no flush: the `f32` store already rounds tiny values to 0, and
  an extra flush would break bit-exactness. Each device has a silence-tail test proving its
  output reaches exactly zero.
- **Precision (ADR-0003).** Internal math is `f64` end to end; audio is quantized to `f32` only at
  the device output. Spectral devices use `ain-spectral`'s `f64` real FFT: relative error ~1e-15
  (the JS radix-2 rounded to `f32` per stage, ~1e-6), and ~10× faster (10.6 µs vs 102 µs per
  2048-point forward+inverse in WASM). It's `std` (rustfft needs it), so the wasm crate is too;
  the module is ~424 KB raw / **~105 KB brotli**, loaded with the audio engine.
- **Verification.** Native precision specs per device with explicit tolerances
  (`cargo test -p ain-<device> --test precision -- --nocapture` prints the measurements), and
  `dsp:golden`, which renders every device as it ships.
- **cliplim.** Clipper: 4× polyphase oversampling (145-tap Kaiser), first-order ADAA on the soft
  clip, and the *delta method* (only the clipped-off part is up/down-sampled and subtracted), so
  anything under the ceiling passes **bit-exact**. Aliasing on a 6 kHz sine driven hard: −16 →
  −68 dBc. Limiter: true-peak detection (145-tap 4× interpolator + parabolic peak pick), sliding
  minimum + box average so gain ramps linearly into a peak, never overshoots. Holds the ceiling
  within +0.03 dB for content to 20 kHz (+0.5 dB worst case full-band). Latency: 36 samples
  clip-only, +22 + lookahead when limiting, reported to the mini-ADC. Quiet passages skip the
  FIRs on exact bounds (no sample could reach the ceiling). ~118× realtime in the browser (JS 28×).
- **Load failure.** Old browser, compile error, 404 → the devices pass audio through
  (never silence) and `DspUnavailableBanner` at the top of the studio says so; a later load retries.

## Adding a device

1. New crate `crates/ain-<device>`: `f64` throughout, `ain-spectral` for any FFT,
   `flush_denormal` on recursive state.
2. Tests:
   - `tests/realtime.rs`: `process` under `assert_no_alloc` across param changes; silence tail
     reaches exact zero.
   - `tests/precision.rs`: specs against the math with explicit tolerances (speccomp:
     transparency at the f32 floor, static curve ≤ 0.25 dB, band isolation, exact latency,
     level stability). Write known flaws as `#[ignore]`d specs with the measured baseline.
3. `wasm/src/lib.rs`: a `DEVICE_*` id, a `Device` variant, `ain_process` / flags / viz arms.
4. Shim: add the processor name + its parameter descriptors (same order as the Rust `Params`) to
   `DEVICES` in `wasm-device-processor.js`, plus `option` / `config` if the device has
   processorOptions or extra port messages.
5. `dsp-wasm.ts` `WASM_PROCESSORS`; pass `() => wasmProcessorFor("<device>", ctx)` to the
   device's builder in `fx-devices.ts`; golden variants in `scripts/dsp-golden.mjs` that cover
   every code path; a case in `dsp-wasm-live.check.mjs`.
6. `npm run dsp:build`, `dsp:golden:update` (the PR says why the renders changed), `dsp:perf`.
7. Audible design changes (not precision work) are their own PRs with an ear check (ADR-0003 §5).
