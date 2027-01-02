# 01 — Audit of `design-overhaul` @ `9ab1c82`

Snapshot audit taken 2026-12-10 against commit `9ab1c82` ("ui scale re-work. now less condensed").
Every finding cites a file and line so it can be re-checked. Severity: **S1** = breaks audio or
loses user data · **S2** = scaling ceiling / latent bug · **S3** = hygiene.

## 0. Status (updated 2026-12-23)

The findings below are the snapshot as audited; this table is where their status lives.

| ID | Status |
| --- | --- |
| Baseline gates | ✅ typecheck 0, lint 0 / 0, CI on every push/PR (#36); `check:docs` (#40); `dsp:golden` (#39) |
| R6 | ✅ #31: device `dispose()`, chains diff instead of rebuild; `check:fx-dispose` |
| R1 | ✅ #32 + #35: record arming cancellable, ●/■ always cancel; `check:record-arming` (#38 added the nothing-armed nudge, case E). Phase 3: structural — the arm's `gen` lives in the record FSM's state, so a late answer from a cancelled arm is `stale` by construction (03 §7, `check:record-fsm`) |
| R2 | ✅ #33: raised-cosine duck, disconnect after the audio clock passes it; `check:fx-rewire-click` |
| R4 · R3 | ✅ #34: IndexedDB save FSM + `AutosaveBanner`; `loadTrack` clears `error`; `check:arrangement-persist` |
| A5 | ✅ #37: moved to `docs/archive/` (never shipped — see the correction on A5) |
| A7 | ✅ #41: speccomp calibrated (band level + OLA gain); golden updated deliberately |
| A8 | ✅ #43: impartialer OLA gain `hop/Σw²` |
| H1 | ✅ #44: dead components, orphaned video, unused `react-router@8` removed |
| P3 | ✅ #45: production builds ship the worklets again; `check:build-assets` |
| A4 | ✅ all four custom devices on Rust/WASM by default: speccomp refined (`f64` FFT, ADR-0003), cliplim rebuilt (oversampled, true peak), impartialer redesigned (peak-locked PV), centinel ported bit-exact (refinements next) |
| A9 | ✅ smooth bands: boundary error 3.1 → 0.06 dB, ≤ 0.12 dB anywhere (Rust speccomp) |
| A1–A3, A6 | ⏳ Phase 2 (spectral ports + SAB channels) |
| T1–T3, R5, U1, U2 | ⏳ Phases 3–4 |
| B1–B3 | ✅ offline bounce: `OfflineAudioContext` render on the render clock, lossless, sample-exact length, latency-compensated, loop state never touched; Rust export stage (`ain-export`: BS.1770-4 / R128 metering, TPDF dither, 16/24/32f WAV); `check:offline-bounce` |
| B5 | ✅ fixed tail is `master fader → safety limiter → out`, no makeup; the safety limiter is cliplim's Rust true-peak limiter (native compressor only until WASM registers); `check:offline-bounce` #9: −1.50 dBTP at a −1.5 ceiling with the fader +6 dB |
| B7 | ✅ cliplim runs its true-peak limiter again after the detail restore: true peak ≤ 0.016 dB over the ceiling at preserve 0 / 0.55 / 1 (was +5.0 / +7.7 dB), preserve still adds +2.1 / +3.0 dB above 2.8 kHz; latency +22 + lookahead; spec `detail_restore_never_breaks_the_ceiling` |
| B4 | ✅ filter / comp / disperser: exact dry/wet bypass (`bypassPair` / `rampExact`: linear ramps to exactly 0 and 1, set outright on first apply, skipped when unchanged); every device now pruned offline; `check:offline-bounce` #10 — each off device built vs pruned within 1.8e-7 (the B6 residue) |
| B8 | ✅ the transport FSM (`engine/transport-fsm.ts`, 03 §4) rejects every user verb while a bounce owns the transport — lab play, library preview, piano-roll audition, arrangement play / seek; `check:offline-bounce` #11: verbs pressed mid-render, file vs clean bounce 2.4e-7 (was 0.61), nothing left "playing" |
| L1 | ✅ the launch queue (`engine/launch-fsm.ts`, 03 §5) fires on the scheduler clock, with the distance to its boundary measured across the loop wrap, and is re-aimed on every re-anchor; `check:launch-live`: a wrap boundary fires after 0.270 s, want 0.250 s (was 0.012 s); brace switched off while queued fires at the next song boundary (was at once) |
| B6, X1 | ⏳ found during the offline bounce (§3.6) |
| P1 | ⏳ ADR-0002 (cross-origin isolation), lands with the first SAB consumer |
| P2 | ⏳ label/measure with Phase 2's capture rework |

## 1. Baseline health

| Gate | Result | Notes |
| --- | --- | --- |
| `vite build` | ✅ passes | esbuild does not typecheck (see CLAUDE.md) |
| `tsc --noEmit` | ❌ 10 errors | `sanity/AudioContentContext.tsx` ×5, `routes/worship.tsx` ×2, `components/seo` ×1, `daw/engine.ts:5893` (`opts` possibly undefined), `daw/components/arrangement/LibraryPanel.tsx:379` (timer type) |
| `eslint .` | ❌ 112 errors, 3 warnings | 105 are Tailwind class rules (`enforce-canonical-classes` 56, `no-unknown-classes` 49; 48 in `ShortcutsHelp.tsx` alone). 8 are React-hooks rules (`refs` ×4, `immutability` ×2, `exhaustive-deps` ×2) — those are real. CLAUDE.md says lint "must stay clean"; it isn't. |
| Tests | ⚠️ none in CI | Only self-checks: `db-fader.check.mjs`, `launch-quant.check.mjs` (replaced in Phase 3 by `scripts/launch-brace.check.mjs`, in CI), plus the Playwright `centinel:*` scripts |
| CI | ❌ none | No workflow runs build/lint/typecheck |

Bundle (minified, from `build/assets`): `DawShell` 567 KB, `index` 509 KB, `studio` 281 KB.
The engine lives in the `DawShell` chunk, which loads on the **marketing home page**, so every
visitor downloads the whole 8.7k-line studio engine. `public/ain-site.gif` ships at ~28 MB.

## 2. Size and shape

| File | Lines | Concern |
| --- | --- | --- |
| `src/daw/engine.ts` | 8,716 | One `AudioEngine` class, 320+ methods |
| `src/daw/worklets/centinel-processor.js` | 2,972 | Pitch-correction DSP in JS on the audio thread |
| `src/daw/components/FxChainRack.tsx` | 2,564 | Generic chain UI + every device panel |
| `src/daw/fx-devices.ts` | 1,923 | Device registry |
| `src/daw/components/arrangement/Timeline.tsx` | 1,393 | Canvas timeline + all pointer gestures |
| `src/daw/worklets/impartialer-processor.js` | 1,283 | STFT DSP in JS |

`AudioEngine` owns all of the following at once: the audio graph, the A/B lab player, the
synth/sampler voice factory, the sequencer clock, the arrangement document, **selection**, the
**clipboard**, **undo/redo**, the sample library + IndexedDB storage, `.ain` file I/O, MIDI
access, audio input devices, recording, realtime bounce, and **UI preferences**
(`followPlayhead`, `snapBeats`, `rollSnapBeats`). That's the root cause behind most items below.

## 3. Findings

### 3.1 Audio thread (the "JS AudioWorklet problem")

| ID | Sev | Finding | Evidence |
| --- | --- | --- | --- |
| A1 | S1 | `impartialer` builds a 10-field `frameOpts` object literal **per sample, per channel** inside `process()`, plus a `Math.pow` per sample. At 44.1 kHz stereo that's ~88k short-lived objects/s per instance → GC pressure on the audio thread → dropouts that get worse with every instance. | `worklets/impartialer-processor.js:1259,1261` |
| A2 | S2 | `centinel` allocates a closure (IIFE) every quantum for `wetXfadeMs`, and recomputes several `Math.exp` coefficients per quantum. Smaller than A1 but the same class of bug. 23 `Math.pow/exp/log` call sites. | `worklets/centinel-processor.js:2516` |
| A3 | S2 | Input capture allocates **two new `Float32Array`s per `bufferSize`** and creates two `subarray` views **every quantum**, then posts them via `port.postMessage` (transfer). Allocation + message per buffer during the take. | `worklets/input-capture-processor.js:59,66` |
| A4 | S2 | Custom DSP is plain JS: no SIMD, JIT-tier-dependent speed, GC-exposed. The largest DSP modules (centinel 2,972 lines, impartialer 1,283, speccomp 484, cliplim 168) are the ones that matter most for CPU. | `src/daw/worklets/` |
| A5 | S3 | `spectral-smear-processor.js` (630 lines) is referenced nowhere. Dead code that still ships in the repo. *(Corrected 2026-12-11: it sat in the repo but never shipped — nothing imports it, so Vite never emitted it into the build. Moved to `docs/archive/` in #37.)* | `grep` finds no importer |
| A7 | S1 | **speccomp band levels ~54 dB hot** (found by #39's golden renders, 2026-12-11). `processFrame` took each band's level as the mean of raw FFT magnitudes — no window/FFT-size normalization, so ~54 dB hot at fftSize 2048 and ~60 dB at 4096 (low and high quality disagreed by 6 dB). The default −24 dB threshold acted like ≈ −78 dBFS and most material hit the 48 dB range cap: a −13.5 dB sine came out at −62 dB. Separately, the OLA gain `2·hop/N` reconstructs Hann×Hann at 0.75, so even `ratio: 1` lost 2.5 dB. | `speccomp-processor.js` `processFrame` / `measureEnvOnly` band loop; constructor `olaGain`. Fixed in #41: Parseval level `2/(N·Σw²)` summed over the band's bins, `olaGain = hop/Σw²` (SPECTRAL.md §5.4) |
| A8 | S2 | **impartialer loses up to 2.5 dB on its wet path** — same `olaGain = (2*hop)/fftSize` that speccomp copied. Measured: transparent at strength 0 (spectral path bypassed); at defaults (strength 0.7) a sine needing no correction drops 1.6 dB (= 0.3 + 0.7 × 0.75). Output gets quieter the harder it corrects. | `impartialer-processor.js` ~line 994. Fixed in #43: `olaGain = hop/Σw²`; level-neutral at every strength |
| A9 | S2 | **speccomp under-compresses tones on band boundaries** (found 2026-12-12 by the new precision specs; the JS has it too). Bands hard-partition the spectrum, so a tone on an edge splits its energy between two bands, each reads ~3 dB low, and the static curve is missed by up to **3.1 dB** (1 kHz at −12 dBFS, 4:1: −6.75 dB instead of −9.00). Invisible to parity testing by construction. | `ain-speccomp` `track_band` / gain per band. Fixed (smooth bands): overlapping detection + per-bin dB gain interpolation + 10-bin minimum band width; specs `static_curve_holds_on_band_boundaries` (0.056 dB), `…_everywhere_between_band_centres` (0.124 dB), `a_loud_tone_does_not_compress_the_next_band_centre` (0.000 dB). Also found by the same work: the editor drew RTA bars evenly spaced on a log axis, and tilt was by band index while the editor draws it by frequency — both fixed |
| A6 | S2 | Each spectral worklet module is loaded with its own `addModule` and carries its own copy of the STFT/FFT core — SPECTRAL.md already calls for a shared core; the code doesn't have one yet. | `engine.ts` `ensureSpectralWorklets` |

Where the code is already doing the right thing: buffers in the four DSP processors are
**preallocated in constructors** (e.g. `centinel-processor.js:736-749`), `rAF` is never used for
audio timing, and meters/waveforms are imperative rather than React state.

### 3.2 Timing and transport

| ID | Sev | Finding | Evidence |
| --- | --- | --- | --- |
| T1 | S1 | The sequencer clock is a **main-thread `setInterval(25 ms)` with a 120 ms lookahead**. Any main-thread stall > ~120 ms (Timeline re-render, `decodeAudioData` of a big import, GC, a long React commit) → notes/clips are scheduled late or skipped. As the arrangement grows this gets strictly worse. Background-tab timer throttling is a second exposure (Chrome exempts tabs that are playing audio; don't rely on that across browsers). | `engine.ts:535-536`, `playSequence` |
| T2 | S2 | Transport state is **~9 independent fields**: `playing`, `sequencePlaying`, `arrangeMode`, `transportMode`, `recording`, `bouncing`, `_pendingLaunch`, `_libPreview`, and derived `inCountIn()`. Legal combinations are enforced by scattered guards (`if (this.bouncing) return;` ×N). Nothing makes illegal combos unrepresentable. | `engine.ts:526-560`, `6574-6660` |
| T3 | S2 | No `AudioContext` `statechange` handling: no reaction to `"interrupted"` (iOS/Safari: call, Siri, other app), device loss, or a suspended context after tab restore. `resume()` is fire-and-forget. | `engine.ts:735`; no `statechange` listener |

### 3.3 Races and lifecycle bugs

| ID | Sev | Finding | Evidence |
| --- | --- | --- | --- |
| R1 | S2 | **Record can't be cancelled while waiting for input.** `beginRecord()` awaits `enableInput()` (the permission prompt) and `ensureAudioCaptureGraph()` with no cancellation: pressing STOP — or starting a bounce — during the prompt does nothing, and the take **and the transport start anyway** once input resolves. No UI feedback while waiting. *(Corrected 2026-12-10: the original entry claimed a double-press starts two takes. It doesn't — `openInput`'s generation counter supersedes the first open, so only one take starts — but each press re-requests the input. Verified by `scripts/record-arming.check.mjs`. Fixed in #32; #32 itself left the button dead when the request never resolves (RECORD rejected + button disabled while arming, ■ not cancelling) — corrected in `fix/r1-record-cancel`.)* | `engine.ts` `beginRecord` / `stopSequence` |
| R2 | S2 | **FX rewire still clicks.** `FxChain.wire()` schedules the duck with `setTargetAtTime(0, t, 0.008)` and then **disconnects synchronously in the same call** — the ramp hasn't run yet, so the graph is cut at full gain. The un-duck is scheduled correctly; the duck is not effective. Also, `setTargetAtTime` never reaches 0 (~37% at one time constant). Measured: 121× the clean signal's 2nd difference at an add. *Fixed in #33 (raised-cosine duck → rewire after the audio clock passes it → fade in; ≤3× measured).* | `fx-chain.ts:41-57` |
| R6 | S1 | **Replaced/removed FX devices are never disposed — audio-thread CPU leak.** `FxDeviceNodes` has no `dispose` hook and `FxChain` never disconnects devices it drops. (a) `removeDevice()` splices the device out *before* `wire()`, so `wire()` never disconnects its `out`. (b) `setDevices()` replaces `this.live` wholesale, so the **entire previous chain** stays wired, its last device still connected to the ducker. `setDevices` runs on project load and in `_restoreArrangement` (**undo/redo**) whenever a track's serialized device states differ, which includes any param change. The custom processors' `process()` always `return true`, so orphaned `centinel`/`impartialer`/`speccomp`/`cliplim` instances keep running full DSP on silence, and native tails (reverb/delay) keep ringing into the chain. CPU load ratchets up with every remove, undo and project load. | `fx-chain.ts:60-64` (`setDevices`), `fx-chain.ts:97-102` (`removeDevice`), `fx-devices.ts:312` (`FxDeviceNodes`), `engine.ts:7055-7057` (undo path), `engine.ts:793,3809,5678` |
| R3 | S3 | **Stale error on retry.** After a failed `loadTrack`, retrying the same track: `setTrackMeta` early-returns on same id (so `error` is never cleared), then `loading = true` → state is `loading && error` simultaneously. | `engine.ts:1023`, `1039-1083` *Fixed in #34 (`loadTrack` clears `error`).* |
| R4 | S1 | **Silent data loss.** `saveArrangement` swallows `localStorage` quota errors ("session-only is acceptable"). The whole arrangement is JSON in one key, and grows with every clip/note. When it crosses the quota the user keeps working and loses everything on reload with no warning. | `data/arrangement.ts:193-199` *Fixed in #34: IndexedDB autosave FSM + failure banner; verified by `scripts/arrangement-persist.check.mjs` (baseline loses every edit after the quota is hit).* |
| B1 | S2 | **"WAV" mix export is transcoded from lossy audio.** `recordMixBounce` captures the master bus with `MediaRecorder` (Opus/WebM or AAC/MP4); `bounceMix(format: "wav")` decodes that lossy blob and writes PCM16. The WAV is never better than the Opus it came from. | `engine.ts:5474-5566`, `bounceMix` |
| B2 | S2 | Bounce length is a main-thread `setTimeout(durationMs)`, not the audio clock. Main-thread stalls stretch or clip the tail; the 250 ms "flush" sleep is a guess. | `engine.ts:5536-5546` |
| B3 | S3 | Bounce sets `this.loopOn = false` and its `finally` restores count-in and metronome but **not** `loopOn`. Self-heals because `playArrangement` re-reads it from the arrangement, but any reader in between sees the wrong value. | `engine.ts:5530`, `5555-5565` |
| R5 | S2 | Undo snapshots are `structuredClone(arrangement)` per step × 60 steps. Memory and clone time scale O(arrangement × 60); a big session makes every edit slower. | `engine.ts:6964-6982` |

### 3.4 UI ↔ engine coupling

| ID | Sev | Finding | Evidence |
| --- | --- | --- | --- |
| U1 | S2 | `useEngine(events)` re-renders on coarse events (`"arrange"`, `"transport"`, `"state"`) fired from 158 `emit` sites, and reads **mutable** engine fields during render. 23 call sites. There's no snapshot, so React can tear and can't bail out of unchanged renders. | `hooks/useEngine.ts`, `engine.ts` `emit`. Fixed (3.4, #78 onward): every module reads through a snapshot hook; `useEngine` deleted; `check:render-reads` is strict (any engine read in render fails) |
| U2 | S3 | UI prefs (`followPlayhead`, `snapBeats`, `rollSnapBeats`) and selection live on the audio engine. | `engine.ts:559-560`, `6684` |
| U3 | ~~S3~~ ✅ | ~~Centinel's knob labels and param names disagree~~ — resolved in `g7i` (#67): params renamed to match the rack (`throat` → `formant`, now in semitones; `formant` → `preserve`), `pv: 3` migrates saved projects to the same sound. | `fx-devices.ts` `FxParams["centinel"]`, `wasm-device-processor.js`, `ain-centinel` `Params` |
| U4 | S3 | **65 `useEffect` / `useLayoutEffect` across `src/daw`.** React's effects are an escape hatch for synchronizing with an *external* system; used to flag every render, derive state, or run logic that belongs in an event handler, they add render → effect → render round trips and hide data flow — a ceiling on how far the studio's UI can be made fast and predictable. Better tools, in order: compute during render; reset with a `key`; do the work in the event handler; read engine state with `useSyncExternalStore` (the 3.4 snapshot hooks); tie a subscription to its element with a React 19 ref callback that returns its cleanup. Done so far: the timeline's per-render "flag dirty" effect (`useRafLoop` passes `rendered`) and its pokes → a ref callback (P8 PR); `FxChainRack` 7 → 1 in the mixer PR — scroll / resize subscriptions and drag-unmount cleanup → a ref callback, the after-every-render edge re-measure → a ResizeObserver on the content row, effect-synced "latest" refs → captured by the drag session at pick-up, the Esc listener → registered with the drag's own listeners; the FLIP `useLayoutEffect` stays (real post-layout measurement). Session PR: `AudioPrefsPanel` 2 → 0 — the on-open device refresh and the Esc / outside-click listeners hang off its root via a ref callback (the parent passes its stable setter, `onOpenChange`, instead of an inline `onClose`), and the 4 Hz self-re-render that refreshed the live metrics (`bump` state in a rAF loop) is gone — a DOM readout replaced it. Effects pass (56 → 43): Instrument 2 → 0 (its typing-keyboard path was dead — mounted only with `enableTypingKeys={false}` — deleted), GridMenu 1 → 0 and FileMenu 3 → 0 (Esc / outside-click → ref callbacks on the open popover / a `display: contents` wrapper; `busy` set with its ref, not synced; the ⌘S / ⌘O listener subscribes once instead of every render, over `useCallback`s lint proves stable), LibraryPanel 1 → 0, DrumLaneEditor 2 → 0 (the lane fallback derived in ClipEditor during render instead of pushed up after it; a "latest" ref that was never needed), ArrangementPage 6 → 2 (the studio lifecycle, computer MIDI keyboard and shortcuts → one ref callback on `<main>`; the pane reset → the editor pane's ref cleanup). `check:studio-keys` covers the moved paths and passes on the old code too. **Open — a design decision**: ArrangementPage's two synth-sync effects (load the instrument target's preset into the global synth patch; write the patch back to the target when it changes) are a two-way sync in effects. The write-back belongs in the three user actions that change the patch (pick, save-as, delete); the load is better removed by having the Instrument panel show / edit the target track's patch directly (the global patch only feeds that panel inside the studio) — but the target uses UI state (the editor's open clip), and it's next to the "ghost synth" history, so it waits for a decision. | Left (43). Studio: `PianoRoll` 5, `ContextMenu` 4, `SampleWave` 3, `Timeline` 3, `SaveAinPanel` 2, `BounceMixPanel` 2, `BandCurveEditor` 2, `ArrangementPage` 2 (the synth pair), `HoverInfo` 2, and one each in `AudioClipEditor`, `ShortcutsHelp`, `BounceCancelConfirm`, `FloatingWindow`, `MidiGate`, `FxChainRack` (FLIP — keep). Site: `DawShell` 3, `ProjectsSection` 2, `TrackSection`, `Discography`, `TransportBar`. Infrastructure that is real external sync by design: `useRafLoop` 2, `useMediaQuery`, `useAinFileLaunch`. Open — classify each (external sync / subscription / derived state / event logic) and replace all but real external sync, module by module with 3.4 |

### 3.5 Platform / deploy

| ID | Sev | Finding | Evidence |
| --- | --- | --- | --- |
| P1 | — | No COOP/COEP headers → no `SharedArrayBuffer`. Required for every SAB-based item in the plan. Turning it on site-wide affects YouTube embeds (`YoutubeFacade`), Sanity CDN images and any third-party script. | `vercel.json` |
| H1 | S3 | Dead code / dependency: `src/components/{navbar,footer,video-background}` have no importers; `react-router@8` is a top-level dependency nothing imports (routing uses `react-router-dom@7`, which pins its own `react-router@7`). | `grep` finds no importer; `npm ls react-router`. Fixed in #44 (deleted, plus the orphaned `riley-bg` video) |
| P2 | S3 | `ScriptProcessorNode` capture fallback is still live (main thread). Fine as a fallback; it should be measured and labelled, not silently taken. | `engine.ts:3324` |
| P3 | S1 | **Production builds shipped no AudioWorklet files** (found 2026-12-11 while wiring the WASM asset). Since `d2d7d26` (Aug 2026) every `addModule` URL was built inside `workletModuleUrl(rel)` as `new URL(rel, import.meta.url)`; Vite only emits assets for the literal `new URL("./x.js", import.meta.url)` pattern, so `build/assets/` had none of the five processors. In production impartialer, speccomp, centinel and cliplim passed audio through unprocessed (the device builder's passthrough fallback), and recording fell back to the main-thread ScriptProcessor. Nothing failed loudly: dev was fine, the build passed. | `engine.ts` `workletModuleUrl` and its five call sites. Fixed in #45: literal `new URL` at each call site, worklets never inlined, `check:build-assets` in CI |
| P4 | S2 | **The arrangement snapshot (#81) made the studio up to 8x slower.** Its store deep-compared the live tree with the last copy on every `getSnapshot()` and `structuredClone`d it on any change. React reads the snapshot once per subscribed component per render, and a MIDI take fires ~9 arrangement events/s. On a 51k-note session: rename → repaint 51 → 400 ms (1.3 s at 4x CPU throttle), main thread 35% → 87% busy during a take; 10k notes: 44 → 112 ms. Copying once per event instead (no compares) still cost 4x. Found by measuring before building on it (`npm run perf:studio`, PERF.md "Studio UI"). Even at baseline a big session at phone-class CPU is ~87% busy during a take: the whole studio re-renders on every arrangement event, because nothing in an in-place-edited tree can be skipped (see the profiling spike, 02-PLAN 3.4). | `engine/snapshot.ts` copy mode, `hooks/useArrangement.ts`. Fixed: `versionedStore` — a new handle per event on the live tree, no copy, no compare; back to baseline |
| P5 | S2 | **The timeline canvas grew with the track list.** The studio's `main` had only a min-height, so 32 track headers stretched the page (2977 px in a 950 px window) and the timeline canvas with it: 924x2598 px repainted whole each frame — on a 2x phone, ~9.6 M px. Its own internal vertical scroll (the header column follows via `onScrollY`) never engaged, and the master bus sat 2600 px down the page. | `ArrangementPage` `main`. Fixed (desktop): `h-dvh` (560 px floor), the clip editor capped at half the workspace and scrolling inside, the timeline floored at 260 px. Mobile keeps page scroll until the tabbed mobile UI (the pre-tabs layout leaves the timeline a sliver). `check:timeline-redraw` A, F |
| P6 | S2 | **The timeline repainted every frame, stopped or not** (`useRafLoop` with no dirty check). | `Timeline.tsx` render loop. Fixed: every frame only while something moves on its own (playing, recording / arming, a drag, a queued launch); otherwise on a poke (any engine event, canvas input, a key, a resize, a re-render) plus a 2 fps idle redraw. `check:timeline-redraw` B–E |
| P7 | S2 | **The scheduler does the whole arrangement's work 40 times a second.** `schedTick` walks every clip of every track each tick, and `buildRuns` re-filters and re-sorts each MIDI clip's notes before anything checks whether they're due — cost grows with total notes, not with what's near the playhead (~260 ms/s of main thread on a 51k-note session while playing, production build). | `engine.ts` `schedTick`, `buildRuns`, per-tick `trackStrip` / `trackVoice`. Fixed (#84): window culling (`clipMayEmit` — a clip that can't reach the lookahead window, folded through the brace, is skipped before any per-note work; conservative margins) and the track voice / strip resolved once per tick instead of once per clip. No per-clip run cache: the engine edits notes in place, so it could go stale. Identical output proven against the pre-change build (1869 voices, offline + live) and kept by `check:sched-cull` (culled vs unculled bounces). Engine 240 → 42 ms/s |
| P8 | S2 | **The stopped studio still renders every frame.** With nothing playing or changing, the main thread stays ~70% busy (2-core box, production build, 51k-note session; ~95% before P5/P6): per-frame Commit / Layout / Paint driven by always-on rAF loops — the per-track meters (`TrackFader`, writing layout-affecting styles each frame even in silence), the transport bar's CPU meter and the full-screen `BgCanvas`. On battery this is the idle drain. | `TrackFader.tsx`, `LevelMeter.tsx`, `StudioStatusStrip.tsx`, `PlaybackPane.tsx`, `TimeReadout.tsx`, `TransportBar.tsx`, `BgCanvas.tsx`. Fixed: `dom-write.ts` (`writeText` / `writeStyle` write only changed values; `pct()` rounds to 0.01%), the CPU readout at 4 Hz, the ambient background at 15 fps with `--accent` read twice a second. Stopped studio: 2480 → 0 DOM mutations in 2 s, main thread 723–803 → 188–204 ms/s (production build). `check:idle-render` |
| P9 | S3 | **While playing, the timeline repaints everything every frame to move the playhead.** Clips, notes, grid and waveforms are redrawn at 60 fps though only the playhead line (and a growing take) moves — ~70–100 ms/s on a 51k-note session, production build. | `Timeline.tsx` render. Open — draw the playhead (and live-take overlay) on a second, transparent canvas layer and repaint the content layer only on change |

### 3.6 Found during the offline bounce (2026-12-23)

| ID | Sev | Finding | Where |
| --- | --- | --- | --- |
| B4 | S2 | **Filter, comp and disperser color the signal when off.** "Off" neutralizes in place instead of bypassing: the filter becomes a 20 kHz lowpass at Q 0.5 (≤ 0.002 difference on a pad), the disperser keeps its allpass chain (phase shift, up to 0.1 difference; ~333 samples of group delay on drums). The comp *had* a dry/wet pair, but its gains glided (`setTargetAtTime`) from wet 1 / dry 0, so a fresh context — every bounce — opened compressed and only approached dry; re-applies at t = 0 also restarted the glide from the stale `param.value`. Heard live today; the offline bounce matches it on purpose (these three are never pruned). Every other device is bit-exact when off — measured device by device. Fix: a true bypass (wet 0 / dry 1 crossfade, or route around), with the click-free toggle kept. | `fx-devices.ts` `filterParamsToBiquad` (`on: false`), `buildComp`, `buildDisperser`; `fx-chain.ts` `PRUNABLE_OFF` |
| B5 | S2 | **True peak goes over the master ceiling.** A bounce with cliplim on the master (ceiling −0.5 dBTP) measured +0.03 dBTP: something after the device chain (the fixed safety limiter + makeup / master gain) lets peaks back over. A mastering ceiling that isn't the last stage isn't a ceiling. | `engine.ts` `buildGraph` (anOut → limiter → limMakeup → master), `applyLimiter` |
| B6 | S3 | **Bounces aren't bit-exact run to run, by ~1e-6.** Chromium sums a node's simultaneous inputs from a pointer-keyed set, so a chord or several drum lanes hitting at once round differently each render. Everything the engine controls is deterministic now (seeded randomness, acked worklet messages, no wall-clock timers in the render); this residue isn't. `check:offline-bounce` allows 1e-5 (−100 dBFS). Only a single engine summing in a fixed order (Phase 4, T2) removes it. | Chromium `AudioNodeInput` |
| B8 | S1 | **User verbs leak into an offline bounce.** Only the seven arrangement verbs checked `bouncing`. Mid-render `ensureCtx()` returns the *offline* context and `nodes` is the offline graph, so the transport bar's play (lab player — on screen in the studio), a library preview, or the piano-roll audition started *inside the bounced file*: Δ 0.61 vs a clean bounce with lab play + preview. Lab play then read "playing" afterwards with its sources on the discarded context; the preview also called `resume()` on the offline context (page error). Found writing the transport FSM. | `engine.ts` `play`, `previewLibrary`, `playSequence` |
| L1 | S2 | **A quantized launch at the loop wrap fires half a beat early.** With the brace on, a boundary at / past the brace end is the wrap, stored as the brace start; `schedTick` fired when the *folded* playhead ≥ that — always true inside the brace — so the jump went on the next 25 ms tick: brace 4–8, playhead 7.5, q = 1 → fired after 12 ms instead of 250 ms, breaking the phase launch quantize exists to keep. Same root: a launch queued at the wrap and then the brace switched off fired immediately. The old self-check copied the boundary math and never exercised firing. A tempo change re-anchored the clock and happened to stay right only because it kept beat continuity. | `engine.ts` `schedTick`, `seekArrangement` |
| B7 | S2 | **cliplim's detail restore breaks its own ceiling.** With `preserve` at its default 0.55, transients come out ~2.5 dB over the ceiling under heavy limiting (+1.0 dBFS at a −1.5 ceiling, drums driven +6 dB). cliplim's true-peak spec runs with preserve off, so it never caught this. Hits anyone using cliplim as a master limiter. The safety stage runs preserve 0. Fix in cliplim (restore detail *before* the ceiling, or re-limit after it) — an audible DSP change, its own PR with an ear check. | `dsp/crates/ain-cliplim` (preserve path), `tests/precision.rs` `limiter_holds_the_true_peak_ceiling` |
| X1 | S3 | **Main-thread timers and `onended` disconnects are wall-clock.** Offline they raced the render (notes cut mid-tail, filter ringing clipped); now skipped while a bounce renders. Live they're harmless cleanup, but they're the same class of bug as T1. | `engine.ts` `releaseVoice`, `voiceDrum`, `synthDrum`, sample voices, audio clips |

## 4. Implicit state machines found

Each of these exists today only as a set of fields + guards. All are written up (as-is and target)
in [03-STATE-MACHINES.md](03-STATE-MACHINES.md):

`AudioContext lifecycle` · `Lab track loader` · `Lab A/B playback` · `Transport` ·
`Launch quantize queue` · `Loop brace` · `Recording (MIDI + audio)` · `Input device + monitor` ·
`Worklet module loading` · `Realtime bounce` · `Library preview` · `Undo/redo + coalescing` ·
`Synth voice` · `FX chain rewire` · `Web MIDI access` · `.ain project file binding`.

UI-side machines (pointer-gesture modes in `Timeline.tsx`, `PianoRoll.tsx`, `DrumLaneEditor.tsx`;
FX rack reorder; pane focus; `FloatingWindow`; …) were traced in #40 as §17–20. Studio live-MIDI
routing (`studioOpen`, added 2026-12-11) is documented under §14.
