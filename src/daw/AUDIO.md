# Audio Engine Reference

Developer documentation for the Web Audio engine (`src/daw/engine.ts`, exported as the
singleton `engine`). One `AudioContext`, one global "master track", a preset sampler, and a
modular FX device system (per-track chains + the master chain). React subscribes via
`engine.on(event, fn)` / `off`; it never owns audio state. Companion to [DESIGN.md](DESIGN.md) (visual tokens) and
[../assets/presets/README.md](../assets/presets/README.md) (preset drop-in convention).

## Signal flow (the graph)

Built once in `buildGraph()` on first user gesture (`ensureCtx`). Top-to-bottom is series:

```
 track A (mix) ─┐                        synth/sampler voices ──┐
 tapMix→lm→gMix │                          (noteOn → voiceGain) │
 track B (mast) ┤→ sum ──[ MASTER FX CHAIN ]──→ anOut ──→ limiter ──→ master ──→ speakers
 tapMaster→gMaster                              (meter)   (safety)    (0.95)
                  ▲                                            ▲
           phase-locked A/B                          fixed tail — never reordered
           dry/wet crossfade
```

- **`sum`** is the junction everything feeds: the two track branches AND every synth/sampler
  voice (`voiceGain.connect(n.sum)`). Anything connected to `sum` runs through the whole rack.
- **Phase-lock invariant (do not break):** the A/B pair starts both buffer sources on the _same_
  context sample (`startSources`). The reorderable rack is strictly the `sum → … → anOut`
  segment — it never touches the track-source plumbing or the source-start timing.
- **`anOut`** is the output analyser (spectrum, meters). It sits _before_ the master fader and the
  safety limiter, so meters read the program signal, not the limited signal. The fixed tail is
  `anOut → master (fader) → safety limiter → destination`: the limiter is the true last stage.

## Modular FX device system

FX are **self-describing device modules** ([fx-devices.ts](fx-devices.ts)) instanced into
**ordered chains** ([fx-chain.ts](fx-chain.ts)). The same system drives the master bus and
every arrangement track.

**Devices** — `FX_DEVICES: Record<FxDeviceType, FxDeviceDef>`; each entry is
`{ label, build(ctx) → { in, out, apply }, defaults() }`. `build` creates the device's node
graph between one input GainNode and one output node; `apply(params, ctx, bpm)` pushes a params
blob into it (ramped via `setTargetAtTime`, click-safe). Adding a new effect = one registry entry.

| Type     | Node(s)                             | Notes                                                                                                                                                                                                                                                                                                                                  |
| -------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `filter` | BiquadFilter | Ableton-style multimode: **LP / HP / BP / Notch** chips + **freq** + **reso** (Q). Old `morph` migrates. Magnitude viz. |
| `comp`   | DynamicsCompressor + makeup + dry/wet | Ableton-style: thresh / ratio / attack / release / knee / makeup / mix. Off ⇒ exactly dry. Live GR viz. |
| `delay`  | Delay + feedback (internal dry/wet) | internal parallel/feedback branch. **SYNC** locks delay time to the tempo: the `div` knob steps the straight divisions (`DELAY_DIVS`, 1/16→1/1); separate **`.`/`T`** chips set `feel` dotted (×1.5) / triplet (×2/3). `delaySec = beats × feelMult × 60/bpm`, clamped to 2s; `setBpm` re-applies every chain. Off = free ms (`time`). Persisted `space` migrates → `delay`. |
| `chorus` | Dual Delay + LFO + feedback (internal dry/wet) | Stereo dual-voice chorus; rate / depth / feedback / mix. Native nodes only. |
| `comb` | Feedback Delay + damp | Comb filter: `freq` sets delay (=1/f); bipolar **fdbk** (neg = invert); **damp** softens the loop; mix. Magnitude viz. |
| `disperser` | Cascade of allpass biquads | Flat magnitude; phase wraps around `freq`. `amount` engages up to 12 stages + Q. Transient reshape without EQ. Toggleable **phase-response viz** (`DisperserPhase`). |
| `crush`  | WaveShaper (tanh) + auto-gain       | see loudness safety below                                                                                                                                                                                                                                                                                                              |
| `reverb` | Convolver + predelay + tone         | Ableton-style hall: decay / size / damping / diffusion / predelay / lo·hi cut / mix. Synth IR via `makeReverbIR`. |
| `eq` | Native biquad cascade | Pro-Q–style parametric EQ: up to 12 bands, shapes (bell/LS/HS/LC/HC/notch/BP/tilt), drag/Q editor, solo, per-band **dyn**, accurate response curve (incl. live dyn), input RTA, **ST/M/S**. Shared `BandCurveEditor` with speccomp. |
| `impartialer` | AudioWorklet (STFT, Rust/WASM) | Polyphonic spectral pitch mapper: peak-locked phase vocoder, each partial region shifted by its own β (exact fractional shift), harmonic-sieve F0 tracks move whole harmonic groups, decisions on the mid spectrum (stereo image kept). Snap / remap with hysteresis, residual = non-sinusoidal texture, strength blended in-STFT, **< 100 Hz sinusoidal-bass key lock** (always wet). See [SPECTRAL.md](SPECTRAL.md) §4. |
| `centinel` | AudioWorklet (E/H + cycle splice, Rust/WASM) | Expired US5973252A: recursive E/H period → rate convert + ±1 `Cycle_period` + Decay. **Input type** sets E/H fMin–fMax. LPC formant preserve after splice (whenever tracked and shifting, `g7h`). Presets: **pop** · nat · soft · robot. |
| `cliplim` | AudioWorklet | 4× oversampled (ADAA) soft clipper + true-peak lookahead limiter + Au5-style **preserve** (highpassed delta restore), then the limiter again so the **ceiling holds after the restore** (audit B7: it used to let drums out +5 dB over; now ≤ 0.02 dB at any preserve, and preserve still adds ~2 dB of top-end detail). Ceiling / soft / look / rel / mix. Reports its latency; mini-ADC aligned. Peak-scope viz. |
| `speccomp` | AudioWorklet (STFT) | Per-band spectral compressor (magnitude gains, phase intact). Thresh / ratio / tilt / focus / quality. See [SPECTRAL.md](SPECTRAL.md). |

