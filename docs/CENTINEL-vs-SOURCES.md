# Centinel vs Auto-Tune patent / Autotalent literature

Front-to-back reading of the three sources Nathaniel flagged, mapped onto live
Centinel (`src/daw/worklets/centinel-processor.js`, build `g6l-cutfix`; LPC freeze `g4c-lpc`).

Interactive companions (open beside chat):
[`centinel-vs-autotune.canvas.tsx`](/Users/nate/.cursor/projects/Users-nate-Documents-development-website-ain-actuallyitsnathaniel-audio/canvases/centinel-vs-autotune.canvas.tsx)
· [`centinel-pipeline.canvas.tsx`](/Users/nate/.cursor/projects/Users-nate-Documents-development-website-ain-actuallyitsnathaniel-audio/canvases/centinel-pipeline.canvas.tsx).

> **Dec 2026:** the live implementation is Rust — `dsp/crates/ain-centinel`, first a faithful
> port of build `g6l-cutfix`'s live path (bit-exact to the JS in lockstep, #53), then refined
> (g7a–g7c). The JS processor was retired in plan 2.6; the Rust is the only implementation.
>
> **`g7a-align` (accuracy):** the splice plays audio `splice_delay` (≈1024 samples, 23 ms) old,
> but the ratio was computed from the *newest* input's period — so every note change swung the
> wrong way before landing, and the output never sat still on a drifting voice. Now per-sample
> rings hold the tracked period, the decided target and the natural note; the ratio's
> denominator is the period **at the read position**, the target applied is the one decided
> `WANT_DELAY` = 256 samples ago (≈17 ms of lookahead left), and the guards use the same
> read-aligned values. The tracked period is smoothed (τ 6 ms) on every refine, not only in runs.
> The two port-preserved bugs are fixed: the harmonic re-seed and the ±cycle phase alignment
> now read at integer lags. Against the Auto-Tune reference on the two test phrases
> (`centinel:score`, `wet vs goal pitch`): median distance 18.0 → 7.9¢ and 14.3 → 7.4¢;
> frames within 10¢ of AT 31 → 60% and 35 → 62%. Specs: `tests/precision.rs`.
>
> **`g7b-voicing` (consonants):** "s"/"sh" used to warble. Three causes, all fixed:
> - **No voicing decision.** A low-band share (energy under ~1.5 kHz ÷ total, ~5 ms smoothing,
>   hysteresis 0.20/0.35) now gates the read position: unvoiced audio plays at rate 1 with the
>   formant filter off (3 ms gate), takes no cycle joins, and its delay creeps to a whole sample
>   so the cubic read is exact. Decisions ignore detections on unvoiced input.
> - **Stray locks committed notes.** One detection at a consonant→vowel edge (a fifth off) used
>   to commit a note the Retune glide then dragged into place — the "wobble for a sec". A note
>   now arms on two agreeing detections, a leap past 7 semitones waits for the next detection to
>   confirm, and the ratio leaves audio alone whose measured pitch is over 2 semitones from the
>   target (a leap still in flight or a stray lock).
> - **Phrase reset snapped the splice** back to `N/2` with no fade, ~230 ms into a long
>   consonant. The delay is now kept.
>
> Spec: `consonants_pass_through_untouched` (output = input, correlation 1.000) and
> `vowel_after_a_consonant_lands_without_a_wobble`. The vs-AT pitch scores are unchanged or
> slightly better (p90 25.6 → 24.5¢, 25.0 → 23.6¢).
>
> **`g7c-formant`:** formant preserve redesigned in the Rust (see G4).
>
> **`g7d-autotune`:** the retune rebuilt from Auto-Tune Pro 11 renders of synthetic test
> vocals (`scripts/centinel-at-stimuli.mjs`; Retune 0/20/50, Humanize 25, Flex 0/20/50/100).
> Pro 11's Retune is a one-pole low-pass on the correction (scale note − sung pitch) with
> τ = 1.68 × Retune Speed; its target switches at the halfway point between notes; Humanize
> stretches τ on steady sustains only; Flex is a window W = 200·(1 − f)² ¢ (full within 0.4·W,
> none past W). Centinel's soft want-chase, guard and hop-land ratio paths are replaced by that
> model, reading the period 512 samples later (where the analysis window was centred).
> Distance to Pro 11 (median / p90): Retune 0 1.5/13.0 → 0.16/2.1¢; 20 1.0/8.1 → 0.15/3.0¢;
> 50 0.8/14.2 → 0.37/3.1¢; Flex 50 0.10/2.5¢; Flex 100 exact. Knobs now use Pro 11's units and
> layout (Retune 400→0 on a cubic curve, Tracking 100→1, Natural Vibrato ±12).
>
> **`g7e-throat-detune`:** the remaining Pro 11 controls. **Natural Vibrato** calibrated from
> Pro 11 renders at ±12 (Chromatic, Retune 20): +12 multiplies the sung vibrato depth by 2.11,
> −12 by 0.92 — lopsided, 6.49 dB vs 0.72 dB per 12 units. Centinel applies that gain to the
> *sung* vibrato (pitch minus its 150 ms centre) before the retune, and picks the target note
> from the unboosted pitch, so a boosted swing can't flip notes. **Throat Length** (50–180,
> 100 = neutral) scales formants on Pro 11's measured curve (`THROAT_FIT`: 50 ×1.35, 80 ×1.04,
> 120 ×0.99, 180 ×0.94 — flat near 100, steep only toward a short throat; not 100/throat, which
> over-moved formants 4–10× next to Pro 11) through the envelope warp. It works with Formant
> at 0 and never goes through the preserve gate: the splice output is whitened by its own
> envelope and re-shaped between "wet + throat" (preserve closed) and "dry + throat" (open), so
> the move holds through vibrato. A first cut fed Throat through the gate; under vibrato the gate
> opened and closed several times a second, and the formants flickered (an audible phaser).
> **Detune** (415.3–466.2 Hz, 440 = neutral) shifts the scale grid by 12·log2(A/440) st.
> Precision specs: vibrato ×0.92/×2.11, detune 446.2 → +24.17¢ and 433 → −27.82¢ (±0.6¢),
> throat 120/80 → ×0.849/×1.240 formants (ideal ×0.833/×1.25).
>
> **`g7f-note-law-cleanup`:** removed the pre-`g7d` want chase that still ran at detection rate
> but no longer reached the audio: `effective_speed` / `soft_ratio_chase`, `audible_want`,
> `want_tgt`, the old Natural Vibrato (`update_natural_vibrato`, ±1 units), `phincfact` /
> `r_star` and their viz-only outputs (−241 lines). Kept what the retune still reads: the sticky
> committed target (its changes reset the note age that Humanize and the dropout hold use),
> pitch velocity, `in_run`, and the input phase increment. Bit-exact: 42 native renders across
> settings and both scale modes, plus the goldens.
>
> **`g7i-formant-semitones`:** Formant in semitones at full strength, from Pro 11 bounces of a
> real vocal (Throat 50 / 100 / 180, 74 s): Throat 50 → ×1.41, 180 → ×0.63 — far stronger than
> the `g7e` curve fitted to *synthetic* vowels (×1.35 / ×0.94), which is why the knob sounded
> timid. The knob is now ±12 st, 2^(st/12) (params renamed: `throat` → `formant` in st, the old
> `formant` → `preserve`; `pv: 3` migrates saves to the same sound). Envelope fit 32 → 48 poles:
> on the real vocal a downward shift reached 66–89 % of the move with 32 (the bottom kHz was too
> coarse), 92–97 % now; upward 88–97 %. Centinel on the same vocal: +6 st ×1.37 (Pro 11's 50:
> ×1.41), −8 st ×0.66 (Pro 11's 180: ×0.63). Spec metric widened to ×0.4–2.5 and a full-band
> test vowel added: the 5 kHz-limited vowel can't show a large downward shift (the metric reads
> the input up to twice as high), which had looked like a DSP failure. Still open: 15–29 % of
> loud slices barely move on a downward shift (Pro 11: 7 %); ruled out: pitch tracking and
> lifter (exact), envelope floor (60 vs 80 dB), a low-frequency taper. Cost: 48 poles ~15 % on
> the pop preset (~41× → 35× realtime native).
>
> **`g7h-preserve-real`:** preserve on real singing. Measured on two real phrases with Preserve
> 100 % at Transpose ±4 st (LPC formant factor, loud slices; ×1.00 = held): +4 st ×1.16 / ×1.10,
> −4 st ×0.90 / ×0.89 — 35–60 % of the formant move leaked, while synthetic steady vowels held to
> 1 %. Two causes: (1) the gate opened only once the retune had *settled* (≤ 8 ¢, closing past
> 18 ¢); vibrato and drift keep it moving, so it sat shut — now it opens whenever the voice is
> tracked and shifting; (2) the envelope pair refit every 512 samples and its coefficients glided
> over 28 ms, trailing a vibrato-driven rate (preserve wobbled ±13 % with the vibrato) — now 256 /
> 2 ms. Result: +4 st ×0.99 / ×1.02, synthetic vowel with vibrato held within 2.6 % (+4) and 0.7 %
> (−4) — spec `preserve_holds_through_vibrato` (the old code: ×1.22). Still open on real singing:
> −4 st leaves ×0.94 / ×0.92 and Throat 50 reaches ×1.22 of ×1.35; ruled out: pitch (the phrases
> sit ~230–245 Hz, where synthetic vowels are exact), refit rate below 256, the gate, and the
> envelope estimator — **true envelope** (Röbel & Rodet iteration, lifter 0.33–0.6 period, 1–12
> rounds) was tried and rejected: no gain on real phrases, and on synthetic vowels under vibrato
> its sharper peaks made the 32-pole fit swing (a slice fell to ×0.96 where ×1.35 was wanted).
> Cost: pop preset ~41× → 36× realtime native.
>
> **`g7g-low-latency`:** Pro 11's Low Latency Mode (2.3 ms there). Centinel's cycle splice needs
> a pitch period of room, so its floor is ~1 period: the band centres on 1 period + 8 samples,
> 1.25 periods wide. Measured voiced delay (median): 23.1–23.8 ms normal → 3.5–4.8 ms on the
> stimuli and 4.6–4.7 ms on two real phrases. Held notes land identically (A3 +30¢: −0.05¢ mean
> either way); vibrato is corrected less (Retune 20 leaves ×0.92 vs ×0.71) because the pitch read
> is ~7 ms behind the audio. Extrapolating along the pitch velocity matched the vibrato amplitude
> but tracked normal mode's pitch curve worse on real phrases (RMS 9.3 vs 5.9¢), so it isn't
> used. Normal mode is bit-exact (24 native renders, goldens).
>
> **`g7k-formant-mud`:** chasing the downward-shift stall turned up an audible defect instead:
> every formant move added mud under the fundamental — +15.8 dB (−8 st) / +12.0 dB (+8 st) of
> energy below 0.8·f0 relative to the H1 band on the Pro 11 test vocal, on 95 % of loud slices;
> Pro 11's Throat 180 adds −0.5 dB. Statically the whiten/shape pair doesn't lift there (numpy
> replica of the fits); freezing the coefficients removed it entirely. Cause: a formant move
> makes the two fits differ, so their combined gain at H1 is no longer exactly 1, and the
> fit-to-fit wobble of 1024-sample analyses (window phase vs the glottal cycle, 48 poles) became
> ±0.5 % AM of H1 — spray under f0. `g7h`'s 512 → 256 hop and 28 → 2 ms glide exposed it. Ruled
> out: Levinson failures (none), the integer lifter, pre/de-emphasis, a hard clamp below f0,
> filling the envelope below f0 (worse), a per-hop linear ramp alone (no change). Fix: average
> the log envelope over 20 ms before the fits (rate warp untouched, so preserve still tracks
> vibrato: real-phrase ±4 st and Formant +6 within 0.01 of before), plus the linear ramp. Now
> +4.7 / +2.6 dB; spec `formant_moves_add_no_mud_under_the_fundamental` (the old filter: −21 dB
> re H1 under f0 on a /u/ with vibrato, now −34). The stall itself is a different shape of move:
> on fundamental-heavy low vowels Pro 11 keeps H1–H3 and tilts H4+, Centinel pulls F1 and cuts
> H2; anchoring the low harmonics (identity under 1.5–3·f0) lost the overall move (×0.83 vs
> Pro's ×0.64) and was dropped. Gap where Pro moves and Centinel doesn't: 11 → 16 of 100 slices;
> median move unchanged (×0.662 vs ×0.642). About half the remaining stalls are high notes
> (f0 370–445 Hz) where Pro stalls too (harmonics too sparse to show a formant).
>
> **`g7j-note-bypass`:** Pro 11's per-note Bypass. Bypassed pitch classes join the scale's
> candidate set; picking one sets the correction to zero (target = sung pitch), so a note leaves
> and rejoins correction along the same Retune one-pole. Specs: A3 +30¢ with A bypassed comes out
> −0.00¢ from where it was sung while C#4 −20¢ still lands (+0.43¢); A# bypassed (off the A major
> scale) keeps A#3 −20¢ where sung (unbypassed it's pulled to A3); after a bypassed A3, a glide to
> C#4 lands at −0.01¢ (worst 0.11¢). On the Pro 11 test vocal (chromatic, Retune 0) bypassing A
> and B leaves those frames 17.8¢ off-grid median (dry 18.8¢, corrected 2.3¢) while every other
> note stays at 4.1¢. Empty bypass is the old code path: goldens bit-exact.

