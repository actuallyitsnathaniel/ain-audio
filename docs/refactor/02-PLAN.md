# 02 — Refactor plan: WASM DSP, audio-thread safety, explicit state

Status: **APPROVED** — all decisions D1–D5 made 2026-12-10.

Read first: [01-AUDIT.md](01-AUDIT.md) (what's wrong, with line numbers) ·
[03-STATE-MACHINES.md](03-STATE-MACHINES.md) (every machine, as-is + target) ·
[../adr/0001-engine-topology.md](../adr/0001-engine-topology.md) (the big architecture call).

## 0. Goals and non-goals

**Goals**
1. No JS on the audio thread does real DSP. Custom DSP runs as WASM with zero allocation in
   `process()`.
2. Playback timing can't be broken by main-thread work (React, decode, GC).
3. Every stateful subsystem is an explicit, documented, tested state machine. Illegal states are
   unrepresentable in the types.
4. `engine.ts` stops being a god object. Each module has one job and a doc.
5. Gates that actually hold: build + typecheck + lint + DSP parity tests in CI.

**Non-goals (for this refactor)**
- Rewriting native-node DSP (gain, biquad, convolver, compressor) in WASM. AUDIO.md's reasoning
  for keeping those native is sound — see ADR-0001.
- New features. Behavior stays identical unless a finding in the audit says it's a bug.
- UI redesign. (`design-overhaul` UI work continues in parallel; see §6 for merge rules.)

## 1. Decisions we need to make together

| ID | Decision | Options | Status |
| --- | --- | --- | --- |
| **D1** | Engine topology | **T1** hardened hybrid (native graph + WASM devices, main-thread clock) · **T2** audio-thread transport (WASM worklet owns clock + instruments + clip playback; native mixer kept) · **T3** full monolith | ✅ **Decided: T1 now, T2 by measurement** at the Phase 3.7 gate. T3 rejected. ADR-0001 (Accepted). |
| **D2** | DSP language | Rust (`wasm32-unknown-unknown`, no wasm-bindgen in the worklet) · C++ (Emscripten, has a Wasm Audio Worklets API) | ✅ **Decided: Rust.** Clean wasm32 target, `#![no_std]`-friendly core, `assert_no_alloc` in tests; no existing C++ to reuse. |
| **D3** | Cross-origin isolation scope | Site-wide COOP/COEP · `/studio` only | ✅ **Decided: whole site.** Keeps the SPA as one document (no hard navigation into /studio). Cost: every cross-origin embed must be isolation-compatible, and Safari has no `credentialless`. See ADR-0002 and task 2.3. |
| **D4** | Arrangement persistence | Keep localStorage · IndexedDB · OPFS | ✅ **Decided: IndexedDB** (already used by `audio-store.ts`) with a loud failure path; OPFS later if we stream audio from disk. |
| **D5** | Undo model | Keep full snapshots · command/patch-based | ✅ **Decided: patch-based** (inverse changes) in Phase 3. Snapshots × 60 don't scale. |

## 2. Phases

Each phase ends with an exit gate. Nothing merges to `design-overhaul` with a red gate.

### Phase 0 — Foundations (no behavior change) · ~1 week

**Status (2026-12-11): ✅ complete — exit gate met.** 0.1–0.3 #36 (typecheck 0, lint 0 / 0, CI) ·
0.4 #37 (archived to `docs/archive/`, not deleted — it never shipped) · 0.5 + 0.6 #39
(`dsp:golden`, `PERF.md`) · 0.7 #40 (§17–20, plus the `check:docs` Mermaid gate) · 0.8 R6 #31,
R1 #32 + #35 (+ #38 nothing-armed nudge), R2 #33, R4 + R3 #34.

What the gates have already paid for: the first golden run caught speccomp's level calibration
(~54 dB hot, audit A7, fixed in #41) and the same OLA-gain bug in impartialer (A8, open — it
changes the device's sound). Follow-ups before Phase 1: decide A8; delete H1's dead files.

| # | Task | Done when |
| --- | --- | --- |
| 0.1 | Fix the 10 `tsc` errors; add `"typecheck": "tsc --noEmit"` | `npm run typecheck` exits 0 |
| 0.2 | Fix the 8 React-hooks lint errors properly; run `eslint --fix` for the 56 canonical-class errors; resolve or allowlist the 49 unknown-class errors | `npm run lint` exits 0 |
| 0.3 | CI: GitHub Actions on every push/PR: install, typecheck, lint, build, `*.check.mjs` | Workflow green on the branch |
| 0.4 | Delete `spectral-smear-processor.js` (git keeps the history; SPECTRAL.md §11 already pins the ideas) | Removed; nothing references it |
| 0.5 | **Golden renders.** Generalize `scripts/centinel-render.mjs` into `scripts/dsp-golden.mjs`: for each custom device × preset, render a fixed set of input WAVs through `OfflineAudioContext` and commit the outputs (Git LFS or a hash manifest) | `npm run dsp:golden` reproduces committed outputs bit-exactly on the current JS |
| 0.6 | **Perf harness.** Same harness, timing mode: render N seconds offline and report ×realtime per device | Baseline numbers recorded in `docs/refactor/PERF.md` |
| 0.7 | Trace the UI-side state machines (Timeline / PianoRoll / DrumLaneEditor gesture modes, pane focus, FloatingWindow) into 03-STATE-MACHINES.md | Every `mode`/`drag`/`focus`-style field in those files maps to a documented state |
| 0.8 | Hot fixes that don't wait for the refactor, in this order: **R6** (add `dispose()` to `FxDeviceNodes`; disconnect + tell worklets to return `false` on remove and on `setDevices`; diff-patch chains on undo instead of rebuilding them), **R1** (record arming guard), **R2** (defer disconnect until the duck has landed), **R4** (surface save failure in the UI), **R3** (clear error on retry) | Each has a repro note + fix commit. R6 repro: add+remove centinel 10×, watch audio-thread CPU in Chrome's performance panel stay flat |

**Exit gate:** CI green · golden renders committed · perf baseline recorded · R1–R4 and R6 fixed.

### Phase 1 — Rust DSP crate + first port · ~1–2 weeks

**Status (2026-12-12): ✅ complete — exit gate met.** #46 + the default flip. 1.1–1.6 done in one PR: toolchain + reproducible
`ain_dsp.wasm` (9 KB, CI rebuilds and byte-compares) · compile once / instance per node · generic
shim · init-only sealed allocator + `assert_no_alloc` tests · denormal flush + silence-tail test ·
cliplim behind `?dsp=wasm` (default JS). Null test **bit-exact** on every variant × signal except
the deliberate denormal flush (−602 dBFS vs the −120 bar); **2.6× faster** than JS (65× vs 25×
realtime, PERF.md). Docs: [dsp/README.md](../../dsp/README.md), §10a in 03-STATE-MACHINES.
Ear A/B: indistinguishable → **cliplim runs on WASM by default** (`DEFAULT_IMPL`, per device;
`?dsp=js` still A/Bs). The JS processor stays as the reference for `dsp:null`.
Not done (deliberately): the `ain-speccomp` / `ain-impartialer` / `ain-centinel` crates are
created when each is ported (Phase 2), not as empty stubs.

```
dsp/                      # new Cargo workspace (not under src/)
  crates/
    ain-dsp-core/         # no_std: FFT/STFT, envelopes, biquad math, ring buffers, smoothing
    ain-cliplim/          # first port (168 lines JS — smallest, proves the toolchain)
    ain-speccomp/
    ain-impartialer/
    ain-centinel/
  wasm/                   # cdylib that exports a flat C ABI for all devices
```

| # | Task | Done when |
| --- | --- | --- |
| 1.1 | Toolchain: `cargo build --target wasm32-unknown-unknown --release` with `+simd128`; `wasm-opt -O3`; Vite copies `ain_dsp.wasm` to `assets/` with a content hash | `npm run build` produces the hashed `.wasm` |
| 1.2 | **One WASM module, many instances.** Main thread compiles once (`WebAssembly.compileStreaming`) and passes the `WebAssembly.Module` to each `AudioWorkletNode` via `processorOptions`; each processor instantiates its own instance (own linear memory). The worklet scope has no `fetch`, so compiling there isn't an option anyway. | One fetch per page load regardless of device count |
| 1.3 | **Worklet shim contract** (thin JS, ~100 lines, shared by all devices): instantiate → get pointers to preallocated in/out buffers → per quantum: copy 128 frames in, call `process(n)`, copy out. Params come from `AudioParam` arrays → written into a preallocated param block. **No objects, closures, or `postMessage` in `process()`.** | Shim reviewed against `.cursor/rules/audio-thread.mdc` |
| 1.4 | Allocation policy: all memory reserved in `init(sample_rate, max_block)`. A dev-build feature panics on any heap allocation inside `process` (Rust `assert_no_alloc` in native tests) | Native `cargo test` runs every device under the alloc guard |
| 1.5 | Denormals: WASM has no FTZ/DAZ. Add an explicit flush (tiny DC offset or threshold flush) in every recursive path (IIR, envelopes, feedback) | A silence-tail test shows no CPU spike after input stops |
| 1.6 | Port `cliplim` behind the existing `FxDeviceDef` contract (`build → { in, out, apply }`) with a `?dsp=js|wasm` dev toggle | Golden null test passes (see §4) and perf ≥ JS |

**Exit gate:** cliplim WASM in production behind a flag · null test passing · toolchain documented
in `dsp/README.md`.

### Phase 2 — Port the spectral family + SAB channels · ~3–5 weeks

**Status (2026-12-12):** direction changed by [ADR-0003](../adr/0003-precision-over-parity.md):
**precision over parity** — the Rust is the reference, judged against the math; JS processors are
fallbacks. 2.1 ✅ shared core: `ain-spectral` (`f64` real FFT, realfft/rustfft + WASM SIMD, ~10×
faster than the JS-exact radix-2, error ~1e-15) + `f64` Hann/OLA in `ain-dsp-core`. 2.2 speccomp ✅
on it, **default WASM**: 166.5× vs 40.4× realtime in the browser (4.1×; natively 495×),
transparency bit-perfect, static curve exact at band centre. Precision specs found a design flaw
the JS shares (audit A9: up to 3.1 dB under-compression on band boundaries) → **smooth bands ✅**
(boundary error 0.06 dB, ≤ 0.12 dB anywhere, neighbour coupling ≤ 0.002 dB; tilt on the editor's
log axis; editor draws true band spans). cliplim (Phase 1 device)
**rebuilt ✅**: 4× oversampled ADAA clipper (aliasing −16 → −68 dBc, bit-transparent under the
ceiling), true-peak limiter (+0.03 dB for content to 20 kHz), linear gain ramps; 118× vs 28×
realtime. 2.2 impartialer **redesigned ✅** (peak-locked phase vocoder, exact per-partial shift,
harmonic-sieve F0 tracks, mid-spectrum decisions): out-of-key tones land to < 0.01 cent, in-key
transparent, stereo exact; 82× vs 16× realtime. 2.2 centinel **ported ✅** (live path only:
the PSOLA/Fairbanks path never ran), bit-exact to the JS on identical math
(`scripts/centinel-lockstep.mjs`, CI), −190 dB null in Chrome; 10.9× vs 4.7× realtime and no
per-sample allocation. Profiling says the algorithm, not JS, is the cost (8 float32 FFTs per 512
samples for the cepstral LPC, the LPC polynomial rebuilt twice per sample) — that and two
reproduced JS bugs (NaN harmonic re-seed at 450–520 Hz, no-op ±cycle phase alignment) are the
refinement PRs. Accuracy refinement **done ✅** (`g7a-align`: ratio from the period at the splice
read position, 256-sample target delay, both bugs fixed) — median distance to the Auto-Tune
reference 18 → 8¢. Consonant pass-through **done ✅** (`g7b-voicing`: unvoiced gate, confirmed onsets/leaps). Retune fitted to Auto-Tune Pro 11 **done ✅** (`g7d-autotune`: within 0.2¢ median of Pro 11 at Retune 20; Pro 11 knob units); Pro 11's Throat Length, Detune and a calibrated Natural Vibrato **done ✅** (`g7e-throat-detune`). Formant path **redesigned ✅** (`g7c-formant`: f64 real FFT, pitch-tied lifter, wet envelope = dry warped by the splice rate, lattice filters) — formants held to ±0.7% under ±4 st (were ×1.39 at +4), 10.9× → 19.8× realtime; then 2.6 retired the JS processors (done ✅).

| # | Task | Done when |
| --- | --- | --- |
| 2.1 | Shared STFT core in `ain-dsp-core` (window, FFT, overlap-add, phase helpers per SPECTRAL.md §2) | Unit tests vs a reference FFT |
| 2.2 | Port `speccomp` → `impartialer` → `centinel`, in that order (smallest to largest). Centinel last because it has the most tuning; keep the JS version selectable until the ear-pass signs off. | Each passes its golden null test or an agreed tolerance (§4) **and** an ear A/B with `scripts/centinel-ab.mjs` |
| 2.3 | **Site-wide cross-origin isolation** (D3, ADR-0002). `vercel.json` + Vite dev/preview server send `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` on every document. Audit every cross-origin load first: Sanity CDN images/API (`crossorigin="anonymous"` + verify CORS), Google Fonts (if any), analytics. **YouTube iframes can't load under `require-corp`**, and Safari has no `credentialless`, so `YoutubeFacade` opens the video on youtube.com in a new tab instead of inlining it. Ship behind a report-only header first (`Cross-Origin-Embedder-Policy-Report-Only`) for a week to catch breakage. | `crossOriginIsolated === true` site-wide in Chrome, Firefox and Safari; no COEP violation reports; facade works everywhere |
| 2.4 | SAB **telemetry** ring (audio → UI): device viz, GR meters, centinel pitch. Replaces `port.postMessage` from processors. UI reads in its rAF loop. Fallback to `postMessage` when not isolated. | Zero `postMessage` from processors in isolated mode |
| 2.5 | SAB **capture** ring for recording: the capture processor writes into a preallocated SPSC ring; a Worker drains it into chunks/IndexedDB. Fixes A3. | Capture processor has no allocations; long takes don't grow main-thread memory |
| 2.6 | Delete the JS processors once their WASM ports are signed off — **done ✅** (Dec 2026): cliplim/speccomp/impartialer/centinel JS processors, `?dsp=`, `dsp:null`, `dsp:lockstep` and the libm shim removed; a load failure → passthrough + `DspUnavailableBanner` | `src/daw/worklets/` holds only shims |

**Exit gate:** all custom DSP in WASM · golden + ear sign-off for each · telemetry and capture
over SAB on /studio.

### Phase 3 — Break up `engine.ts`; explicit state machines · ~3–4 weeks (can overlap Phase 2)

**Status (2026-12-30): in progress.** First move: the **Context FSM** (3.3) →
`src/daw/engine/context-fsm.ts` + `context.ts` (03-STATE-MACHINES §1), with `check:context-fsm`
(transition table) and `check:context-lifecycle` (real engine) in CI. Second: the **Transport
FSM** (3.3) → `engine/transport-fsm.ts` (03 §4), `check:transport-fsm`; writing it found and
fixed audit B8 (user verbs leaking into a bounce). Third: the **Record FSM** →
`engine/record-fsm.ts` (03 §7), `check:record-fsm` + `check:record-take`. Fourth: the **launch
queue + loop brace** → `engine/launch-fsm.ts` + `engine/brace.ts` (03 §5–§6),
`check:launch-brace` + `check:launch-live`; found and fixed audit L1. Fifth: **3.4 UI snapshots**
begins → `engine/snapshot.ts` (a `useSyncExternalStore` store compared by value on every read, so
it can't go stale; frozen in dev) and `hooks/useTransport()` over `engine.transportView()`; every
render read of transport state moved to it (9 components), enforced by `check:render-reads`
(TypeScript AST: a checked field read in a component / hook / useMemo body fails; handlers,
effects and rAF callbacks pass). Sixth: the **lab player** → `engine.labView()` + `useLab()` (track
display fields copied — catalogue objects never handed out — loading / ready / error, duration, the
A/B position, level match); 11 render reads moved, the five lab components no longer use
`useEngine`; `check:ui-snapshots` covers JLM's project page (A/B dial, load → play, mini transport,
the error banner). Seventh: the **arrangement** → `useArrangement()` (the arrangement tree) +
`useEdit()` over `engine.editView()` (selection, armed track, time selection, insert point,
brace focus, the primary clip, undo / record stamps). The engine edits its tree *in place*, so
#81 first copied it per change, which measured up to 8x slower (01-AUDIT P4), so it now
goes through `versionedStore`: every arrange / clip event hands React a new handle on the
**live** tree — no copy, no compare — typed `DeepReadonly`, read-only by type only. The other
half of that rule is **copy on ingest**: `setClipContent` clones what the UI hands it, and pure helpers (`cloneClip`,
`patternToNotes`, `reconcileGridEdit`, …) take `DeepReadonly` inputs; a component that edits a
piece makes a `mutableCopy()` first. Six studio components moved; `check:ui-snapshots` adds
the track headers (add / rename / arm / remove) and the tempo knob; `check:snapshot` covers
the versioned store; `npm run perf:studio` measures it (PERF.md "Studio UI"). Then a
**profiling spike** on the production build (PERF.md "Production profile"): React is 2–60 ms/s
of main thread in every state — no UI rewrite. The cost was the timeline canvas (sized to every
track and repainted every frame: P5, P6 — fixed, `check:timeline-redraw`), the scheduler (P7 —
fixed: window culling, engine 240 → 42 ms/s, `check:sched-cull`) and always-on meters /
background canvas (P8 — fixed: the stopped studio 723–803 → 188–204 ms/s, `check:idle-render`).
Open: P9 (the playhead repaints the whole timeline while playing — a separate overlay layer).
Eighth: the **mixer** → `useMixer()` (master fader, limiter, master chain, FX clipboard) and
`useTrackFx(id)` (one track's chain), value-compared snapshots kept small on purpose — one view
of every chain measured 0.9 ms per read at 99 devices, read per subscriber per event (~60/s while
a knob turns); split, 0.1 ms. The module's components also lose their `useEffect`s where they
weren't external sync (U4): `FxChainRack` 7 → 1 (the FLIP layout measurement). New
`check:fx-rack-ui` drives the rack through the mouse, including every control of every device
against the frozen dev snapshot. Ninth: the **session** → `useSession()` (devices, prefs, latency, calibration, MIDI, nudges,
the capability report without its live metrics) and `useSaveState()`, on a new `eventStore`:
rebuilt once per event, never between, because the latency estimate reads `ctx.outputLatency`,
which drifts on its own — a read-every-time compare could hand React a new object on
back-to-back reads. The live metrics (UI frame time / load, heap, the "frame pacing" warning)
left the snapshot for a 4 Hz DOM readout; the prefs panel no longer re-renders itself 4x/s,
and its two effects became a ref callback on its root (U4). Tenth, and last: the remaining
`useEngine` users → `useInstrument()` / `useKeys()` / `useHeldNotes()` and `useLibrary()` /
`useProject()` (event stores; parameterized reads — `hasImport(id)`, `hasDrumLaneSample(lane,
kit)`, `audioClipLoops(clip)` — precomputed as maps; static data like the sample presets
imported directly). **`useEngine` is deleted, and `check:render-reads` is strict: any engine
member read during render fails** — 3.4 is done. Then the U4 effect pass over those files: 56 → 43
effects (ArrangementPage 6 → 2, FileMenu 3 → 0, Instrument 2 → 0, DrumLaneEditor 2 → 0, GridMenu
and LibraryPanel 1 → 0), `check:studio-keys`, and the rule written into CLAUDE.md ("Effects are for
real external sync only"). Then the synth-sync pair → 41: the Instrument panel edits the target
track's patch directly (`useTrackPatch`), the write-backs live in pick / save-as / delete. Next: P9
(playhead overlay), then the mobile UI. `engine.ts` stays where it
is for now; modules land in `src/daw/engine/` beside it and the file becomes `engine/index.ts`
once enough has moved out to make that a small diff.

Target module layout (each gets a `README.md` with its state machines and invariants):

```
src/daw/engine/
  index.ts              # thin facade — same public API during migration
  context.ts            # AudioContext lifecycle FSM (+ statechange, interrupted, sink)
  graph.ts              # master bus, strips, fixed tail, analysers
  fx/                   # fx-chain.ts, fx-devices.ts, wasm-device.ts (shim factory)
  voices.ts             # voice factory (startVoiceAt / releaseVoice)
  transport/
    fsm.ts              # Transport FSM (one discriminated union replaces 9 flags)
    clock.ts            # beat⇄time mapping, loop fold, launch quantize
    scheduler.ts        # lookahead scheduler (T1) — swappable for the T2 audio-thread clock
  record/               # Recording FSM, input device FSM, capture ring
  bounce.ts             # Bounce FSM; offline render path
  library/              # import, decode, peaks, IndexedDB store
  project/              # arrangement doc, persistence (D4), .ain I/O, undo (D5)
src/daw/state/          # UI-only state: selection, clipboard, snap, follow — OUT of the engine
```

| # | Task | Done when |
| --- | --- | --- |
| 3.1 | Strangler pattern: `engine/index.ts` keeps today's API; methods move one module at a time; components don't change until their module is done | Each move is its own PR with green CI |
| 3.2 | Transport FSM per 03-STATE-MACHINES §4 — a single `TransportState` union; every verb is `dispatch(event)`; illegal transitions throw in dev | Unit tests cover the full transition table |
| 3.3 | Recording FSM with `arming` (fixes R1 structurally), Bounce FSM, Context FSM, Loader FSM | Transition-table tests |
| 3.4 | React binding: replace `useEngine(events)` with `useSyncExternalStore` over **immutable snapshots** per module (`useTransport()`, `useArrangement()`, …) | No component reads mutable engine fields during render — **done**: `useEngine` deleted, `check:render-reads` strict |
| 3.5 | Persistence (D4) + patch-based undo (D5) | Quota failure shows UI; undo memory flat w.r.t. session size |
| 3.6 | Code-split: the marketing home loads a small lab player; `/studio` loads the full engine | Home JS < 50% of today |
| 3.7 | **Measurement gate for D1.** On a reference session (e.g. 24 tracks, 6 custom devices, heavy UI), record late-scheduled events + underruns while doing UI work | Numbers in PERF.md → decide T2 yes/no |

### Phase 4 — (only if D1 → T2) Audio-thread transport · ~4–6 weeks

The sequencer clock, synth/sampler voices and audio-clip playback move into the WASM engine
worklet. The UI posts **commands** (play, seek, edit-applied) over an SAB SPSC ring; the engine
owns time. Audio clip data streams from a Worker (IndexedDB/OPFS → SAB rings) instead of
`AudioBufferSourceNode`s. The graph is swapped as immutable snapshots (build on a worker, swap
the pointer in the audio thread, free the old one off-thread). Native strips/FX stay downstream
of the engine node.

Must preserve: the **A/B phase-lock invariant** (both sources start on the same sample — trivially
true when one engine renders both), declick behavior, launch-quantize and loop-brace semantics
exactly as documented in AUDIO.md.

### Phase 5 — Offline bounce · ~1 week

**Status (2026-12-23): ✅ done (T1 runner).** `renderMixOffline`: the same graph, devices and
scheduler on an `OfflineAudioContext`, stepped on the render clock; off devices pruned where
measured bit-exact; latency compensated; seeded and message-acked so bounces repeat to ~1e-6
(audit B6 for the residue). Export stage in Rust (`ain-export`): BS.1770-4 / EBU R128 integrated
loudness, LRA, max M/S, 4× true peak — passes the EBU Tech 3341 (1–5, 9–23) and 3342 (1–4)
minimum requirements as precision specs — TPDF dither, 16/24/32-bit float WAV.
`check:offline-bounce` in CI.

Replace realtime bounce (`recordMixBounce`) with faster-than-realtime offline rendering: an
`OfflineAudioContext` (T1) or the WASM engine run directly in a Worker (T2). The Bounce FSM keeps
the same states; only the runner changes.

## 3. Documentation deliverables (definition of done for "documented")

| Doc | Owner module | Contents |
| --- | --- | --- |
| `docs/refactor/03-STATE-MACHINES.md` | all | Every machine: states, events, guards, side effects, invariants, as-is → target |
| `docs/adr/NNNN-*.md` | — | One ADR per D-decision, plus any change to an invariant |
| `src/daw/engine/*/README.md` | each module | Public API, threading (which thread may call what), invariants, failure modes |
| `dsp/README.md` | DSP | Toolchain, memory layout, shim contract, denormal policy, how to add a device |
| `docs/refactor/PERF.md` | — | Baselines and every gate measurement |
| `docs/THREADING.md` | — | What runs on main / worklet / workers; what may cross which boundary (SAB layouts with byte offsets) |
| `src/daw/AUDIO.md` | — | Updated in each phase; the "Architecture principle" section is amended by ADR-0001 |
| `CLAUDE.md` + `.cursor/rules/*.mdc` | — | Kept in sync so agents (Cursor, Claude) follow the same rules |

Rule: a PR that adds or changes a state, a transition, a thread boundary or an invariant updates
the doc **in the same PR**. CI can't check prose, so this is a review checklist item.

## 4. Testing strategy

> **Superseded for refined devices by [ADR-0003](../adr/0003-precision-over-parity.md)** (2026-12-12):
> per-device precision specs against the math + goldens of the shipped implementation. The null
> test below still applies to ports meant to be exact.

- **Golden null tests (DSP).** Render input → JS processor and input → WASM processor through the
  same `OfflineAudioContext`; subtract. Pass if peak |diff| ≤ −120 dBFS (bit-near-identical).
  For devices whose math legitimately changes (f32 vs f64 FFT, SIMD reassociation), a documented
  per-device tolerance plus an ear A/B sign-off. Centinel additionally keeps its existing
  `centinel:score` metrics.
- **Native Rust tests** for the DSP core: FFT accuracy, STFT perfect reconstruction, envelope
  step responses, denormal flush, no-alloc guard.
- **FSM tests:** table-driven — for every (state, event) pair, assert next state or rejection.
- **Engine integration tests** with Playwright + `OfflineAudioContext`: schedule a known
  arrangement, render, assert onsets at exact sample positions (catches timing regressions).
- **Perf gates** from PERF.md run in CI on a fixed runner (warn, not fail, at first).

## 5. Risk register

| Risk | Mitigation |
| --- | --- |
| Centinel retune changes character after port (f32 math, operation order) | Port last; keep JS selectable; golden + `centinel:score` + ear pass; tolerate tiny numeric drift, not audible drift |
| Site-wide COOP/COEP breaks embeds/images/analytics; Safari lacks `credentialless` | Report-only rollout first; `require-corp` + CORS on every asset; YouTube facade links out instead of inlining; checklist in THREADING.md (ADR-0002) |
| Safari: WASM SIMD / SAB / AudioWorklet quirks | Feature-detect; SAB paths fall back to `postMessage`; keep JS fallback until parity on Safari is verified |
| Refactor stalls UI work on `design-overhaul` | Strangler facade keeps the public API stable; small PRs; §6 merge rules |
| WASM memory growth on the audio thread | Fixed-size memory per instance, sized at `init`; `memory.grow` forbidden after init (asserted) |

## 6. Working agreement (Zed + Cursor agent flow)

- Branch per phase task: `refactor/p1-cliplim-wasm`, etc., PR into `design-overhaul`.
- Cursor agents read `.cursor/rules/audio-thread.mdc` (added with this plan) and CLAUDE.md. Any
  agent-generated change to a worklet, the transport, or a state machine needs a human review
  against 03-STATE-MACHINES.md.
- One PR = one concern. Moves (Phase 3) never change behavior in the same PR.