**Centinel control law** (`g7d`, fitted to Auto-Tune Pro 11 renders) — per sample, from the
pitch measured where the splice reads: correction = (nearest scale note − measured pitch) ×
Flex window × Amount, through a one-pole low-pass with τ = 1.68 × **Retune Speed** (20 → 33 ms;
0 = instant); rate = 2^((correction + Transpose + Natural Vibrato term) / 12). Vibrato faster
than τ passes partly, exactly as Pro 11's does. **Humanize** stretches τ (up to ×3.5) on steady
sustains only. **Flex** (0–100) is a window W = 200·(1 − Flex/100)² ¢: full correction within
0.4·W, none beyond W. **Natural Vibrato** (±12, `g7e`, calibrated to Pro 11) scales the *sung*
vibrato (pitch minus its 150 ms centre) before the retune: +12 → ×2.11, −12 → ×0.92 (6.49 /
0.72 dB per 12 units); the target note is picked from the unscaled pitch. **Detune**
(415.3–466.2 Hz) moves the scale grid by 12·log2(A/440) st. **Formant** (`g7i`, param `formant`,
semitones −12…+12, 0 neutral) moves formants by 2^(st/12) via the formant envelope warp,
independent of **Preserve** (param `preserve`, 0–1) and of the preserve gate (shaping fades
between wet+shift and dry+shift, so the move is always fully on). It replaced Pro 11's Throat
Length units: Pro 11's Throat 50 / 180 measure ×1.41 / ×0.63 on a real vocal, about +6 / −8 st.
The envelope pair is a 48-pole fit (a downward shift piles detail into the bottom kHz). **Low Latency** (`g7g`, Pro 11's Low Latency Mode, off by default): the
splice band centres on one pitch period + 8 samples and is 1.25 periods wide (normal: ±1 period
around `N/2` = 1024) — voiced delay ~3.5–5 ms median instead of 23; it walks to a moved centre
with its usual crossfaded cycle joins (no resampling sweep), slides through consonants and
silence at ≤ 5 % speed, and the dry tap (Mix, bypass) slews at ≤ 0.2 %. The pitch read can't
look `READ_LOOK` ahead, so vibrato is corrected less (Retune 20: ×0.92 left vs ×0.71); held
notes land the same. Reported latency is a typical-note estimate for the Input Type, so PDC is
approximate in this mode — it's for monitoring while recording (I/O → through fx).
**Bypass** (`g7j`, Pro 11's per-note Bypass, param `bypassPcs` — pitch classes relative to the
key, empty by default) adds pass-through notes to the scale map: when the nearest candidate is a
bypassed note, the correction target is the sung pitch, so the retune one-pole relaxes to zero
(same Retune Speed glide in and out). A bypassed scale note stays a target for the sticky-note
logic; a bypassed note off the scale is a pass-through target of its own (A#3 −20¢ in A major
stays put instead of being pulled 80¢ to A3). Ignored under MIDI follow. In the rack it's the
`bypass` chip row under `map`.
**Tracking** (1–100, Pro 11's direction, 50 default) sets E/H acceptance. The note
law (onsets, edges, unvoiced, leaps) still decides *when* to correct.
Formant knob is LPC preserve amount after splice, not a PSOLA path switch.
Preserve is gain-matched to the splice bed. It opens whenever the voice is tracked and the
splice shifts ≥ 8 ¢ (`g7h`: no longer only once the retune has settled — on real singing it
rarely settles, so the gate sat shut and 35–60 % of a Transpose's formant move leaked), stays
open through the park (closes on onset / phrase edge / 40 ms untracked), with a 40 ms fade. The
envelope pair refits every 256 samples (was 512 with a 28 ms glide, which trailed a
vibrato-driven rate and wobbled preserve ±13 %). The log envelope is averaged over 20 ms before
the fits (`g7k`), and the coefficients walk to each new fit in a straight line that lands as the
next one arrives — the splice-rate warp still follows vibrato at the hop rate. A formant move
makes the whiten and shape fits differ, so any fit-to-fit wobble in their gain at H1 sprays H1
under the fundamental; the per-hop 2 ms glide on raw fits did +12…16 dB there at ±8 st on a real
vocal (Pro 11: −0.5 dB), now +2.6…4.7. Formant 100% is ear-better (`g4c`).
`rate=1` on the splice tap is dry. Mix knob is the only parallel blend.
Splice joins one at a time (wait out the seam before the next ±cycle).
Commit-fast is a fraction of Retune Speed after a hop (pop ~14ms isolated / ~17ms on a run), not a hard 8ms Cher land.

**Cold start** (re-arm after silence): splice exits onset unity at 18 ms (even when
formant ≥ 0.5). Untracked (consonant / smear): rate=1, keep sticky. Detector
confidence still can duck wet on competing troughs / low RMS; it does not seed
period. PSOLA / Fairbanks remain for `CYCLE_SPLICE=false` only.

**Chains** — `FxChain(ctx, input, output)` owns an ordered list of live device instances wired
`input → [dev0 → dev1 → …] → output` (empty = passthrough). `addDevice`/`removeDevice`/
`moveDevice` rebuild the internal connections click-safely by ducking the chain's own output
gain ~8 ms around the rewire. Serialized form: `FxDeviceState = { id, type, params }` —
`states()` snapshots, `setDevices(states)` rebuilds. A device is **bypassed in place** via its
`apply`, so on/off never reconnects — only add/remove/reorder do — and **off is the dry signal
exactly**, measured device by device (`check:offline-bounce` #10). Filter, comp and disperser
crossfade a dry path against the device (`bypassPair` / `rampExact`): linear 30 ms ramps that land
on exactly 0 and 1, set outright on a node's first apply so a fresh context doesn't open with a
glide, and skipped when the target hasn't changed (re-scheduling at t = 0 would cancel the exact
value and restart from `param.value`, which is stale before the first render). The filter and
disperser keep their settings while off, so turning them back on doesn't sweep in. (They used to
park "neutral": a 20 kHz lowpass at Q 0.5, an allpass chain smearing ~333 samples of group delay,
a compressor gliding toward a wet gain it never reached — audit B4.) The rest were already exact:
wet gains → 0, the shaper → null curve, the Rust devices → their bypass delay.

**Master chain** — `sum → [devices] → anOut`, persisted in localStorage (`ain-master-fx`);
fresh visitors get the classic five (filter · comp · delay · crush · reverb), all bypassed.
Mutations: `engine.addMasterDevice(type)`, `removeMasterDevice(id)`, `moveMasterDevice(id, to)`,
`setMasterDeviceParams(id, params)`; `engine.masterDevices()` reads. The safety limiter is NOT
in the chain — it's the fixed tail, controlled by `engine.limiter` + `engine.setLimiter(patch)`.
The MASTER track's fader is `engine.masterVol` / `setMasterVol(v)` (the final `master` gain,
persisted in `ain-master-vol`).

**Per-track chains** — each arrangement track strip is `in → [devices] → gain → pan → sum`
(fader **post-FX** so level-dependent devices like crush keep their character when volume
moves; mute/solo ride the same post-FX gain), persisted on the track (`ArrTrack.devices`,
absent = no FX). Mutations mirror the master:
`addTrackDevice(trackId, type)`, `removeTrackDevice(trackId, id)`, `moveTrackDevice(trackId,
id, to)`, `setTrackDeviceParams(trackId, id, params)`; `trackDevices(trackId)` reads. All
mutations emit `"fx"`.

**Gain staging + metering (channel-strip mixer).** Track/master volume is **linear gain in
`[0, GAIN_MAX]`** where `GAIN_MAX = db2lin(6)` (≈ +6 dB headroom above unity). New tracks default
to **unity (`vol: 1`, 0 dB)**. Track faders sit **after** the per-track FX chain (see strip
order above). Faders use a **dB taper** ([db-fader.ts](db-fader.ts), self-checked
in `db-fader.check.mjs`): position `p∈[0,1]` maps unity at `p=0.75`, `+6 dB` at the top, `−60 dB`
→ −∞ below — two segments linear-in-dB (equal travel = equal dB). `posToGain`/`gainToPos` are exact
inverses (legacy `vol` values just re-derive a position). **Per-strip metering**: each track strip
has a post-fader/post-FX `AnalyserNode` tapped off `pan` (`_arrStrips[].an`); `engine.trackLevel(id)`
→ `{rms, peak}` dB. `engine.masterLevel()` reads **either** tap per the `masterMeterPost` toggle
(`setMasterMeterPost`, persisted `ain-master-meter`): **pre** = `anOut` (program level before the
master fader + safety limiter — what the chain produces), **post** = `anPost` off the final
node (after fader + limiter — what leaves the speakers). Toggle is the pre/post
chip in the master header. The
[TrackFader](components/arrangement/TrackFader.tsx) draws an integrated meter behind the groove
(RMS fill + 1.4 s peak-hold tick + clip latch at ~0 dBFS) via `useRafLoop` — imperative, never
React state; the dB readout is click-to-type. Same fader on track headers and the master row.

**UI** — [components/FxChainRack.tsx](components/FxChainRack.tsx) is the generic chain editor
(device panels, add-dropdown, ✕ remove, per-device power dot), bound to a chain purely through
callbacks. It renders as ONE non-wrapping row that scrolls horizontally forever (always-visible themed
scrollbar via the `.fx-scroll` escape hatch in `src/index.css`, plus scroll-state-driven edge
fades with accent chevrons whenever content is clipped — the explicit affordance on browsers
that hide overlay scrollbars); each device folds Ableton-style (▼ in its header) to a slim
vertical strip — ▶ + power dot + rotated name, click to expand. Fold state is UI-only, never
persisted with the chain. [components/audio-lab/FxRack.tsx](components/audio-lab/FxRack.tsx) binds it to the
master chain + the LIMIT tail (always visible in the audio lab as "visitor fx"; in the studio it
toggles from the pinned MASTER track row's `fx` chip — the mix bus rendered as its own
Ableton-style track under the track list, with the master fader). The studio's per-track panel
(`TrackFxPanel` in ArrangementPage) binds it to a track. Each device has a
**⠿ drag handle** that reorders via **pointer events** (mouse + touch + pen — not HTML5 DnD,
which doesn't fire on touch). The handle captures the pointer; `onPointerMove` hit-tests the
device under the pointer (`elementFromPoint` → `data-fxid`) and live-reorders with **take-the-slot**
semantics (target index = hovered device's index in the full list → insert-after when dragging
right, insert-before when dragging left, so a 2-device chain swaps both ways). The handle is a
separate target from the knobs, so knob-dragging is unaffected; `touch-none` on it stops the
page scrolling mid-drag.

## Architecture principle — native nodes as the engine, WASM per-device

The engine deliberately **inverts** the standard "pro web DAW" blueprint (a monolithic
C++/Rust→WASM mixer inside one AudioWorklet, SharedArrayBuffer messaging). Native Web Audio
nodes ARE the browser's optimized real-time C++ path — a WASM reimplementation of a gain,
biquad, compressor, or convolver is equal at best, and forfeits free denormal handling, block
scheduling, and zipper-free `AudioParam` ramps. SharedArrayBuffer would also impose the
COOP/COEP cross-origin-isolation deployment tax for meter data that `AnalyserNode`s already
deliver fine at rAF rate.

**WASM is used exactly where native nodes can't go, one device at a time.** The FxChain device
contract (`build(ctx) → { in, out, apply }`) hosts an AudioWorklet(+WASM)-backed device
identically to a native one — signalsmith-stretch (the COMPLEX warp) already proves the
pattern. Future candidates: transient-preserving clip limiter, RTA EQ, and the **spectral
device family** (**impartialer** / pitch-map, spectral compressor — shared STFT core, forked
decision layers; see [SPECTRAL.md](SPECTRAL.md)). Never a monolith engine rewrite.

**Latency:** `FxDeviceDef` may declare optional `latencySamples` (`number` or
`(params, sampleRate) => number`). Native devices omit it (treat as 0). Spectral
devices report FFT size; `centinel` reports `N/2` (1024 @ N=2048); `cliplim`
reports `36` (the soft clip's oversampling) plus `2 × (22 + lookahead)` when limiting — the
limiter runs before the clip and again after the detail restore — or another `36` (the hard ceiling
clip) with lookahead off. **Mini-ADC is wired:** each track strip has a post-FX
`DelayNode` that pads shorter tracks up to the longest peer latency at the sum bus
(`engine.refreshTrackAdc`). Devices that keep delay when bypassed (STFT / centinel /
cliplim) still count toward the sum. They also mix dry/wet against a matching
internal delay so blends do not comb.

## Loudness safety (two independent safeguards, both default ON)

Saturation, resonance, and stacked delay feedback can all spike level — and with a reorderable
chain the peak is unpredictable. Two guards, deliberately separate:

1. **Crush auto-gain** (the crush device's `autoGain` param, default on) — the device's `apply`
   trims its makeup gain by `1/sqrt(1 + drive·3.5)` as drive rises, so driving the waveshaper
   changes _grit_, not _loudness_. Toggleable per the "auto" button on the CRUSH device.
2. **Safety limiter** (`engine.limiter`, default on, ceiling −1.5 dBTP) — the **last stage of the
   fixed tail**, after the master fader, _outside_ the master chain so it can never be moved,
   removed, or bypassed by reordering, and nothing after it can push a peak back over (audit B5:
   the fader and a makeup gain used to follow it, and a bounce measured +0.03 dBTP over a −0.5
   ceiling). It's **cliplim's Rust true-peak limiter** (`mountSafety`), no makeup: bit-transparent
   under the ceiling, true peak held within 0.1 dB for content to 20 kHz (cliplim's precision
   specs), 1.5 ms lookahead (≈ 4.8 ms total at 44.1 kHz, still under the old compressor's hidden
   6 ms), detail restore off — a safety stage stays transparent. With the master fader at +6 dB into it, a bounce reads
   −1.50 dBTP (`check:offline-bounce` #9). Until the Rust processors are registered on the context
   — or if they can't load — a native `DynamicsCompressorNode` at the ceiling stands in so the
   output is never unprotected (sample-peak only, with the spec's automatic makeup, so it's the
   fallback, not the stage). Bounces count its lookahead in their latency compensation.
   User-toggleable (off = cliplim off: an exact delay, audition raw output at your own risk).
   `engine.getReduction()` returns its live gain reduction (dB, from cliplim's in/out peaks) — the
   LIMIT device's "peak" LED lights when it engages (rAF-driven, imperative, lint-safe).

## Click safety (declick) — how the engine matches pro-DAW practice

Any time a buffer/oscillator source is `stop()`ed while its gain is non-zero, the waveform is cut
mid-cycle → a click. The engine avoids this everywhere a source starts/stops:

- **Note release** (`releaseVoice`) — `cancelAndHoldAtTime` holds the amp-env level, then an
  **exponential** decay (`setTargetAtTime(0, …, r/3)`); the source is stopped ~6 time-constants later so
  the tail rings out naturally (a linear ramp sounded abrupt and re-articulated on the next chord).
- **Transport declick** — the "tiny fade at play and stop" every pro DAW ships (REAPER names it exactly
  that; ~10 ms, kept ≤15 ms so the stop stays tight/performative). Applied via `AudioEngine.DECLICK`:
  `startSources` fades the track tap gains 0→1 on start; `stopSources` fades 1→0 then stops just after;
  `stopLoops`/`stopOneLoop` fade each loop's gain to 0 then stop. Gain-only ramps don't touch source
  _timing_, so the A/B **phase-lock invariant** is preserved.
- **Synth drums** already use `exponentialRampToValueAtTime(0.0001)`; every **FxChain rewire**
  (add/remove/reorder) ducks the chain's own output gain around the reconnect.

**Deliberately NOT declicked** — parameter automations (FX mix, channel vol/pan, level-match, delay/
reverb) already ramp via `setTargetAtTime` with time constants (zipper-free); adding fades there would
be redundant. And native-DSP hygiene (denormals, lock-free, block processing) is the **browser's** job —
Web Audio nodes run in its C++ audio thread; we only schedule `AudioParam` goals ahead of time (the
control-rate/audio-rate "two-speed" split, done via the lookahead scheduler). Zero-crossing snapping is
an _editing_ technique, not a real-time transport one, so it doesn't apply here.

## Sequencer scheduler + piano roll

The piano roll plays a **clip** (a bar-length phrase of notes in musical time) through a
**lookahead scheduler** in the engine.

**Voice factory (shared).** `noteOn`/`noteOff` were refactored into `startVoiceAt(midi, vel,
when)` → `VoiceHandle` and `releaseVoice(handle, when, instant?)`, both taking an **explicit
context time**. The live keyboard wraps these (keying held notes by MIDI); the scheduler calls
them directly with future `when` values (it can't key by MIDI — a phrase repeats pitches). One
voice factory, two callers (the live keyboard and the lookahead scheduler).

**Clip model** ([data/clips.ts](data/clips.ts)). `Note { id, pitch, start, length, vel }` with
`start`/`length` in **beats** (float; `seconds = beat * 60 / bpm`). `NoteClip { bars, beatsPerBar,
notes }`. Each preset ships a `defaultPhrase` (authored with the `phrase()` helper in
[data/presets.ts](data/presets.ts)); the roll clones it (`cloneClip`) so edits never mutate the
shipped data.

**The scheduler** (Chris Wilson, ["A Tale of Two Clocks"](https://web.dev/articles/audio-scheduling)).
A `setInterval(~25 ms)` walks
`ctx.currentTime`; each tick schedules every note whose start falls in the window
`(_scheduledThrough, currentTime + 0.12s]`, mapping clip-beats → absolute ctx times and wrapping
at the loop boundary, calling `startVoiceAt`/`releaseVoice` with sample-accurate times.
**rAF is never used for audio timing** (it jitters and pauses in background tabs) — only the visual
playhead reads `getSequencePosition()` (a pure clock read) from `useRafLoop`. Tempo changes
re-anchor the clock so the playhead doesn't jump. API: `setActiveClip`/`getClip`, `setBpm`,
`setLoop`, `playSequence`/`stopSequence`/`toggleSequence`, `getSequencePosition()`.

**Transport mutual-exclusion.** One state machine (`engine/transport-fsm.ts`,
03-STATE-MACHINES §4): stopped · lab · seq(clip | arrange) · bouncing. `playing`,
`sequencePlaying`, `transportMode`, `arrangeMode` and `bouncing` are read-only views of it.
`playSequence()` calls `pause()` and `play()` calls `stopSequence()` first (track playback feeds
the taps; the sequencer feeds `sum` — both at once double-sums and corrupts metering); skipping
that stop is an illegal transition and throws in dev.

**Consolidate = real bounce (audio).** `consolidateSelection()` (⌘J) is async: audio tracks
render their selected clips through an `OfflineAudioContext` (`renderAudioSpan`) into ONE new
stereo buffer — clip-level gain/rate/trim/loop/reverse are printed, track FX/vol/pan are NOT
(Ableton semantics; they keep applying live). The voicing comes from `audioClipSource(clip, bd)`,
the same resolver the live scheduler uses, so the bounce sounds exactly like playback. The result
lands in the import store (`putAudioBuffer` in [data/audio-store.ts](data/audio-store.ts) →
Opus in WebM via WebCodecs/[Mediabunny](https://mediabunny.dev/) when available, else float32
WAV; user file drops keep original bytes) as a clean full-width clip tempo-tagged at the bounce bpm. No decoded
buffers yet (rare) → falls back to the old keep-earliest-source merge. MIDI/drum consolidation
(note merge) is unchanged. Mutation happens synchronously AFTER all rendering, under one undo.

**Timeline audio waveforms (playback truth).** Audio clips draw their waveform on the timeline
via `engine.audioClipWave(clip)`: |peak| buckets of the EXACT buffer playback uses (same
`audioClipSource` resolver — reversed/xfade-baked variants cache per-buffer in a WeakMap), plus
the geometry to map each pixel's clip-beat → buffer seconds (start offset, rate, auto-loop wrap,
cut at content end). Cached per clip, keyed on the clip's audio params + bpm + length.
**Tempo source of truth:** all arrangement-domain geometry (wave, bounce) reads
`arrangement.bpm`, never the transport clock `engine.bpm` — the transport can sit at another
page's tempo until play. They're kept in lockstep anyway (boot + `setArrangementBpm` sync
`bpm` unconditionally, `playArrangement` re-asserts it), so playing never "snaps" the picture. Because
`secPerBeat` is part of the mapping, an **unsynced** clip's wave stretches/squeezes across beats
as the tempo changes — the picture at any beat is always what plays there. **Content boundaries**
are drawn from the same geometry: the wave tapers (~12 px) into every **loop-wrap seam** (dark
separator line, one per auto-loop pass at `contentBeat(loopEnd) + k·period`) and into the
**one-shot content end** (bright cap — sound left of it, silence right); a bright cap also marks
content start at the clip's left edge. This boundary math is the intended base for future clip
manipulation UI (stretch/squish/cut handles). The engine enforces
the same law on live playback: audio clips are **beat-anchored** (content position ≡ clip-beats ×
sec/beat), so on a tempo change `setBpm` re-rates synced nodes (tape warble) and **stops +
re-fires unsynced nodes** at the corrected catch-up offset (dedupe key dropped, scheduler
re-fires same tick). **Unsynced clip LENGTHS are time-true**: `setArrangementBpm` rescales their
`lengthBeats` by the tempo ratio (start stays beat-anchored, the END moves), so a tempo change
never cuts a sample short nor makes it re-loop — a clip that exactly fit its content keeps
fitting at every tempo. Deliberately no overlap resolution on rescale (trimming neighbors every
tick of a tempo drag would be destructive); overlaps resolve on the next user edit.

**⌥+edge-drag = STRETCH (all clip kinds).** Plain edge-resize tiles/cuts content (and the
timeline previews now TILE at true beat scale — they used to draw content stretched across the
block, which read as "resize stretches MIDI"). Holding ⌥ while dragging the edge stretches the
CONTENT to the new length via `engine.stretchClipTo`: MIDI/drum scale their notes (lossless;
the step grid hatches off-grid results; grid-only patterns convert to notes first) and
`bars`/`steps` follow; audio stores a cumulative `stretch` factor (1/16×–16×) that divides the
warp ratio — **pitch-preserved under beats/complex**, tape-style under off/varispeed
(`audioClipRate` divides by it). The factor telescopes correctly across a drag (re-derived per
move) and joins the wave cache key.

**Shift+⌥ drag = SLIP (all clip kinds).** In-place content offset: clip `startBeat`/`lengthBeats`
stay put, `ArrClip.slip` (beats, absent/0 = none) slides the underlying MIDI/drum/audio under
the window. Positive slip = play deeper into the content at the left edge. Scheduler + wave/
mini-previews apply it via `slippedLocals` (MIDI/drum) and buffer-offset + slip (audio) —
notes stay stored unslipped (same lossless idea as swing). Coalesced undo (`slip:<clipId>`).

**Multi-clip mouse drag.** Dragging a clip that's part of a multi-selection moves the whole
selection: the Timeline snapshots every selected clip's start at pointer-down and each move calls
`engine.dragSelectionTo(items, delta)` — a UNIFORM delta (clamped at beat 0, like
`nudgeSelection`) so the selection keeps its relative layout and selected clips can never trim
each other in `resolveOverlaps`; only non-selected clips under the drop get trimmed. Beat-move
only — cross-track hops stay single-clip (or ↑↓ keys); ⌥-dup during a drag reverts to
single-clip.

**Keyboard zoom / scroll (Ableton Arrangement).** `+`/`−` (and ⌘+/−, intercepted from browser
zoom) zoom the timeline around the viewport center — same math as ⌘+wheel. The Timeline
publishes `{ zoom(factor), scrollByY(dy) }` into a `zoomApiRef` prop; the page's single keyboard
authority calls zoom (no canvas focus needed), and the track-header column forwards plain-wheel
into `scrollByY` so headers and lanes stay locked. **Wheel over the timeline canvas** matches
Live: plain = vertical track scroll · **Shift = horizontal time scroll** (only while the pointer
is over the timeline) · ⌘/Ctrl = zoom around cursor · trackpad δx pans time · **⌘⌥-drag** (or
middle-mouse) is the hand-tool pan. The beat-time ruler stays sticky while tracks scroll.
**⌘1/⌘2** step the snap grid finer/coarser, Ableton-style — **pane-aware**: with the timeline
focused they walk the timeline ladder (bar → 1/4 → 1/8 → 1/16 → 1/32, `engine.snapBeats`);
with the editor focused they walk the piano roll's OWN grid (`engine.rollSnapBeats`,
1/4 → 1/32, its select lives in the roll's lane strip). The two snaps are deliberately
independent — editing notes at 1/32 shouldn't coarsen clip placement or vice versa.
**Ruler scrubbing is grid-quantized**: a seek re-anchors the clock + restarts sources, so the
scrub target rounds to the snap grid (whole beats when snap is off; ⌘ = free) and re-seeks only
when it crosses onto a NEW gridline — never continuously with the mouse.

**ONE cursor (merged insert-marker + playhead, Ableton-style).** There is a single arrangement
cursor: `engine.insertBeat` is the stopped position (paste/create/split anchor AND where play
starts), and while playing the live playhead `currentBeat()` takes over.
`engine.arrangementPosition()` resolves whichever applies — the Timeline draws exactly ONE line
from it: **solid white while playing**, else a **dotted accent line with a downward ruler
triangle tag** (the old separate dashed insert-marker is gone; `_pendingSeekBeat` was deleted —
`insertBeat` is the single stopped-cursor value written by `_doSeek`'s stopped branch,
`pauseArrangement`, `stopArrangementToStart`, and `playArrangementFromCursor`). Cursor keys
(timeline pane, NO clip selection): **←/→** step the cursor by the snap grid
(`moveCursor(dir, fine)` — on-grid steps a full grid unit, off-grid snaps to the near line,
clamped ≥ 0; self-checked in the scratchpad `cursor-check.mjs`); **⌘←/→** fine-steps 1/16;
**⌘⇧←/→** jumps to the previous/next CLIP EDGE across all tracks (`cursorToClipEdge` — the
sorted set of every clip start/end plus 0); **Home/End** = `cursorToStart`/`cursorToEnd`
(beat 0 / arrangement end). While STOPPED these move the marker; while PLAYING they route
through `seekArrangement`, so arrow-scrub honors launch quantize below (deliberate — queued,
Ableton clip-launch feel; confirmed by the user). With clips selected, ←/→ keep their
nudge/resize meaning (unchanged) — unless the **loop brace** has focus (see below).

**Loop brace (Ableton Arrangement Loop).** `L` toggles the brace on/off. **⌘L** = Loop Selection
(set brace to the time/clip selection and enable; falls back to toggle with no selection).
**⌘⇧L** / clicking the brace body (no drag) = Select Loop (`selectLoopContents`) — time-selects
the brace range, selects intersecting clips, and sets `braceFocus` so arrow keys edit the brace:
←/→ nudge by the snap grid · ↑/↓ move by the brace's own length · ⌘←/→ shorten/lengthen ·
⌘↑/↓ halve/double. Drag left/right grips to resize, drag the body to move, Shift-drag the ruler
to paint a new brace. Double-click the ruler zooms to the selection (or zooms out) — Ableton's
beat-time-ruler gesture; it no longer sets the loop.

**Loop brace mid-playback (transport integrity).** The arrangement clock is absolute; with the
brace on, `currentBeat()` folds it back into `[start, end)`. Two distinct handoffs keep that
honest when the brace changes while playing:

- **Engage / disengage** → `reseatTransport(shown)`: re-anchor onto the beat that was showing
  without flushing the lookahead (same wrap period; only the fold mapping flips). Audio sources
  hand over at `_scheduledThrough` so the old brace-edge hard-stops don't ring under the new
  mapping — that was the "two playheads" bug when toggling L.
- **Geometry change** (drag start/end/body, nudge, scale) → `rematerializeTransport(shown)`:
  hard-cut voices + audio, re-anchor onto the shown beat (folded into the new brace if the
  playhead would land outside), re-schedule from now. Soft reseat is wrong here — queued wrap
  iterations and hard-stops were built for the *old* length/phase, so leaving them while the
  scheduler emits for the *new* period multiplies playback. Snapped brace edits mean this fires
  once per grid step, not per pixel. No-ops when the snapped brace didn't actually move.

**Launch quantize** (`engine.launchQuant`, beats, 0 = off; separate `launch` selector in the
playback pane, persisted `ain-launch-quant`). While PLAYING, `seekArrangement` doesn't jump
immediately — it QUEUES a launch (`engine/launch-fsm.ts`, 03-STATE-MACHINES §5) and lets the
playhead keep rolling until it reaches the next quantum boundary (`nextQuantBoundary`, which
respects an active loop brace: boundaries measured from the brace start, a boundary at/after the
brace end wraps to the brace start). The queue holds the boundary as a *clock* beat — the
distance to it measured forward across the wrap (`beatsUntil`) — and `schedTick` fires it via
`_doSeek` (the shared re-anchor jump) once the clock gets there. (It used to compare the folded
playhead with the boundary, so a boundary at the loop wrap — shown as the brace start — fired on
the next tick, half a beat early: audit L1.) Every re-anchor (tempo change, brace
engage / disengage / edit) re-aims a queued launch under the new tempo or brace, keeping its
target. Re-aiming the target (a new seek before the boundary) keeps the same boundary — Ableton
clip-launch feel. Cleared on stop and on a fresh play. The timeline draws a dashed accent line +
ruler triangle at the pending target (`engine.pendingLaunch()`). Launch-quant OFF or stopped =
the old immediate seek. The timeline GRID follows the snap setting:
sub-beat lines (faint) appear at the snap subdivisions when they have ≥6px of room, and
bar-snap hides the beat lines between bars — the drawn grid always shows where things will land.
Drum clips draw a mini hit preview on their timeline blocks (piano-roll notes = truth,
`lane = pitch − DRUM_BASE`; grid fallback for notes-less clips). The track/master `fx` chip
glows ONLY while that chain's pane is open (a has-devices glow on every track caused
wrong-track edits); device count lives in the chip's tooltip.

**Pane key focus (Ableton/Logic last-clicked-area model).** The studio has two key-focus panes:
the **timeline** (default — toolbar, track headers, canvas, master row) and the **editor** (the
bottom region: Instrument, clip editor / piano roll, FX panels). Clicking a pane takes key
focus (pointer-down capture; double-click-to-edit focuses the editor); the focused pane shows a
subtle accent ring while the editor is open. **Transport (Space/Home/L) + undo (⌘Z/⇧⌘Z/⌘Y) are
global**; every other shortcut is timeline-scoped and simply skipped when the editor has focus —
the piano roll's own keys (on its DOM-focused canvas) then act alone. Taking focus back to the
timeline blurs any focused canvas so keys can never double-fire. When the editor region closes,
focus falls back to the timeline.

**WARP MODES — the per-clip algorithm dropdown (Ableton-style).** `warpMode?: "off" |
"varispeed" | "beats" | "complex"` on audio content, resolved via `warpModeOf` (legacy
`sync` → varispeed, `warp` → complex — old saves keep working; the dropdown clears the legacy
flags on write). **off** = natural rate, time-true length. **varispeed** = tape re-rate to the
grid (`bpm/rootBpm` × transpose varispeed; live warble on tempo change). **beats** = the DRUM
warp: `beatsRender` slices the source at ITS OWN 1/16 grid (rootBpm) and plays each slice at
natural rate (transients never stretched) on the re-spaced output grid — gated gaps when
slower, edge-crossfaded overlaps when faster; transpose = per-slice resampled repitch; pure
buffer math, rendered offline per settled tempo (armed-once debounce `requestBeats`, tape
fallback meanwhile), cached in `_warpCache` keyed by algo. **complex** = the live
signalsmith-stretch node below.

**COMPLEX — pitch-preserving tempo-fit + duration-preserving transpose.** Powered by
[signalsmith-stretch](https://signalsmith-audio.co.uk/code/stretch/) (WASM/AudioWorklet — see
CREDITS.md). **Live playback = one persistent stretch node per warp clip** (`_stretch`,
`ensureStretchNode`): input buffers load once per buffer/reverse variant (channel COPIES —
the worklet may transfer), `configure({blockMs: 80})`, node → per-clip gain → track strip.
The scheduler fires it via `schedule({output, active, input, rate, semitones, loopStart/End})`
with its own `_stretchFired` dedupe; one-shot content deactivates at
`min(clip end, content end)`. **A tempo change just re-schedules `rate`** — pitch stays locked
through the whole drag and the input position stays beat-continuous because a warp clip consumes
exactly `60/rootBpm` input-seconds per beat at ANY tempo (self-checked invariant). `audioClipSource`
is called with `noWarpSwap` for the live path so rate/positions are in original-buffer terms.
The tape-style tempo-fit fallback covers only the async node warm-up (and node failure);
`stopAudioForClip`/`stopAudioClips` deactivate nodes + clear passes; nodes dispose on clip/track
delete, warp-off, and newProject; `loadPersistedAudio` pre-warms restored warp clips. OFFLINE
renders (`stretchRender` in an `OfflineAudioContext`, `_warpCache`) remain for the ⌘J bounce
(awaited — never prints the fallback). Warped clips keep a constant beat-span across tempo
changes (excluded from the time-true length rescale). No `rootBpm` ⇒ ratio 1 — warp still gives
duration-preserving transpose.

**Auto-normalize (deferral #7).** Per-clip `norm?: boolean` (new imports default ON): `peakOf`
full-scans the buffer once (WeakMap-cached) and `audioClipSource` folds `min(8, 0.89/peak)`
(≈ −1 dBFS target, +18 dB cap) into the effective gain — scheduler, bounce, and the timeline
wave (which now reads `wv.gain`) all agree. The gain knob rides on top; `norm` toggle in the
clip editor.

**Per-clip audio loop toggle + content-end magnet.** The audio content's `loop?: boolean`
(absent = ON, so old saves keep looping) gates the auto-loop: OFF = **the clip is pinned to its
material** — `clipContentCap` clamps `lengthBeats` to the content's span in every path
(`resizeClip`, `resizeSelection`, and `setClipContent`, so toggling loop off or shrinking the
content via trim/transpose/sync pulls an over-long clip's edge in). The edge simply stops at
the sample's end; no silence tail, no loop slivers. Toggled in the AudioClipEditor (`loop on/off` chip next to
sync/rev); it's a STRUCTURAL live-clip change (stop + re-fire) and part of the wave cache key.
Edge-resize also has a **content-end magnet**: when the snapped edge lands within half a grid
step (or 6 px) of where the sample actually ends, it snaps exactly there.

**Per-clip swing (arrangement clips, optional).** `ArrClip.swing` ∈ (0.5, 0.75] — absent/0.5 =
straight. MPC/Ableton-style: the 2nd 16th of every 8th-note pair lands `swing` of the way through
the pair (2/3 ≈ triplet feel, 0.75 = hard). Applied **at schedule time** via
`swingDelay(clipBeat, clip.swing)` ([data/arrangement.ts](data/arrangement.ts)) in `schedTick`'s
three emit paths (MIDI runs — the head is delayed, the run rides rigidly; drum notes; drum grid
steps). Stored notes stay straight (lossless — the roll/grid always shows the unswung truth), the
warp is piecewise-linear per pair so pair boundaries are fixed and off-grid hits shift
proportionally. Set via `engine.setClipSwing(trackId, clipId, v)` — the swing knob in the clip
editor (MIDI + drum clips; audio clips don't swing). Undoable as **one step per knob gesture**
via `pushUndoCoalesced(key)` — rapid same-key pushes (<1.2 s apart) collapse into the
pre-gesture snapshot; any discrete `pushUndo`, a different key, a pause, or undo/redo breaks the
run (the generic mechanism for continuous params whose UI has no pointer-down hook).
**Clip-content commits use it too** (`setClipContent` → `"content:"+clipId`): piano-roll /
drum-grid gesture commits and audio-param knobs are each one ⌘Z step — internal callers that
already pushed a frame pass `undoable=false`. ⌘Z itself is GLOBAL (one app-wide history).
Undo keeps the editor open: `_restoreArrangement` retains the selection ids that survive the
restore, and bumps `engine.undoStamp` — the ClipEditor keys its roll/grid on `clipId + stamp`,
remounting them with the restored content (they edit a working copy, so a remount is what
prevents a stale roll from re-committing old notes).
**Track vol/pan and the master fader use the same mechanism** — undo snapshots are `UndoSnap { a,
masterVol }` (the master fader isn't arrangement state), and `_restoreArrangement` re-syncs the
live mixer: master gain, strip gains/pans, and each strip's FX chain when the restored device
list differs. Legacy beat-mode keeps its separate `sequence.swing`.

**Playback pane** ([components/arrangement/PlaybackPane.tsx](components/arrangement/PlaybackPane.tsx))
— the arrangement transport. Verbs: `toggleArrangement` (play/stop; play starts FROM the cursor),
`playArrangementFromCursor`, `pauseArrangement` (writes the stop position back to `insertBeat` —
the ONE cursor; resume plays from there), `stopArrangementToStart`/`returnToStart`
(home = loop-brace start if looping else 0). `setBeatsPerBar` (time sig), `setArrangementBpm` +
`tapTempo` (averages recent tap intervals), `setArrangementLoop` (numeric bar range or shift-drag),
`setSnapBeats` (Timeline clip snap grid; 0/⌘ = free), `setFollowPlayhead` (Timeline auto-scrolls to
keep the playhead in a band). **Metronome**: `metronome`/`metronomeVol` → `metroClick` (square blip,
2 kHz accent on the bar downbeat / 1.4 kHz else) fired per integer beat in the arrangement branch,
deduped via `_metroThrough`. **Count-in**: `countInBars` (0–2) pre-schedules that many bars of click
before the anchor, pushing `_seqAnchorTime` forward. **MIDI record** (first slice) + **live audio record** (second slice):
`engine.toggleRecord()` (● in the playback pane, **Shift+R**) arms a take.
- **MIDI/drum**: writes Note On/Off from the live keyboard / Web MIDI into the
  selected/armed midi or drum clip (creates a 1-bar clip at the cursor if needed).
- **Audio**: arm an audio track (requests mic/interface via `getUserMedia`), then ● —
  after count-in, PCM is captured through the input-capture worklet (or ScriptProcessor
  fallback) into a new imported audio clip on that track. Playback uses the in-memory
  `AudioBuffer` immediately; persistence is async via `putAudioBuffer` → IndexedDB
  (`ain-audio` / `imports`): **Opus in WebM** when WebCodecs can encode (Mediabunny
  mux), else float WAV. Dropped files keep their original encoded bytes + mime.
  The **Library** panel lists every row; clip delete and File → New project do **not**
  prune or wipe it. `.ain` Open replaces the arrangement and merges pack assets into
  the library. Preview auditions through `n.sum` (not the mix↔master `startSources` pair).

### `.ain` — AIN project format

Portable project file for actuallyitsnathaniel (extension invented here).

**On-disk container (audio-primary polyglot):**

```
[ PCM16 WAV — latest master bounce ][ zip project pack ][ 16-byte AIN1 trailer ]
```

Media players that honor the RIFF size field play the bounce and ignore the
trailing zip + trailer. The studio reads the trailer, slices the zip, and loads
the session. Legacy raw-zip `.ain` files (start with `PK`) still open.

**Extension mask:** Save defaults to `.ain`; optional “Save with .wav name
(Finder preview)” downloads the **same bytes** as `.wav` so macOS Quick Look
works with no helper. Open accepts either extension (trailer sniff).

Working copy stays `localStorage` (`ain-arrangement`) + IndexedDB; Save/Open live
in the **File** menu ([FileMenu](components/arrangement/FileMenu.tsx) +
[SaveAinPanel](components/arrangement/SaveAinPanel.tsx)). **Bounce Mix…**
([BounceMixPanel](components/arrangement/BounceMixPanel.tsx)) renders **offline**: pick **Loop**
(one pass of the loop brace) or **Full**, and the bit depth — **16-bit** / **24-bit** (default) PCM
with optional TPDF dither (on by default), or **32-bit float** (the render exactly, overs kept).
Metronome / count-in are left out. When it's written, the panel shows what the export measured:
integrated loudness, Loudness Range, max short-term and true peak (and clipped samples, if any).
The bounce also caches the `.ain` WAV head (16-bit); Save without a bounce renders one first.

**The render** (`renderMixOffline`) swaps an `OfflineAudioContext` in for the live one — every
graph-bound field in `GRAPH_FIELDS` is stashed and restored — and builds the same graph: Rust/WASM
processors registered on the offline context *first*, then the master and track chains, kits and
sampled presets decoded, beats / complex warps pre-rendered (never the tape fallback). The
scheduler and the FX tick are stepped on the render clock (`suspend()` every ~26 ms of audio, well
inside the 120 ms lookahead) instead of `setInterval`. Then:

- **Off devices are pruned** (`FxChain` `pruneOff`, offline only): an off device is built as a plain
  delay of its bypass latency (`PRUNABLE_OFF`: every type, each measured bit-exact against the
  device built in place — `check:offline-bounce` #10). This is most of the speed: an off reverb's
  convolver would still convolve.
- **Latency compensated:** the chains' reported delay (≈5,300 samples for the default master rack,
  which keeps its STFT devices' delay when they're off) is rendered extra and trimmed off the head,
  so the file starts on the downbeat and keeps its whole tail. Track ADC pads are set outright
  offline, not glided in.
- **Repeatable:** `rng.ts` is seeded per bounce (unison phases, sampler humanize, drum noise; reverb
  IRs have their own stream seeded by their settings, live too, so the same reverb is the same IR
  everywhere). Messages to the WASM devices during the render (MIDI targets, resets) are acked by
  the shim before the render resumes, so they land on a known frame. Wall-clock cleanup
  (`setTimeout` / `onended` disconnects) is skipped offline. Two bounces match to ~1e-6 — not bit
  for bit, because Chromium sums simultaneous inputs in a pointer-ordered set (audit B6).
- **Owns its transport:** `stopArrangement` / `stopSequence` no-op and `noteOn` is ignored while it
  renders.

**The export stage** is Rust (`dsp/crates/ain-export`, via `export-wav.ts`, a fresh instance of
the page's compiled module per bounce): BS.1770-4 K-weighting, momentary (400 ms) / short-term
(3 s) loudness, gated integrated loudness, Loudness Range (EBU Tech 3342), 4× true peak (cliplim's
145-tap interpolator), then TPDF-dithered 16/24-bit or float WAV. It passes the EBU Tech 3341 and
3342 minimum-requirement signals as precision specs. No JS fallback: if the module can't load,
the bounce fails with a message.

It's **cancellable**: `engine.cancelBounce()` stops the render at its next step and writes
nothing (no file, no cached bounce); `renderMixOffline` resolves `null` and `bounceMix` resolves
`null`. Hitting **Space** mid-bounce raises
[BounceCancelConfirm](components/arrangement/BounceCancelConfirm.tsx) — a real dialog, not
`window.confirm`, which would block the main thread. While a bounce runs it owns the transport:
every user verb is rejected by the transport FSM — arrangement play / seek / record, and also the
transport bar's lab play, library preview and the piano-roll audition, which mid-render would
otherwise land on the offline graph and in the file (audit B8, `check:offline-bounce` #11).

| Zip path | Contents |
|----------|----------|
| `README.txt` | Human identity card (app, homepage, format) |
| `manifest.json` | `{ format: "ain", version, name, app, homepage, note, assets[] }` |
| `arrangement.json` | Full arrangement doc (tracks, clips, per-track FX) |
| `master-fx.json` | Optional master-bus device chain |
| `assets/<bufId>.<ext>` | Every **imported / recorded** buffer referenced by an audio clip |

Trailer (`AIN1` + `audioLen` + `zipLen` + reserved, little-endian). Download MIME:
`audio/wav`. Built-in catalog samples (URL / `loopId` refs) are **not** duplicated.
Engine: `exportAin` / `importAin` / `packAin` in [ain-pack.ts](ain-pack.ts) +
[engine.ts](engine.ts). Open replaces the arrangement; the user audio library stays.

macOS Finder icon / Quick Look still need a UTI registration (tiny native helper
or desktop shell) — see [docs/AIN-MACOS.md](../../docs/AIN-MACOS.md).

  **Audio prefs** (`ain-audio-prefs`, **File → I/O Preferences…** → small panel):
  - **Input** — `enumerateDevices` list; `deviceId: { exact }` on open (falls back to
    Default if the device is gone). `devicechange` refreshes the list. Before mic
    permission, browsers return empty ids / blank labels — the panel’s **allow mic
    to list devices…** (`unlockAudioDevices`) grants permission so interfaces show
    up. Saved device ids are **not** pruned against that starved list (that used to
    wipe a working interface selection).
  - **Output** — `audiooutput` list + `AudioContext.setSinkId(id)` when supported
    (Chrome/Edge; Safari often missing → control disabled, system default). Persist
    `outputDeviceId`; on failure clear id and soft-nudge. System tab shows the chosen
    output label / “system default”. Same permission gate as input for real labels.
  - **Channels** — `stereo | left | right | sum` (default **left**). USB interfaces often
    present as stereo; a mic on input 1 is L-only, so **left** folds that channel to both
    sides for monitor + baked takes. **stereo** keeps L/R; **right** for input 2;
    **sum** = (L+R)/2.
  - **Buffer** — message batch size `256|512|1024|2048|4096` (default **512**).
    Capture prefers an **AudioWorklet** (`ain-input-capture`, ~128-frame quantum on
    the audio thread); ScriptProcessor is the fallback. Also:
    `AudioContext({ latencyHint: "interactive" })`, `getUserMedia` `latency: 0`,
    auto compensation folds in `track.getSettings().latency` when reported.
  - **Latency compensation** — on bake, clip `startBeat` shifts earlier by
    `compBeats = (ms/1000)·bpm/60`. **Auto** uses the estimate above; **manual** is a
    user ms value. **Calibrate** (prefs or system): plays a metronome click, captures
    ~1s of input, finds the peak vs click time, writes `latencyMode: "manual"` +
    clamped 0–500 ms (clap against the click; needs mic allowed). USB/OS round-trip is
    still partly invisible — treat auto as approximate.
    For the absolute lowest *heard* delay, use the interface’s **hardware direct monitor**
    mix; the plain software monitor bypasses track/master FX and the safety compressor.
  - **Monitor** — optional live tap on a dedicated **monitorBus** → destination
    (default off). Skips FX + DynamicsCompressor so software monitoring stays tight.
    **Through fx** (`monitorFx`, off by default) instead runs the input through a
    monitor-only copy of the armed track's devices → its fader/pan → monitorBus, so you hear
    e.g. centinel while you sing. It skips the master chain (its STFT devices keep their delay
    even when bypassed — ~119 ms) and track PDC; the copy is mirrored on every device change
    (`refreshTrackAdc`), and its latency is the track's devices' (`monitorFxLatencyMs`, shown in
    the I/O panel). The take still records dry.
    A silent tap into the armed track’s analyser keeps the fader meter alive whether
    or not monitor is on. Speakers can feedback; headphones recommended. Stream stays
    warm while armed either way.
  - **MIDI** — Web MIDI (`navigator.requestMIDIAccess({ sysex: false })`), requested on the
    **same click as arming** a midi/drum track (user gesture unlocks audio + the browser MIDI
    prompt). Explicit connect still goes through [MidiGate](components/MidiGate.tsx) (I/O prefs,
    Instrument chip). Note On/Off (+ velocity) → `noteOn`/`noteOff` →
    `startVoiceAt`/`releaseVoice` on the **armed MIDI/drum track**, else the selected MIDI/drum
    track (Ableton: armed wins; selected plays when nothing MIDI-armed). Also: CC 64 sustain,
    CC 120/123 all-notes/sound-off (`panicMidiNotes`). `hasMidiInput` is the live-device flag
    (`"no device"` is not connected). Status on the studio strip + I/O panel.

**Capability / acceptance** — first arm of an audio track (or first open of **I/O** prefs)
shows a one-time **Before you record** sheet (`ain-audio-accept` v1). Checklist must be
acked before Continue. **File → I/O → system** shows a live `engine.audioCapabilityReport()`
(browser/OS, chosen input/output labels when set, sample rate, capture path, persist codec
Opus/WebM vs WAV, latency estimate, UI frame load — labeled as UI not DSP; Safari note when
`setSinkId` is missing). Soft
chips under the transport warn on mic denied, ScriptProcessor fallback, sustained UI hitch
while playing/recording, output sink failure, and first monitor-on tip (`ain-audio-tip-monitor`).
Re-read acceptance from System without clearing the ack.
Count-in is monitor-only for MIDI and capture-gated for audio until
`currentTime >= _seqAnchorTime`. Press ● again to punch out without stopping transport;
Space/Stop ends the take. **Light punch**: when the arrangement **loop** brace is on,
audio capture only appends PCM while `currentBeat()` is inside `[loop.start, loop.end)`;
bake places the clip at `max(loop.start, startBeat − comp)` and clamps length to the punched
span. Loop off = full take from ● to punch-out. Hint under the transport while recording +
loop on. No takes ladder / mute-previous-take yet.
**Computer MIDI Keyboard** (`engine.midiKeys`, **M** / `keys` chip on the playback pane): Ableton
toggle between single-key shortcuts (off — L loop, R reverse…) and typing-keyboard pitches
(on — Ableton A–; row plays the **armed** or selected MIDI/drum track via `noteOn`; Z/X octave,
C/V velocity). With no MIDI/drum destination the studio stays silent — the Audio Lab's global
patch is the home-page demo voice and is not a hidden studio instrument. Arming a midi/drum
track with no hardware input turns keys **on** (the computer keyboard is the controller until
Web MIDI is live). Skip on MidiGate does the same. Plays without a clip selected — arming
alone is enough (Instrument mounts for the armed track).
`ensureCtx()` runs on arm / keys-on / `enableMidi` so the first note isn't swallowed by a
suspended context (MIDI events are not user activation). Keyboard: Space = play/stop (from the cursor),
Home = `cursorToStart`, End = `cursorToEnd`, L = loop; ←/→ move the cursor when nothing is
selected (⌘ fine, ⌘⇧ clip edges — see the ONE-cursor section).

**The editor** ([components/piano-roll/PianoRoll.tsx](components/piano-roll/PianoRoll.tsx)). One
`<canvas>` over the full MIDI range (C0–C8) with a **scroll-aware single coordinate system** for
grid + notes (`pitchToY(p) = (HI_MIDI - p)*ROW_H - scrollY`) — no squashing, so rows and notes
always align. Drawn per-frame in `useRafLoop` (grid → notes/playhead clipped to the lane → key
gutter on top). The working clip lives in a **ref** (mutated during drag for perf), pushed to
`engine.setActiveClip` on change.
A **selection model** (`sel: Set<note id>`) underlies the gesture set, which models Ableton Live's
MIDI Note Editor (non-draw-mode). The canvas is `tabIndex=0` (focusable) so keyboard editing works.

- **Select:** click a note · shift+click add/remove · drag empty → marquee (shift adds) ·
  shift+click a gutter key → toggle the whole pitch row · esc clears. Selected notes get a white
  outline; the HUD (top-right) shows live `sel / note / vel / len`.
- **Edit (mouse, Editor mode — default):** **double-click empty → create** (snap 1/16; a plain
  click only deselects — Live's EDITOR mode) · drag a selected note → move the whole selection ·
  drag right edge → resize the selection · **hold ⌘/ctrl/⌥ to bypass snap** · **⌥+drag → duplicate**
  the selection (clone-in-place then move) · double-click / right-click a note → delete.
- **Edit (mouse, Draw mode — toggle with `B`):** **single-click empty → create** one grid cell,
  then drag to set length (Ableton pencil). Select/move/resize/delete gestures otherwise match
  Editor mode. HUD shows `mode DRAW` while active. Default stays Editor — Draw is strictly additive.
- **Edit (keys, when focused):** **`B` toggle Draw/Editor** · ←/→ nudge · ⌥+←/→ nudge without snap ·
  shift+←/→ resize · ↑/↓
  transpose semitone · **shift+↑/↓ octave** · **⌘/ctrl+↑/↓ velocity ±10** · **0 mute/unmute**
  (deactivate, Ableton: gray + never voiced — `Note.muted`, filtered in `buildRuns` and the
  drum-note path) · ⌘/ctrl+A select all · ⌘/ctrl+D duplicate (+1 beat) · delete/backspace · esc.
  A transpose/velocity change blips the representative note so you hear the edit. The same "0"
  on the TIMELINE pane deactivates the selected clips (`ArrClip.muted`, `toggleMuteSelection` —
  dim, skipped by `schedTick`, live audio stopped; undoable).
- **Undo (pane-scoped on the shared stack):** content edits push `scope: "content:<clipId>"`
  (coalesced). With the **editor** pane focused, ⌘Z/⌘Y only pop when the top snap matches that
  clip's content/slip/swing scope — roll-local without a second undo system. Timeline focus
  undoes anything.
- **Navigate:** wheel → scroll pitch · shift+wheel → scroll time · ⌘/ctrl+wheel → zoom time around
  cursor · hold Space (or middle-drag) → pan. Wheel is a **non-passive native listener** so it can
  `preventDefault` the page scroll.
- **Automation lane** (switchable, collapsible) — a docked bottom band with a `VEL | VIB` tab + a
  collapse caret. The pitch grid renders into `gridH = h - laneH()` (`laneH` = `VEL_H` open / `LANE_TAB_H`
  collapsed). **VEL**: per-note velocity stems (drag/sweep). **VIB**: a free-draw **clip-global vibrato
  curve** — `AutoLane{target:"vibrato", points:[{beat,value 0..1}]}` on `NoteClip.autos`; click to add a
  breakpoint, drag to move, ⌘/ctrl-drag to freehand, right-click/⌥ to delete. The engine samples it
  (`sampleAuto`, piecewise-linear) and schedules the **vibrato LFO depth** along the curve over each
  note's window (`VIB_MAX_CENTS` at value 1). Two knobs overlay the lane (shown when VIB is open):
  **speed** (`AutoLane.rate` Hz, default `VIB_RATE` 5.5) and **depth** (`AutoLane.intensity`, 0..2 scale on
  the curve, default 1) — clip-global, set on the lane (not its points), copied by `cloneClip`, threaded
  through all three scheduler call sites (arrangement / beat channels / piano-roll).
  `Drag` modes `"vel" | "auto" | "autoDraw"`.
- **Portamento (FL-style, `Note.slide`)** — a `slide` note does **not** articulate a new voice; it bends
  the **previous note's still-ringing voice** to its pitch (no re-attack). The scheduler groups each
  clip into legato **voice runs** via `buildRuns()` (head note + chained slide bends), emitting **one
  voice per run**: `startVoiceAt(…, bends)` ramps the voice's pitch param through each bend point
  (sample → `src.detune` cents; synth → `osc.frequency`). Monophonic-per-channel — chord tones each open
  their own run and ring untouched, so a sliding lead over chords works by putting the lead on its own
  channel. Orphan slide (no run to continue) articulates normally. Glyph: amber diagonal from the prev
  note's pitch into this note.
- **Vibrato** is now the **automation lane** above (clip-global curve → time-varying LFO depth), not a
  per-note value. `Note.vibrato` was removed.
- **Track length** — in beat mode the transport loops over the **longest** element (drum grid, any
  channel clip, any "on" loop) via `activeTotalBeats`, not the drum grid alone, so a long MIDI phrase
  isn't cut at the grid length. The drum pattern tiles over its own grid length to fill the longer track.
  (Stopgap until a real timeline.)
- **Right-click menu** (`context-menu-bus` + `<ContextMenu/>` host in DawShell): note/velocity/portamento/
  vibrato/clip actions in the roll, channel/lane/loop actions elsewhere on the beat page. Shift+right-click
  bypasses to the native browser menu.
- **Gutter keyboard:** the left key column is tap-to-play — pointer-down auditions the pitch
  (`engine.noteOn`), sliding up/down retriggers, releasing/leaving the gutter stops. Held + sounding
  pitches glow (reads `engine.activeNotes(channelId)` each frame).
- **Platform convention** (matching Live): ⌘(mac)/ctrl(win) is the "command"/snap-bypass key; ⌥ also
  bypasses snap and triggers duplicate-drag. `cmd(e)` helper centralizes the mac/win check.
- **Purity:** the clip + selection refs are populated in the mount effect / handlers and only read
  inside handlers/rAF — never during render (react-hooks v7 `refs` rule).

The studio's clip editor (`ClipEditor.tsx`) is its only host now; the home-page Audio Lab's
`RollLab` demo that also wrapped it was deleted.

**Not yet implemented (Ableton parity, future):** alt-drag-vertical on a note for velocity (the lane
covers the common case), and note-stretch markers (scale a selection in time).
See [[piano-roll-ableton-gestures]] for the full reference.

## Drums (kit voices + the drum-pattern model)

The standalone beat-maker (its own route, step grid, melodic MIDI channels, and loop lanes) was
**removed 2026-07-13** — `/beatmaker` redirects to `/studio` and the whole parallel scheduling
path (`beatMode`, `playBeat`, `startLoops`/LoopLane scheduling, `sequence.channels`, the global
drum mute/solo) is gone. Drums now live **only** as arrangement drum clips
(`{kind:"drum", pattern}`) on the timeline. What remains:

- **Kits** ([data/kits.ts](data/kits.ts)): `DrumKit` = named `DrumLane`s (kick/snare/hat/clap/tom);
  one-shots **auto-discovered** from `src/assets/kits/<kitId>/<laneId>.m4a` — see
  [../assets/kits/README.md](../assets/kits/README.md). `loadKit(kit)` decodes them; `voiceDrum(lane,
when, vel, dest)` plays the one-shot if present, else the **engine-synthesized** `synthDrum()`
  (pitched-sine kick, filtered-noise snare/hat/clap, tom, rim). Zero assets required.
- **The pattern model** — `SequenceClip = { steps, beatsPerBar, kitId?, bpm, swing, on, accent,
laneMix }` is the DRUM CLIP's data (edited in `DrumClipGrid` + the kit-labeled piano roll; see
  [[drum-midi-bridge]]). The scheduler's arrangement drum branch voices it via `voiceDrum` into the
  track strip, honoring the clip's own `laneMix` (per-clip mute/solo) and swing. `STEP_BEATS = 0.25`
  (a step = 1/16). `defaultSequence()` still ships a starter groove used as the new-drum-clip seed.

**Not yet wired to UI** (engine seams exist, no callers): `loadReverbIR`/`useSynthReverbIR`
(real IR files).

## Preset sampler (the sample _catalog_ — how zones decode)

`SampledPreset`s are the **source catalog** for the sample voice source (not a parallel current-instrument
selector). Each is seeded into `engine.patches` as an editable patch at boot (see the unified-instrument
section). `loadPreset`/`warmPreset` lazily fetch + decode a preset's zone files (`fetchBuf`);
`pickZone(preset, midi)` picks the nearest-root zone (±7-semitone shift cap) and playback uses
`playbackRate` from that root. There is **no separate sampled voice branch** anymore — a sampled patch's
`sample` source runs through the same filter + envelopes + LFO as the oscillators (`startVoiceAt`).
Presets are **auto-discovered** from `src/assets/presets/` at build time — see
[../assets/presets/README.md](../assets/presets/README.md) for the folder/file convention,
multisampling, and formats. `presetC4Zone`/`presetPeaks` back the C4 waveform strip.

## Unified instrument — subtractive synth + sample source (`data/patches.ts` + `startVoiceAt`)

**One voice path, one instrument model.** There is no longer a separate sampled branch: a sampled
multisample is just another source into the shared spine. Every instrument — built-in, user-designed, or
sampled preset — is a `SynthPatch`.

**Signal path:** **osc1 + osc2 + sub + noise + SAMPLE → per-source level gain → multi-mode filter →
amp gain → dest**. Two independent ADSRs (filter env on cutoff with `amt` + key-track; amp env on the
gain) and **one routable LFO** (off / pitch→detune / cutoff→`filter.frequency` / amp→`gain`). Portamento
`applyBends` drives **every** pitched source (osc frequency + sample detune); per-note vibrato and the
patch LFO coexist. Noise buffers (white / [Paul Kellet](https://www.firstpr.com.au/dsp/pink-noise/)
pink) are built **once** and cached. `releaseVoice`
stops oscs + sub + noise + **sampleSrc** + all LFOs. A voice is ≤ ~14 nodes (bounded vs. the 256-voice cap).

- **Sample source** (`SynthPatch.sample: SampleSource`) — a `SampledPreset`'s multisample used like an
  oscillator, through the SAME filter + envelopes + LFO as the oscs. Fields: `presetId`, `level` (0..4 —
  **>1 is makeup gain**, up to +12 dB), `loop` (one-shot vs. sustained), `semi`/`cents`
  (**independent varispeed transpose**, speed-coupled — pitch and duration move together, decoupled from
  the played note), `start`/`end` (0..1 playback window into the buffer), `loopStart`/`loopEnd` (0..1,
  default to the window). Zone pitch comes from the picked zone's root via `playbackRate`; the window is
  applied through `s.start(t, offset, duration)` (one-shot) or `s.start(t, offset)` + `s.loop` (sustain).
  **One-shot (sample-only, `loop: false`)** matches Ableton Simpler **1-Shot**: amp is scheduled
  to the bounce end (`scheduleAmpOneShot`) and `releaseVoice` ignores note-off (clip length /
  key-up must not cut the file). Retrigger / panic still steal. **Loop** stays gated ADSR.
  Buffers cached by **preset id** (`_sampleBufs[id]`), so instruments sharing a preset share one decode.
- **Filter ON/OFF** — `filter.on` (omitted = enabled). Bypass swaps the biquad to `allpass` (flat
  magnitude, path shape unchanged); the cutoff envelope + cutoff-LFO are skipped.
- **Voicing** (`SynthPatch.voices`, absent = poly · 1 voice) — Serum-style: `mode` poly/mono,
  `unison` (1–8), `detune` (cents at the stack extremes), `width` (stereo spread 0–1). Unison
  replicates **osc1/osc2 only** (sub/noise/sample stay single/centered): voice k of N sits at
  `k∈[−1,+1]` symmetric → `detune·k` cents through a per-voice `StereoPanner` at `width·k`,
  levels normalized by `1/√N` (constant power). Odd N keeps an exact center voice; the spread
  centers on each osc's own cents. **Mono = last-note priority per destination**: starting a
  note fast-releases the voice still sounding into that dest (`_monoVoices` map; releaseVoice is
  double-stop safe). Edited in the Instrument panel's VOICES tab — which always writes the FULL
  `voices` object (deepMerge over an absent field would store a partial).
- **Patch store** — `engine.patches` = `BUILTIN_PATCHES` (glass pad / neon pluck / sub bass) merged over
  user patches (`localStorage["ain-synth-patches"]`), **plus one seeded patch per sampled preset**
  (`seedPresetPatches`, keyed by preset name, `patchFromPreset` → sample source on). `engine.synthPatches`
  (the keys) is the **single unified instrument list** used everywhere. `patchKey(id)` maps a patch
  key OR a legacy raw preset id to a key (the seeded name-patch); `resolvePatch` and `trackPatchView` go
  through it. `warmPatch`/`warmPreset` pre-decode zones. API (all emit `patch`), every edit BY KEY:
  `updatePatch(key, deepPartial)` (live edit, latched per next note), `savePatchAs(from, name)` (same
  name = save in place), `deleteUserPatch` (every MIDI track on it → the factory fallback),
  `revertPatch`, `isBuiltinPatch`. Built-ins edit live but never persist. The global `synthPatch`
  (`setSynthPatch`) is only the Audio-Lab demo voice outside the studio; in the studio every voice
  resolves from its track's `presetId`.
- **INSTRUMENT panel** — shows and edits ONE track's patch: `<Instrument trackId>` (the studio's target:
  armed → selected clip's track → focused track) reads `useTrackPatch(trackId)`; picking, save-as and
  delete repoint the track in their handlers — no effect syncs a global patch back. [components/audio-lab/Instrument.tsx](components/audio-lab/Instrument.tsx) merges
  the old PRESET LAB + SYNTH into one panel: instrument selector (`synthPatches`) + patch bar + on-screen
  `PresetKeyboard` + a **tabbed dashboard** (SOURCES / FILTER / AMP / LFO). Live visuals:
  [EnvGraph](components/audio-lab/EnvGraph.tsx) (ADSR curve, on AMP + FILTER tabs),
  [FilterGraph](components/audio-lab/FilterGraph.tsx) (|H(f)| response via
  [RBJ](https://www.w3.org/TR/audio-eq-cookbook/) biquad math in
  [filter-math.ts](components/audio-lab/filter-math.ts), no AudioContext), and
  [SampleWave](components/audio-lab/SampleWave.tsx) (C4 waveform with **draggable start/end + loop
  handles**). Subscribes to `["patch","synth","preset","midi"]`.
- **Alignment** — the arrangement track picker (`ArrangementPage`) lists `synthPatches`;
  `setTrackPreset` stores a patch key and `warmPatch`es it. `trackVoice` → `{ patch:
resolvePatch(presetId), dest }`. Legacy arrangement `presetId`s (raw preset ids) are migrated to
  patch-key names at boot.

## Reverb impulse response

FX-rack **reverb** uses a synthesised IR (`makeReverbIR`): decay / size / damping / diffusion
shape an exponentially decaying, stereo-decorrelated noise buffer; predelay + lo/hi cuts sit
around the convolver. Knob changes that affect the IR regenerate it (keyed, not every apply).

Separately, the engine may still expose `loadReverbIR(url)` / `useSynthReverbIR()` for a
legacy/global path — prefer the FX-rack device for new work.

## Events (`EngineEvent`)

`state | wet | fx | track | ready | synth | preset | transport | clip | midi | patch | arrange | select | save`
(the union lives in `engine.ts`). The UI doesn't subscribe to events directly: each snapshot hook
(`hooks/`) lists the events that can change its view — when adding an event, or engine state the UI
shows, add it to the right store's list (see CLAUDE.md, Hooks).

## Gotchas

- **esbuild build does not typecheck.** Run `npx tsc --noEmit` (a few _pre-existing_ errors live
  in the surviving old `src/components/*` files; lint + build are the real gates).
- **react-hooks v7 purity** — no `ref.current = x` or `performance.now()` _during render_. All
  imperative meter/LED drawing happens inside `useRafLoop` callbacks (see `LimitLed`, `LevelMeter`).
- **Canvas/SVG read `--accent` at runtime** via `getComputedStyle`, so theme changes are live.