## Strategy (locked in)

**[US5973252A](https://patents.google.com/patent/US5973252A/en) is expired** (term ended ~2018; public domain). Implement the preferred embodiment as closely as the text allows — not Autotalent/Lent as a stand-in.

**Modern AT on this fixture is `output_goal.wav`.** Patent = engine they still run (E/H → rate + ±1 cycle + Decay). Everything the goal does that the 1997 text does not name (Humanize, Flex, leave, formant preserve) is post-patent product. A/B wet↔goal on a named window. ¢ scorecard is after, not the target.

**Classify first** (`R* = hz(want)/hz(Cycle_period)`): core miss (period / `spliceRate=1` / fail-re-detect) vs product miss (knob feel) vs don't-care (¢ the goal also has). Prefer a predicate already in the file. One change, re-A/B that window, revert if it didn't move.

**Order of work:**

1. **Patent-faithful core first** — detection mode (8:1 DS + \(E/H\) search) → correction mode (narrow-band recursive \(E/H\), quadratic period) → rate convert + ±1 `Cycle_period` insert/delete. Fail → re-detect **without** dropping the resampler to identity.
2. **Then refine past the patent** — Retune Speed is Decay. Humanize / Flex / Nat Vib / sticky sit **on top** of a continuous corrector. Do not mix them in to hide a `rate=1` gulp.
3. **PSOLA / Fairbanks / PV** are fallbacks (`CYCLE_SPLICE=false`), not the AT-matching reference. Pop formant is LPC preserve after splice (`g4a-env`). Do not gut Lent-adjacent code until a later cleanup audit (see G4).

See also [`centinel-paradigm.canvas.tsx`](/Users/nate/.cursor/projects/Users-nate-Documents-development-website-ain-actuallyitsnathaniel-audio/canvases/centinel-paradigm.canvas.tsx).

## Open items ledger (for the next plan)

### G1 / patent E/H period track — **closed** (`g1l-oct`)
- [x] Recursive \(E/H\) detect (8:1 DS, vocal-band best trough + octave check)
- [x] Correction-mode narrow lag window (N=8), refine every 5 samples
- [x] `EH_LIVE` + `EH_DRIVE`: splice Cycle_period = `_periodSamp`
- [x] Decay = Retune Speed across notes on splice
- [x] E/H owns notes; `yinPitch` deleted
- [x] `process()` sets `_inphincTgt = 1/periodSamp` when tracking (0¢ vs period). The old “never write `_inphincTgt`” rule was for the YIN-babysitter era (p1a–e); it does not apply now.
- [x] Product pitch-law stripped so the core could be judged alone
- [x] ~14s beats AT without Flex taper (54% vs 47%)
- [x] ~20s mix actually opens (g3c re-arm). Isolated hop identity on 20s E→F# closed in `g6f-hop` (drop `_inRun` from g6c hold; bounce wet≈dry 0% on `loose-20s`).
- [x] Patent octave check (DS 2L/4L) + notes follow period. YIN-era `octaveLock`/`MAX_JUMP` was shifting a correct C#4 period back up (`R*=2`) — that was the 279ms 20.76s C#5 run.

Freeze this core. Do **not** open another detector/slew/ε cut unless a listen shows the *period* is wrong.

### G2 — Cycle insert/delete
- [x] Rate-convert + ±1 cycle (formant-off, `CYCLE_SPLICE`)
- [x] Pop default `formant: 0.85` — LPC post **parked** in `g2f` (chewed on transitions); unparked `g4a-env`
- [x] **Seam** (`g2a-seam`) — patent ±1 `Cycle_period` per sample (was up to 8 hard jumps) + short equal-power blend on the jump.
- [x] **One path** (`g2e-wire`) — splice output *is* the signal. `rate=1` ≡ dry (same N2 tap). No parallel latency-dry×shifted-wet (cold-start double pitch). Mix knob is the only blend.
- [x] **Untracked** (`g2g-untrk`) — consonant / smear: rate=1, keep sticky. No last-lock retune.
- [x] **Body vs room** (`g2h-body`) — analysis HP + 2L preference so reflection delays don't own `Cycle_period`. Splice still reads the wet take (not a dereverb).
- [x] **Join align** (`g2i-join`) — ±1 cycle, phase-aligned to the current tap.
- [x] **Seam no-overlap** (`g6a-join`) — don't start another ±cycle until the current join fade finishes; raised-cosine mix. Overlapping xfades were warbling note runs. ¢ unchanged vs g5b (not the pass bar).
- [x] **Run land** (`g6b-land`) — commit-fast 8ms after a hold (keeps ~20s). Previous note < 160ms → 16ms land, not 8ms Cher on every hop. Skip-entirely (220ms) cost ~2pts ≤15; soften instead.
- [x] **Period hold** (`g6c-pe`) — mid-run E/H miss re-detects without dropping rate to 1 (24ms). Period slews on a run. Identity-flash at hops was the leftover warble.
- [x] **Hop land vs Cher** (`g6d-hop`) — commit-fast is a fraction of Retune Speed (pop isolated 14ms / run 17ms), not a hard 8ms on every held-note hop. That 8ms was the robotic pop transition.
- [x] **Phrase edges** (`g6e-edge`) — g6c period-hold does not run on cold start or while RMS is falling. Commit-fast skipped during cold start. Holding lock into the tail was the weirder hard stop.
- [x] **Isolated hop hold** (`g6f` → `g6g` → **reverted**) — period-hold on every land was rough + CPU. Replaced by `g6h`/`g6i`.
- [x] **Hop-land rate** (`g6h-hoprate`) — keep last R* in *state* through re-detect.
- [x] **Hop-land no-join/clamp** (`g6i`→`g6k`) — **reverted in `g6l`**. `rate≠1` + hard clamp + no joins jittered the read pointer every sample at the rail → thin lands / cutouts.
- [x] **Cutout fix** (`g6l-cutfix`) — `!trackOk` → splice `rate=1` again (continuous N2 tap). R* still held in state for re-acquire. No hop-land delay clamp.
- [x] **Envelope post** (`g4a-env`) — LPC preserve after splice; settled `|R*|` + voiced only. Knob is amount. IIR stays warm at amt=0.
- [x] **LPC level + gate** (`g4b-lpc`) — formant=100% was 0↔1 snaps (12ms xfade on an 8¢ chatter) plus all-pole drain (no gain match). Hysteresis + 40ms xfade + RMS match to splice.
- [x] **LPC latch** (`g4c-lpc`) — stay open through the park (8¢ off was every land). Failed hop kept last poles (identity flash). Slower k/gain, hop 512. Nathaniel: formant 100% better. LPC frozen.
- [x] **`g7c-formant` (Rust; the JS keeps g4c):** g4c didn't preserve — measured on a synthetic
  /a/ at +4 st the formants moved ×1.39 with Formant 1 (×1.25 with it off). Its fixed 30-sample
  lifter smoothed at ~1.5 kHz, erasing F1/F2, and the wet envelope was fit separately from audio
  with different harmonics; the f32 chain also failed Levinson on most hops at higher orders.
  Now: f64 real FFT; lifter 0.6 × pitch period (24–120); envelope floored 60 dB under its peak;
  LPC order 32; the wet envelope is **the dry one warped by the hop's mean splice rate**, so both
  filters come from one envelope (rate 1 → identity); FIR-lattice whiten → IIR-lattice shape,
  reflection coefficients interpolated by Formant amount (always stable, no dry/wet crossfade).
  ±4 st: formants at ×1.007 / ×1.004. 5 FFTs per hop instead of 8 and no per-sample polynomial
  rebuilds: 10.9× → 19.8× realtime in Chrome.
- [x] Optional formant *shift* (raise/lower independently) — `g7i` (Formant, semitones)

### G3 — Sticky / DC finish (on G1 core, not the old YIN stack)
- [x] **Minimal sticky** (`g3b-hyst`) — keep committed note until live is closer by 0.4 st, same-side only. No orphan, no ownedSustain, no Flex/Humanize.
- [x] Disagree dump: 6.4% was **not** 40¢ wobble. 24 frames / 279ms at 20.76s were octave (wet C#5, dry+AT C#4) — closed in `g1l-oct`. Leftover is 12ms 50¢-line neighbor ticks. Do **not** chase those with orphan / Flex / ownedSustain.
- [x] **Splice re-arm** (`g3c-rearm`) — pop formant is 0.85 (LPC was parked). The old `!formantOn` splice-ready gate never fired, so every post-gap re-arm sat on `rate=1` until `ONSET_UNITY_MAX_MS` (~260ms). That was the 20s dry-through (g2i wet≈dry 61%). Exit unity at 18ms whenever splice owns the path; seed R* from committed want; do not pin want to `lockedDet` on splice.
- [x] **Product knobs** (`g3d-knobs`) — Humanize (Decay stretch on-center), Flex island (0 = always pull), Nat Vib wired, DC finish (stationary loose park). Scoop-toward past-mid sticky flip. No orphan / midzone / hold clocks. Nat Vib at knob=0 was a no-op until `g5a-vib`.
- [x] **Commit-fast land** (`g3e-land`) — 40ms @ 8ms after sticky flip so the new note lands. Global ≤15 **beats AT** (54.2% vs 53.6%). ~20s 44% vs 46% — leave the last 2 pts. Do not chase with orphan.

### G5 — Product ear-pass (one knob at a time)
- [x] **Nat Vib leave at 0** (`g5a-vib` → `g5b-vib`) — pop `vibrato: 0` means leave. g5a re-added residual onto `wantTgt`; Decay/Humanize low-passed it (lagged ~10s park). g5b rides the residual **after** Decay. ¢ is not the pass bar.
- [x] **Leave through scoops** (`g5c-scoop`) — **reverted** (`g5c-rev`). vs-goal 20s gulp was `rate=1`, not muted leave. Ungating residual loosened parks (≤15 44.9%, loose 13) without filling the identity hole.
- [ ] **Humanize** — ear-pass on long parks (already stretches Decay on-center). Ask first; one knob.
- [ ] **Flex island** — ear-pass (0 = always pull / pop). Ask first.

### G4 — Formant post / stay away
- [x] Do not merge Smuts phase vocoder into live Centinel
- [x] **LPC preserve** (`g4a-env` → `g4c-lpc`) — after splice, settled `|R*|` only. Not a second shifter. g4c latches through parks and keeps last poles so amt=1 doesn't snap/fade. Ear: better at 100%. Frozen.
- [x] **`g7c-formant` (Rust; the JS keeps g4c):** g4c didn't preserve — measured on a synthetic
  /a/ at +4 st the formants moved ×1.39 with Formant 1 (×1.25 with it off). Its fixed 30-sample
  lifter smoothed at ~1.5 kHz, erasing F1/F2, and the wet envelope was fit separately from audio
  with different harmonics; the f32 chain also failed Levinson on most hops at higher orders.
  Now: f64 real FFT; lifter 0.6 × pitch period (24–120); envelope floored 60 dB under its peak;
  LPC order 32; the wet envelope is **the dry one warped by the hop's mean splice rate**, so both
  filters come from one envelope (rate 1 → identity); FIR-lattice whiten → IIR-lattice shape,
  reflection coefficients interpolated by Formant amount (always stable, no dry/wet crossfade).
  ±4 st: formants at ×1.007 / ×1.004. 5 FFTs per hop instead of 8 and no per-sample polynomial
  rebuilds: 10.9× → 19.8× realtime in Chrome.
- [x] Optional formant *shift* (`1/R` pole warp / throat) — `g7i` (Formant, semitones)
- [ ] **Later — Lent-adjacent cleanup audit:** do **not** gut Fairbanks/PSOLA now.
  Pop/AT path already demoted them (`CYCLE_SPLICE`). Revisit whether Fairbanks
  fallback and period-PSOLA can be slimmed once 14s/20s ears are done.

## Current scorecard (`g6e-edge`; hop freeze `g6d-hop`)

| Metric | g6e | g6d | Goal |
|---|---|---|---|
| ≤15¢ of scale | **54.2%** | 54.6% | 53.6% |
| loose holds (15–35¢ ≥80ms) | **0** | 0 | 2 |
| clicks wet/dry | 20 / 21 | 19 / 21 | — |

Phrase-edge hold off. ¢ ~g6d. Ears on cold starts / hard stops — I did not audition.

Flags: `CYCLE_SPLICE=true`, `EH_LIVE=true`, `EH_DRIVE=true`.

## Item 1 — G1 closed

| Path | Status |
|---|---|
| `EH_LIVE` / `EH_DRIVE` | ON |
| E/H sole acquire | ON — `yinPitch` deleted |
| `inphinc` from E/H | ON — `1/periodSamp` in `process()` |
| Product pitch-law | G3 knobs live; Nat Vib after Decay (`g5b`). Splice seam (`g6a`) + run land (`g6b`). Orphan parked |

`npm run centinel:eh-validate` → `.tmp_centinel/eh-validate.json`

---

## Sources (read in full)

| # | Source | What it actually is |
|---|---|---|
| 1 | [US5973252A](https://patents.google.com/patent/US5973252A/en) — Hildebrand, filed 1997, issued 1999 | **The Auto-Tune patent.** Autocorrelation pitch lock + period-accurate resampling with **whole-cycle insert/delete**. |
| 2 | [Walter Smuts — Pitch Correction of Digital Audio (UCT, 2018)](https://www.waltersmuts.com/Walter%20Smuts%20-%20Pitch%20Correction%20of%20Digital%20Audio.pdf) | Student thesis. Surveys Auto-Tune / Autotalent; implements own ZCR/autocorr + OLA/PV. |
| 3 | [Valhalla DSP — Auto-Tune, autocorrelation, and seismic analysis](https://valhalladsp.com/2009/05/21/auto-tune-autocorrelation-and-seismic-analysis/) (2009 + **2016 Hildebrand email**) | Autotalent-era narrative mis-attributed Lent/PSOLA to Auto-Tune; Hildebrand clarifies. |

**Naming trap:** Smuts PDF ≠ Autotalent source. Centinel Fairbanks was Autotalent-lineage; patent corrector is cycle splice.

---

## What the Auto-Tune patent specifies

### Pitch detection — continuous autocorrelation

\[
E_i(L) = E_{i-1}(L) + x_i^2 - x_{i-2L}^2,\quad
H_i(L) = H_{i-1}(L) + x_i x_{i-L} - x_{i-L} x_{i-2L}
\]
\[
E_i(L) - 2H_i(L) \le \varepsilon\, E_i(L)
\]

**Detection mode:** anti-alias + 8:1 DS; search \(L\in[2,110]\); octave check; seed N=8 full-rate window.  
**Correction mode:** update E/H every sample in narrow band; refine ~every 5 samples; fail → re-detect.

### Pitch correction — rate convert + ±1 cycle

`Resample_Raw_Rate = Cycle_period / desired_Cycle_period`, smoothed by `Decay`. Advance output pointer by rate; on overrun/underrun ± exactly one `Cycle_period`. Explicitly rejects FFT OLA and Lent.

### Centinel map (p1)

| Layer | Patent | Centinel now |
|---|---|---|
| Detect | Recursive E/H, 8× DS | **E/H owns notes** (`g1l-oct`); analysis HP + 2L body (`g2h`) |
| Period | Continuous correction track | `_periodSamp`; `inphinc = 1/periodSamp` |
| Corrector | Rate + ±1 cycle | `CYCLE_SPLICE` (one path; `rate=1` ≡ dry; ±pe aligned `g2i`) |
| Formant | Rejected Lent | LPC preserve after splice, settled `|R*|` only (`g4a-env`) |
| Softness | Decay | Retune Speed |
| Product | — | G3 knobs + G5 Nat Vib leave at 0 (`g5b`). Orphan parked |

---

## Credits

- Hildebrand — [US5973252A](https://patents.google.com/patent/US5973252A/en)
- Costello / Hildebrand — [Valhalla 2009/2016](https://valhalladsp.com/2009/05/21/auto-tune-autocorrelation-and-seismic-analysis/)
- Smuts — [Pitch Correction of Digital Audio](https://www.waltersmuts.com/Walter%20Smuts%20-%20Pitch%20Correction%20of%20Digital%20Audio.pdf)
- Live — `dsp/crates/ain-centinel` (the JS `centinel-processor.js` is retired)
