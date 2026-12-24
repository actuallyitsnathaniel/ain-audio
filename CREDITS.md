# Credits

Everything third-party this site uses or draws on. New adoptions from
[docs/RESOURCES.md](docs/RESOURCES.md) (or anywhere else) get an entry here **at adoption time**.

The audio engine, DSP, and UI are written from scratch — no vendored or copied code. Where an
implementation follows a published technique, the source is credited below and linked at the
point of use in the code/docs.

## Runtime libraries (MIT)

- [React](https://react.dev) + [React DOM](https://react.dev)
- [React Router](https://reactrouter.com)
- [Tailwind CSS 4](https://tailwindcss.com)
- [Framer Motion](https://motion.dev)
- [@unhead/react](https://unhead.unjs.io)
- [signalsmith-stretch](https://signalsmith-audio.co.uk/code/stretch/) (Signalsmith Audio, MIT) —
  polyphonic pitch-shift / time-stretch (WASM + AudioWorklet). Powers the studio's per-clip
  WARP mode: pitch-preserving tempo-fit + duration-preserving transpose, rendered offline into
  cached buffers in `engine.ts` (`stretchRender`).
- [fflate](https://github.com/101arrowz/fflate) — zip pack/unpack for the AIN
  `.ain` project format (`src/daw/ain-pack.ts`: WAV preview + zip arrangement pack).

## Runtime libraries (other)

- [RustFFT](https://github.com/ejmahler/RustFFT) (MIT OR Apache-2.0) and
  [RealFFT](https://github.com/HEnquist/realfft) (MIT) — the `f64` real-input FFT behind the spectral
  devices (`dsp/crates/ain-spectral`), with RustFFT's WebAssembly SIMD planner. Pulls in
  [num-complex](https://github.com/rust-num/num-complex), num-traits, num-integer,
  [strength_reduce](https://github.com/ejmahler/strength_reduce),
  [transpose](https://github.com/ejmahler/transpose) and primal-check (all MIT OR Apache-2.0).
- [libm](https://github.com/rust-lang/compiler-builtins/tree/master/libm) (Rust, MIT) — pure-Rust
  port of musl's libm, compiled into `ain_dsp.wasm` (`dsp/crates/ain-dsp-core`): `exp` / `tanh` /
  `pow` for the Rust DSP ports, identical on native test builds and wasm.

- [Mediabunny](https://mediabunny.dev/) (MPL-2.0) — tree-shaken WebM mux + WebCodecs Opus encode
  for studio take/bounce persistence in IndexedDB (`src/daw/data/audio-store.ts`). Falls back to
  float WAV when the browser cannot encode Opus.

## Build / dev toolchain

- [Vite](https://vite.dev) (+ `@vitejs/plugin-react`)
- [TypeScript](https://www.typescriptlang.org)
- [ESLint](https://eslint.org) + `typescript-eslint`, `eslint-plugin-react-hooks`, `eslint-plugin-react-refresh`
- [Prettier](https://prettier.io) + `prettier-plugin-tailwindcss`
- [PostCSS](https://postcss.org) + `autoprefixer`
- [vite-plugin-image-optimizer](https://github.com/FatehAK/vite-plugin-image-optimizer) (backed by [sharp](https://sharp.pixelplumbing.com) + [SVGO](https://svgo.dev))
- [Rust](https://www.rust-lang.org) (`wasm32-unknown-unknown`) — the `dsp/` crates → `ain_dsp.wasm`
- [Binaryen](https://github.com/WebAssembly/binaryen) `wasm-opt` (Apache-2.0, npm `binaryen`) —
  optimizes `ain_dsp.wasm` (`scripts/dsp-build.mjs`)
- [assert_no_alloc](https://github.com/Windfisch/rust-assert-no-alloc) (BSD-1-Clause, tests only) —
  fails the native DSP tests if `process` touches the heap
- Deployed on [Vercel](https://vercel.com)

## DSP & technique sources

Implemented from scratch, following these published techniques:

- **[ITU-R BS.1770-4](https://www.itu.int/rec/R-REC-BS.1770)** — loudness and true-peak
  measurement; **[EBU R 128](https://tech.ebu.ch/publications/r128) / [Tech 3341](https://tech.ebu.ch/publications/tech3341)
  / [Tech 3342](https://tech.ebu.ch/publications/tech3342)** — EBU Mode windows, gating, Loudness
  Range and the minimum-requirement test signals the specs synthesize
  (`dsp/crates/ain-export`). The K-weighting at any sample rate uses the analog prototype
  parameters (shelf f0 1681.97 Hz / 3.9998 dB / Q 0.70718; high-pass f0 38.135 Hz / Q 0.50033)
  as published in [libebur128](https://github.com/jiixyj/libebur128) (MIT) — parameters only,
  no code; the specs check them against BS.1770-4's 48 kHz table.

- **[Audio EQ Cookbook](https://www.w3.org/TR/audio-eq-cookbook/)** — Robert Bristow-Johnson.
  Biquad coefficients + magnitude response for the filter graphs
  (`src/daw/components/audio-lab/filter-math.ts`, `FilterGraph.tsx`).
- **[YIN](http://auditory.org/postings/2002/26.html)** — Alain de Cheveigné & Hideki Kawahara.
  Fundamental-frequency estimator used by the centinel worklet
  (`src/daw/worklets/centinel-processor.js`) and the pinned spectral-smear archive
  (`docs/archive/spectral-smear-processor.js`).
- **[Autotalent](http://tombaran.info/autotalent.html)** — Thomas A. Baran.
  Pitch-synchronous Fairbanks overlap-add hard-tune technique (circular buffer,
  phase-in/phase-out, Hann fragment, cubic interp). Centinel reimplements the
  *approach* in original JS — not a paste of the GPL LADSPA sources.
- **[Silvertune](https://github.com/epsilver/silvertune)** / [silvertune-web](https://github.com/verticalrectangle/silvertune-web)
  — behavioral reference for Centinel: `stays_locked` hysteresis, hold-before-commit,
  and chase of **pitch ratio** (not MIDI springs). Under Fairbanks, Centinel limits
  soft chase to *within-note* errors so note boundaries stay robot-snap.
- **Singing F0 / retune literature** (control-law inspiration, not code):
  - [Sundberg / Prame](https://doi.org/10.1121/1.419735) — vibrato extent; perceived
    pitch ≈ mean of F0 undulation → Centinel retargets from vib-center, not raw swing.
  - [Ohishi et al., Interspeech 2012](https://www.isca-archive.org/interspeech_2012/ohishi12_interspeech.pdf)
    — F0 = note + expression (vibrato/portamento) + fine fluctuation.
  - [Yang, PhD QMUL](https://qmro.qmul.ac.uk/xmlui/bitstream/handle/123456789/24857/YANG_Luwei_Final_PhD_210417.pdf?sequence=1)
    — vibrato + portamento as separate expressive devices; logistic portamento model.
  - [Dynamic Pitch Warping, DAFx 2023](https://dafx.de/paper-archive/2023/DAFx23_paper_67.pdf)
    — trigger correction only after stability (detection interval × critical time);
    separate transition time; better vibrato/free-path preservation than ATA stairs.
  - [SiPTH](https://doi.org/10.1109/taslp.2014.2331102) — hysteresis on the pitch-time
    curve for unstable singers.
  - [Onset/transition detection for singing](https://www.mdpi.com/2076-3417/12/15/7391)
    — F0 trajectory slope marks portamento vs stable notes.
- **[zita-at2](https://hal.science/hal-05096064)** — Fons Adriaensen (LAC 2025).
  Period-synchronous PSOLA for formant-preserving retune; Centinel’s formant
  dial (≥50%) places ~2·PE grains on analysis pitch marks (experimental).
- **SwiftF0 / PESTO** (2025) — candidate neural F0 sidecars if YIN still limits
  Centinel; not adopted yet (keep classical detector until ratio+PSOLA settle).
- **TD-PSOLA** — classic monophonic pitch-correction family; Centinel defaults to
  Autotalent Fairbanks, with optional PSOLA when formant is engaged.
- **[Paul Kellet's refined pink-noise method](https://www.firstpr.com.au/dsp/pink-noise/)** —
  the pink-noise filter coefficients in the synth's noise oscillator (`src/daw/engine.ts` → `noiseBuf`).
- **["A Tale of Two Clocks"](https://web.dev/articles/audio-scheduling)** — Chris Wilson.
  The lookahead scheduler pattern behind the sequencer (`src/daw/AUDIO.md` → scheduler).
- **REAPER** — names the transport-declick behavior ("tiny fade at play and stop") our engine mirrors.
- **Xfer Serum** (unison voicing style), **FL Studio** (portamento/legato behavior),
  **Ableton Live** (session/arrangement UX) — behavioral inspiration only, no code.
- **FabFilter Pro-Q 3** — interactive EQ analyzer UX (band handles, solo, dyn, ST/M/S);
  our `eq` device is original Web Audio DSP + UI, not their code.
- **Kilohearts Disperser** (product category) — phase-dispersal via cascaded allpasses;
  our `disperser` device is an original Web Audio allpass cascade, not their DSP.
- **Au5** (transient / detail preservation technique) — clip, then restore
  highpassed(`dry − clipped`) into the limited signal; used by `cliplim`
  (`src/daw/worklets/cliplim-processor.js`, `dsp/crates/ain-cliplim`). Behavioral inspiration; original DSP.
- **Antiderivative anti-aliasing (ADAA)** — J. D. Parker, V. Zavalishin, E. Le Bivic,
  ["Reducing the Aliasing of Nonlinear Waveshaping Using Continuous-Time Convolution"](https://www.dafx.de/paper-archive/2016/dafxpapers/20-DAFx-16_paper_41-PN.pdf)
  (DAFx-16). First-order ADAA on `cliplim`'s soft clip (`dsp/crates/ain-cliplim`); technique
  only, our own closed-form antiderivative and code.
- **ITU-R BS.1770** (true-peak measurement by oversampled interpolation) — the method behind
  `cliplim`'s true-peak detector. Technique only.
- **Peak-locked phase vocoder** — J. Laroche, M. Dolson,
  ["New Phase-Vocoder Techniques for Pitch-Shifting, Harmonizing and Other Exotic Effects"](https://www.ee.columbia.edu/~dpwe/papers/LaroD99-pvoc.pdf)
  (WASPAA 1999; JAES 47(11), 1999): peak regions shifted with one phase rotation each — the core
  of `impartialer` (`dsp/crates/ain-impartialer`). Technique only, our own code; the related
  patent (US6549884, filed 1999) has expired.
- **V8's `Math.hypot`** ([builtins/math.tq](https://github.com/v8/v8/blob/main/src/builtins/math.tq),
  BSD-3-Clause) — its scaling + Kahan-sum algorithm is replicated as `ain_dsp_core::m::js_hypot`
  so the centinel port matches the JS bit for bit.
- **Harmonic sieve** — H. Duifhuis, L. F. Willems, R. J. Sluyter, "Measurement of pitch in
  speech: an implementation of Goldstein's theory of pitch perception", JASA 71(6), 1982 — the
  idea behind `impartialer`'s F0 search (ours scores with 1/n harmonic weights and refits by
  least squares). Technique only.

## Fonts

- [Archivo](https://fonts.google.com/specimen/Archivo) and
  [JetBrains Mono](https://fonts.google.com/specimen/JetBrains+Mono) — SIL Open Font License,
  served via [Google Fonts](https://fonts.google.com).

## Brand marks

Spotify, Apple Music, SoundCloud, Tidal, YouTube, Instagram, and Gmail logos
(`src/assets/images/icons/`) are trademarks of their respective owners, used solely to link to
the artist's presence on those platforms.

## Artwork

Album/EP covers and label/client art under `src/assets/images/projects/` are © their respective
artists, labels, and brands, shown as part of the artist's portfolio/discography.

## Tools & services

- [potrace](https://potrace.sourceforge.net) (Peter Selinger) — traced the pinned-tab favicon SVG.
- [Songstats](https://songstats.com) — music-data API (configured, not yet live on the site).
