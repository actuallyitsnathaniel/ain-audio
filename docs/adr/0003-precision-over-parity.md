# ADR-0003 — Precision over parity: the Rust DSP is the reference

- Status: **Accepted** 2026-12-12 (owner: "it doesn't need to sound identical, it should be more
  *precise*"; the studio hasn't shipped and nothing has been made with it yet)
- Supersedes: the "bit-exact port, JS stays the reference" rule of plan Phase 1–2 (§4 null test)
- Related: ADR-0001 (engine topology), `dsp/README.md`

## Context

Phase 1–2 ported cliplim and speccomp to Rust **bit-exactly**: same `f32` rounding at every store,
the same FFT op for op. That proved the toolchain and the shim, but it also froze the JS's
limitations into the Rust:

- The JS FFT rounds to `f32` after every butterfly stage (relative error ~1e-6, about −120 dB).
  An f64 real-input FFT (`realfft`/`rustfft`, WASM SIMD) has error ~1e-15 and runs **~10× faster**
  (10.6 µs vs 102 µs per 2048-point forward+inverse, measured in WASM).
- Bit-exactness forbids every refinement that changes the output: better FFTs, `f64` state,
  oversampling, smoother gain interpolation.

The studio has never shipped, and no sessions or presets depend on how the devices sound today.
The only reason for parity was risk control during the port, and the null test has done that job.

## Decision

1. **The Rust implementation is the reference.** Each device is judged against the *math*, not
   against the old JS: an `f64` model and measurable specs (transparency, static curves, band
   isolation, latency, aliasing, noise floor).
2. **Internal precision is `f64`** end to end; audio is quantized to `f32` only at the device
   boundary (the Web Audio graph is `f32`).
3. **Spectral devices use an `f64` real-input FFT** (`realfft` over `rustfft`, `wasm_simd`),
   planned once at init, run with preallocated scratch (no allocation in `process`).
4. **Verification per device**, replacing the JS null test:
   - native precision tests against analytic expectations, with explicit tolerances (for
     example, transparency ≤ −130 dBFS, static-curve error ≤ 0.1 dB);
   - `dsp:golden` pins **what ships**, so every deliberate change is visible in review;
   - `dsp:null` (JS vs WASM) served the ports while they were meant to be exact; retired with the
     JS processors.
5. **Audible design changes are separate PRs**, each with an ear check, so "more precise" never
   hides "sounds different for no reason". Precision-engine work (FFT, `f64`) lands first.
6. **JS processors are retired** once every custom device has a Rust implementation: until then
   they remain the fallback when WASM can't load. After that, the fallback is a bypassed device
   with a visible notice (WASM SIMD: Chrome 91+, Firefox 89+, Safari 16.4+). **Done Dec 2026**
   (plan 2.6): passthrough + `DspUnavailableBanner`.

## Consequences

- The spectral devices get faster *and* more accurate in one move; the JS FFT's −120 dB error
  floor disappears.
- `std` is now used in the wasm crate (rustfft needs it). The init-only sealed allocator still
  applies; panics still abort (trap), which the shim turns into silence + an error report.
- `ain_dsp.wasm` grows (the FFT codelets). Measured at adoption; it's loaded with the studio, not
  on first paint.
- Golden fingerprints change whenever a device's default implementation improves; the PR that
  changes them says why (as the speccomp OLA-gain fix in #41 did).
- `ain_dsp_core::stft`'s JS-exact FFT (`fft`, `fft_tw`) is removed; it existed only for parity.
