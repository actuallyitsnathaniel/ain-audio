//! Centinel: monophonic pitch corrector — a port of `src/daw/worklets/centinel-processor.js`
//! (build `2026-09-15g6l-cutfix`), **live path only**.
//!
//! Step one of the plan agreed for centinel: the same sound in Rust, so the JS's ear-tuned
//! behaviour (and its Auto-Tune scorecard) carries over, and the speed question is answered on its
//! own. Precision refinements follow as separate, audible PRs.
//!
//! - **Detection** (US5973252A, expired): analysis HP → anti-alias + 8:1 decimation → recursive
//!   `E(L)`, `H(L)` over `L ∈ [2,110]`, best trough of `E − 2H ≤ εE` with an octave check. Then
//!   **correction mode**: an 8-lag window updated every sample, refined every 5 (quadratic
//!   period), re-detect on failure.
//! - **Correction**: the input delay line read at a rate-converted pointer, ± one cycle when the
//!   delay leaves its window (raised-cosine seam, one join at a time). `rate = 1` is the dry tap.
//! - **Note law**: sticky nearest scale/MIDI note, Retune Speed as the patent's Decay, Humanize,
//!   Flex, Natural Vibrato after Decay, and the JS's timing rules (cold start, onset unity,
//!   commit-fast, edge-quiet, hop-land).
//! - **Formant**: cepstrally smoothed LPC envelope of the dry input copied onto the splice
//!   (whiten by the wet envelope, shape by the dry one), gated to settled corrections.
//!
//! Faithful to the JS, numerics included: `f64` arithmetic with `f32` storage wherever the JS
//! stores into a `Float32Array`, JS rounding (`Math.round`, V8's `Math.hypot`), and JS's
//! out-of-range typed-array reads (a fractional index reads `undefined` → NaN; see
//! [`Centinel`]'s notes on two places that matter). The PSOLA/Fairbanks path is not ported: the JS
//! hard-wires `CYCLE_SPLICE = true`, so it never runs. Neither is the offline `ehValidate`
//! telemetry.
//!
//! The port was lockstep-verified bit-exact against the JS (Dec 2026, #53). Since then the
//! refinements (g7a–g7c) and the JS's retirement (plan 2.6) made this the only implementation:
//! it's judged by `tests/precision.rs`, not by parity.

// JS-faithful NaN guards: `!(x > y)` is true for NaN, which `x <= y` is not.
#![allow(clippy::neg_cmp_op_on_partial_ord, clippy::manual_clamp)]

use ain_dsp_core::m;
use ain_spectral::{Complex64, RealFft};
use core::f64::consts::{LN_2, LN_10, PI};

pub const N: usize = 2048;
pub const N2: usize = N >> 1;
pub const VIZ_BINS: usize = 96;
/// Most MIDI-follow notes kept.
pub const MAX_MIDI_NOTES: usize = 128;
/// Most custom scale pitch classes kept.
pub const MAX_CUSTOM_PCS: usize = 24;

const DETECT_EVERY: usize = N / 8;
const EH_DS: usize = 8;
const EH_LMIN: usize = 2;
const EH_LMAX: usize = 110;
const EH_TRACK_N: usize = 8;
/// Voicing (fricative) gate. Sibilants and other unvoiced consonants carry almost no energy
/// below ~1.5 kHz; vowels and voiced consonants carry most of theirs there. The low-band share of
/// the (HP'd) input, smoothed over ~5 ms, decides it, with hysteresis. Unvoiced audio is passed
/// through untouched — no retune, no formant filter — the way Auto-Tune treats consonants.
const VOICE_LP_HZ: f64 = 1500.0;
const VOICE_SMOOTH_MS: f64 = 5.0;
const VOICE_OFF: f64 = 0.2;
const VOICE_ON: f64 = 0.35;
/// The smoothed share lags the audio by about this much, so the read side looks this far ahead.
const VOICE_LOOK: usize = 220;
const VOICE_GATE_MS: f64 = 3.0;
const VOICE_SNAP: f64 = 5e-4;
/// Low Latency: the splice band centres on `LL_PERIODS` × period + `LL_PAD` samples, smoothed over
/// `LL_SMOOTH_MS`, never under `LL_MIN` or over `N2`, and is `LL_WIDTH` periods wide (a splice
/// drifts one period, then joins back by one — normal mode's ±1 period is slack it doesn't need).
/// Its floor, 0.375 periods, keeps the 0.35 a pitch-up join needs behind the write head.
/// Soprano A4 → ~3 ms, tenor A3 → ~5 ms, baritone A2 → ~10 ms (`N2` is 23 ms at 44.1 kHz).
const LL_PERIODS: f64 = 1.0;
const LL_WIDTH: f64 = 1.25;
const LL_PAD: f64 = 8.0;
const LL_MIN: f64 = 24.0;
const LL_SMOOTH_MS: f64 = 10.0;
/// Outside its band with no voiced join allowed (consonant, silence), the splice delay slides
/// toward the band at up to this rate (5% speed: ~85 ¢ on noise, inaudible), so a note that
/// starts after a pause starts at low latency.
const LL_UNVOICED_SLIDE: f64 = 0.05;
/// The dry tap (Mix < 100 %, bypass) follows the centre at ≤ this rate (0.2 %: ~3.5 ¢).
const LL_DRY_SLEW: f64 = 0.002;
/// Retune, fitted to Auto-Tune Pro 11 renders (docs/CENTINEL-vs-SOURCES.md, g7d): the
/// correction — scale note minus measured pitch, semitones — through a one-pole low-pass with
/// τ = `RETUNE_TAU_PER_MS` × Retune Speed (Retune 20 → 33 ms, 50 → 84 ms, 0 → instant). Vibrato
/// faster than τ passes partly, drift is corrected, exactly as Pro 11 does it.
const RETUNE_TAU_PER_MS: f64 = 1.68;
/// Humanize stretches τ on *steady* sustains (pitch moving slower than this, st/s) by up to
/// 1 + `HUMANIZE_TAU_GAIN` × Humanize; a note with vibrato isn't a sustain.
const HUMANIZE_STEADY_VEL: f64 = 2.25;
const HUMANIZE_TAU_GAIN: f64 = 2.5;
/// The tracked period describes audio ~this many samples newer than the sample it's stored at
/// (the analysis window's centre), so the retune reads it this far ahead of the splice.
const READ_LOOK: usize = 512;
/// Flex-Tune window (Pro 11, measured at 0/20/50/100): a note within `FLEX_INNER` × W of its scale
/// note is fully corrected, beyond W it's left alone, linear between; W = `FLEX_W0` × (1 − f)²
/// cents, f = Flex/100 (Flex 50 → W 50¢; 20 → 128¢, i.e. everything; 100 → nothing).
const FLEX_W0: f64 = 200.0;
const FLEX_INNER: f64 = 0.4;
/// Natural Vibrato: a gain on the *sung* vibrato (pitch minus its ~150 ms centre), before the
/// retune filter; re-centres on note changes. Calibrated on Pro 11 renders (C#4, ±25/±40 ¢,
/// Retune 20): its knob is lopsided — +12 deepens the vibrato ×2.11, −12 only to ×0.92
/// (`NAT_VIB_DB_PER_UNIT_UP` / `_DOWN` dB per knob unit), 0 = untouched.
const NAT_VIB_CENTER_MS: f64 = 150.0;
const NAT_VIB_DB_PER_UNIT_UP: f64 = 6.49 / 12.0;
const NAT_VIB_DB_PER_UNIT_DOWN: f64 = 0.72 / 12.0;

/// Natural Vibrato knob (±12, Pro 11 units) → gain on the sung vibrato.
fn nat_vib_gain(v: f64) -> f64 {
    let v = js_max(-12.0, js_min(12.0, v));
    let db = if v >= 0.0 {
        v * NAT_VIB_DB_PER_UNIT_UP
    } else {
        v * NAT_VIB_DB_PER_UNIT_DOWN
    };
    m::pow(10.0, db / 20.0)
}
const EH_REFINE_EVERY: u32 = 5;
const EH_EPS_TIGHT: f64 = 0.1;
const EH_EPS_LOOSE: f64 = 0.4;
const EH_DS_BUF: usize = 256;
const EH_MAX_REL_STEP: f64 = 0.18;
const EH_FAIL_NEED: u32 = 2;
const EH_RUN_HOLD_MS: f64 = 24.0;
const EH_RUN_PE_TAU_MS: f64 = 6.0;
/// 48 poles (was 32): a downward formant shift piles the envelope's detail into the bottom kHz,
/// where 32 evenly spread poles were too coarse — on a real vocal −4 st reached 66 % of the move
/// (93 % now) and more slices stalled.
const LPC_P: usize = 48;
const CEP_N: usize = 1024;
/// Cepstral lifter, in quefrency samples, as a fraction of the pitch period (kept below the
/// period so harmonics don't leak into the envelope), clamped. 30 fixed was ~1.5 kHz resolution:
/// F1 and F2 vanished and only the tilt was kept.
const CEP_LIFT_FRAC: f64 = 0.6;
const CEP_LIFT_MIN: usize = 24;
const CEP_LIFT_MAX: usize = 120;
const CEP_LIFT_UNPITCHED: usize = 40;
const ENV_RANGE_DB: f64 = 60.0;
/// Refit the envelope pair every 256 samples and glide the coefficients over 2 ms: under vibrato
/// the splice rate keeps moving, and the old 512 / 28 ms trailed it, so preserve wobbled (±13 %)
/// with the vibrato.
const LPC_HOP: u32 = 256;
const LPC_PRE: f64 = 0.97;
const LPC_KMAX: f64 = 0.995;
const FORMANT_SHIFT_MIN_CENTS: f64 = 8.0;
const FORMANT_XFADE_MS: f64 = 40.0;
const FORMANT_LIVE_HOLD_MS: f64 = 40.0;
const LPC_GAIN_TAU_MS: f64 = 28.0;
/// Time constant of the hop-to-hop average of the formant envelope estimate.
const LPC_ENV_TAU_MS: f64 = 20.0;
const F_MIN_DEFAULT: f64 = 110.0;
const F_MAX_DEFAULT: f64 = 700.0;
const AREF: f64 = 440.0;
const MIDI_LO: f64 = 36.0;
const MIDI_HI: f64 = 84.0;
const VIZ_EVERY: u32 = 2;
/// Agreeing detections (≤1.5 semitones apart) before a note arms: one stray onset detection
/// used to commit a wrong note, which the Retune glide then dragged audibly into place.
const STABLE_NEED: i32 = 2;
/// The ratio only corrects audio whose measured pitch (plus Transpose) is within this of the
/// target. Further
/// apart is a leap still in flight (the target leads the audio) or a stray period lock — either
/// way, bending that audio by the full gap is wrong, so it plays as sung until they meet.
const CORR_MAX_SEMI: f64 = 2.0;
const MAX_JUMP_SEMI: f64 = 7.0;
const STICKY_HYST_SEMI: f64 = 0.4;
const FACT_MIN: f64 = 0.5;
const FACT_MAX: f64 = 2.0;
const RMS_GATE: f64 = 0.01;
const UNVOICED_DROP: i32 = 40;
const EDGE_QUIET_MS: f64 = 45.0;
const RETARGET_RAW_VEL_ST_S: f64 = 2.2;
const ONSET_SPLICE_MS: f64 = 18.0;
const ONSET_UNITY_MAX_MS: f64 = 260.0;
const COLD_START_MS: f64 = 400.0;
const HUMANIZE_SUSTAIN_MS: f64 = 100.0;
const HUMANIZE_RAMP_MS: f64 = 120.0;
const COMMIT_FAST_MS: f64 = 40.0;
const COMMIT_FAST_RUN_MS: f64 = 160.0;

/// Scale presets (`config.scale`). `Custom` uses `set_custom_pcs`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Scale {
    Major,
    Minor,
    Dorian,
    Chromatic,
    Custom,
}

impl Scale {
    /// ABI index: 0 major, 1 minor, 2 dorian, 3 chromatic, 4 custom (else major, like the JS's
    /// `SCALE_PCS[scale] || major`).
    pub fn from_index(i: u32) -> Self {
        match i {
            1 => Scale::Minor,
            2 => Scale::Dorian,
            3 => Scale::Chromatic,
            4 => Scale::Custom,
            _ => Scale::Major,
        }
    }
    fn pcs(self) -> &'static [f64] {
        match self {
            Scale::Minor => &[0.0, 2.0, 3.0, 5.0, 7.0, 8.0, 10.0],
            Scale::Dorian => &[0.0, 2.0, 3.0, 5.0, 7.0, 9.0, 10.0],
            Scale::Chromatic => &[0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0, 11.0],
            _ => &DEFAULT_CUSTOM,
        }
    }
}

const DEFAULT_CUSTOM: [f64; 7] = [0.0, 2.0, 4.0, 5.0, 7.0, 9.0, 11.0];

/// Input type → E/H search band (Hz); mirrors fx-devices `CENTINEL_INPUT_HZ`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum InputType {
    Soprano,
    AltoTenor,
    LowMale,
    Instrument,
    BassInst,
}

impl InputType {
    /// ABI index: 0 soprano, 1 alto/tenor, 2 low male, 3 instrument, 4 bass instrument.
    pub fn from_index(i: u32) -> Option<Self> {
        Some(match i {
            0 => InputType::Soprano,
            1 => InputType::AltoTenor,
            2 => InputType::LowMale,
            3 => InputType::Instrument,
            4 => InputType::BassInst,
            _ => return None,
        })
    }
    fn band(self) -> (f64, f64) {
        match self {
            InputType::Soprano => (200.0, 1200.0),
            InputType::AltoTenor => (110.0, 700.0),
            InputType::LowMale => (70.0, 380.0),
            InputType::Instrument => (80.0, 1000.0),
            InputType::BassInst => (45.0, 250.0),
        }
    }
}

/// AudioParams, in the JS processor's descriptor order.
#[derive(Clone, Copy, Debug)]
pub struct Params {
    pub mix: f32,
    pub amount: f32,
    pub speed: f32,
    pub flex: f32,
    pub humanize: f32,
    pub vibrato: f32,
    pub tracking: f32,
    /// Preserve (Pro 11's Formant switch), 0–1: how far the corrected voice keeps the dry one's
    /// spectral envelope (formants) instead of letting it ride the pitch.
    pub preserve: f32,
    pub transpose: f32,
    /// Formant shift, semitones (−12…+12, 0 = natural): formants move by 2^(st/12), whatever
    /// Preserve is set to (Pro 11's Throat Length, in musical units).
    pub formant: f32,
    /// Detune: the A the scale is tuned to, Hz (Pro 11: 415.3–466.2, ±100 ¢ around 440).
    pub detune: f32,
    /// Low Latency (0 / 1): the splice centres on ~1.35 pitch periods instead of `N2` (Pro 11's
    /// Low Latency Mode, a Settings toggle there).
    pub low_latency: f32,
}

impl Params {
    pub const COUNT: usize = 12;
    pub fn from_slice(p: &[f32]) -> Self {
        Self {
            mix: p[0],
            amount: p[1],
            speed: p[2],
            flex: p[3],
            humanize: p[4],
            vibrato: p[5],
            tracking: p[6],
            preserve: p[7],
            transpose: p[8],
            formant: p[9],
            detune: p[10],
            low_latency: p[11],
        }
    }
}

impl Default for Params {
    /// The worklet shim's descriptor defaults (Pro 11's: Retune 20, Tracking 50).
    fn default() -> Self {
        Self {
            mix: 1.0,
            amount: 1.0,
            speed: 20.0,
            flex: 0.0,
            humanize: 0.0,
            vibrato: 0.0,
            tracking: 50.0,
            preserve: 0.0,
            transpose: 0.0,
            formant: 0.0,
            detune: 440.0,
            low_latency: 0.0,
        }
    }
}

// ───────────────────────────── JS helpers ─────────────────────────────

#[inline]
fn wrap_idx(at: i64, n: usize) -> usize {
    at.rem_euclid(n as i64) as usize
}

/// A typed-array read at a JS number index: `((at % n) + n) % n`. A fractional index reads
/// `undefined`, which is NaN in arithmetic — reproduced (see `Centinel` notes).
#[inline]
fn js_read(buf: &[f32], at: f64) -> f64 {
    if at != m::floor(at) {
        return f64::NAN;
    }
    buf[wrap_idx(at as i64, buf.len())] as f64
}

#[inline]
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b {
        a
    } else {
        b
    }
}

#[inline]
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b {
        a
    } else {
        b
    }
}

#[inline]
fn js_sign(x: f64) -> f64 {
    if x > 0.0 {
        1.0
    } else if x < 0.0 {
        -1.0
    } else {
        x
    }
}

/// `x | 0` for the small, finite values it's used on here.
#[inline]
fn js_trunc_i32(x: f64) -> f64 {
    if !x.is_finite() {
        return 0.0;
    }
    (x as i64 as i32) as f64
}

#[inline]
fn hz_to_midi(hz: f64) -> f64 {
    69.0 + (12.0 * m::log(hz / AREF)) / LN_2
}

#[inline]
fn midi_to_hz(midi: f64) -> f64 {
    AREF * m::pow(2.0, (midi - 69.0) / 12.0)
}

#[inline]
fn midi_to_norm(midi: f64) -> f64 {
    js_max(0.0, js_min(1.0, (midi - MIDI_LO) / (MIDI_HI - MIDI_LO)))
}

/// Flex-Tune: how much of a note's error is corrected, by its distance from the scale note.
fn flex_window(abs_cents: f64, flex: f64) -> f64 {
    let u = 1.0 - js_max(0.0, js_min(100.0, flex)) / 100.0;
    let w = FLEX_W0 * u * u;
    let inner = FLEX_INNER * w;
    if abs_cents <= inner {
        1.0
    } else if abs_cents >= w {
        0.0
    } else {
        (w - abs_cents) / (w - inner)
    }
}

fn nearest_midi_note(det: f64, notes: &[f64]) -> f64 {
    let mut best = det;
    let mut best_abs = f64::INFINITY;
    for &n in notes {
        let mm = n + 12.0 * m::js_round((det - n) / 12.0);
        let a = (mm - det).abs();
        if a < best_abs {
            best_abs = a;
            best = mm;
        }
    }
    best
}

/// Formant shift (semitones) → envelope scale: 2^(st/12), exactly 1 at 0.
///
/// History: this was Pro 11's Throat Length (50–180) on a curve fitted to Pro 11 bounces of
/// *synthetic* vowels (`g7e`, 50 ×1.35 … 180 ×0.94). On a real vocal Pro 11 moves far more
/// (50 ×1.41, 180 ×0.63), so the fitted curve was timid; the knob is now musical units at full
/// strength (`g7i`), ±12 st — Pro 11's 50 / 180 land near +6 / −8 st.
fn formant_factor(st: f64) -> f64 {
    if st == 0.0 {
        1.0
    } else {
        m::pow(2.0, st / 12.0)
    }
}

fn nearest_scale_midi(midi: f64, key: f64, pcs: &[f64]) -> f64 {
    let pc = ((midi % 12.0) + 12.0) % 12.0;
    let rel = (pc - key + 12.0) % 12.0;
    let mut best = 0.0;
    let mut best_abs = f64::INFINITY;
    for &p in pcs {
        let mut d = p - rel;
        if d > 6.0 {
            d -= 12.0;
        }
        if d < -6.0 {
            d += 12.0;
        }
        let a = d.abs();
        if a < best_abs {
            best_abs = a;
            best = d;
        }
    }
    midi + best
}

/// [`nearest_scale_midi`] over the scale notes *and* the bypassed ones (`bypass[pc]`, relative to
/// the key like the scale): the nearest pitch, and whether that note is bypassed. A tie goes to
/// the scale note.
fn nearest_scale_pick(midi: f64, key: f64, pcs: &[f64], bypass: &[bool; 12]) -> (f64, bool) {
    let pc = ((midi % 12.0) + 12.0) % 12.0;
    let rel = (pc - key + 12.0) % 12.0;
    let wrap = |p: f64| {
        let mut d = p - rel;
        if d > 6.0 {
            d -= 12.0;
        }
        if d < -6.0 {
            d += 12.0;
        }
        d
    };
    let (mut best, mut best_abs, mut by) = (0.0, f64::INFINITY, false);
    for &p in pcs {
        let d = wrap(p);
        if d.abs() < best_abs {
            (best, best_abs, by) = (d, d.abs(), bypass[(m::js_round(p) as usize) % 12]);
        }
    }
    for (i, &b) in bypass.iter().enumerate() {
        if b {
            let d = wrap(i as f64);
            if d.abs() < best_abs {
                (best, best_abs, by) = (d, d.abs(), true);
            }
        }
    }
    (midi + best, by)
}

fn octave_lock(midi: f64, refm: f64) -> f64 {
    let mut mm = midi;
    // guard against NaN/∞ (the JS would spin forever; never reached with finite input)
    let mut guard = 0;
    while mm - refm > 6.0 && guard < 64 {
        mm -= 12.0;
        guard += 1;
    }
    while refm - mm > 6.0 && guard < 128 {
        mm += 12.0;
        guard += 1;
    }
    mm
}

/// 4-point Lagrange read of a ring at a fractional index (JS `cubicAt`).
fn cubic_at(buf: &[f32], indd: f64) -> f64 {
    let ind1 = m::floor(indd);
    let ind0 = ind1 - 1.0;
    let ind2 = ind1 + 1.0;
    let ind3 = ind1 + 2.0;
    let i1 = ind1 as i64;
    let val0 = buf[wrap_idx(i1 - 1, buf.len())] as f64;
    let val1 = buf[wrap_idx(i1, buf.len())] as f64;
    let val2 = buf[wrap_idx(i1 + 1, buf.len())] as f64;
    let val3 = buf[wrap_idx(i1 + 2, buf.len())] as f64;
    let mut vald = 0.0;
    vald -= 0.166666666667 * val0 * (indd - ind1) * (indd - ind2) * (indd - ind3);
    vald += 0.5 * val1 * (indd - ind0) * (indd - ind2) * (indd - ind3);
    vald -= 0.5 * val2 * (indd - ind0) * (indd - ind1) * (indd - ind3);
    vald += 0.166666666667 * val3 * (indd - ind0) * (indd - ind1) * (indd - ind2);
    vald
}

/// FIR lattice (analysis): `x` → forward prediction error, `b` = delayed backward errors.
#[inline]
fn lattice_whiten(x: f64, k: &[f64; LPC_P], b: &mut [f64; LPC_P]) -> f64 {
    let mut f = x;
    let mut b_prev = x; // b_{m-1}(n), shifted into b[m-1] after use
    for m in 0..LPC_P {
        let bd = b[m]; // b_m(n-1)
        let f_new = f + k[m] * bd;
        let b_new = k[m] * f + bd;
        b[m] = b_prev;
        b_prev = b_new;
        f = f_new;
    }
    f
}

/// IIR lattice (synthesis), the exact inverse of [`lattice_whiten`] for the same `k`.
#[inline]
fn lattice_shape(e: f64, k: &[f64; LPC_P], b: &mut [f64; LPC_P]) -> f64 {
    let mut f = e;
    for m in (0..LPC_P).rev() {
        f -= k[m] * b[m];
        if m + 1 < LPC_P {
            b[m + 1] = k[m] * f + b[m];
        }
    }
    b[0] = f;
    f
}

/// Levinson–Durbin (`f64`). `false` on silence / an ill-conditioned fit.
fn lpc_levinson(
    r: &[f64],
    k: &mut [f64; LPC_P],
    a: &mut [f64; LPC_P + 1],
    at: &mut [f64; LPC_P + 1],
) -> bool {
    let mut e = r[0];
    if !(e > 1e-20) {
        return false;
    }
    a.fill(0.0);
    a[0] = 1.0;
    for mm in 1..=LPC_P {
        let mut acc = r[mm];
        for j in 1..mm {
            acc += a[j] * r[mm - j];
        }
        let km = js_max(-LPC_KMAX, js_min(LPC_KMAX, -acc / e));
        k[mm - 1] = km;
        for j in 1..mm {
            at[j] = a[j] + km * a[mm - j];
        }
        a[1..mm].copy_from_slice(&at[1..mm]);
        a[mm] = km;
        e *= 1.0 - km * km;
        if !(e > r[0] * 1e-12) {
            return false;
        }
    }
    true
}

// ───────────────────────────── device ─────────────────────────────

/// The corrector. All memory is allocated in [`Centinel::new`]; `process` never allocates.
///
/// Two JS behaviours reproduced on purpose (fixed in a later, audible PR):
/// - the harmonic re-seed in correction mode measures `E/H` at a *fractional* lag `2·pe`, whose
///   reads are `undefined` in the JS, so its `H` is NaN: above 520 Hz it re-seeds anyway, between
///   450 and 520 Hz it never does;
/// - the ±cycle phase alignment compares reads at the fractional splice delay, also NaN, so it
///   almost always returns the unaligned period.
pub struct Centinel {
    sr: f64,
    cbi_l: Vec<f32>,
    cbi_r: Vec<f32>,
    cbiwr: usize,

    // E/H
    ed: [f32; EH_LMAX + 1],
    hd: [f32; EH_LMAX + 1],
    ds_buf: [f32; EH_DS_BUF],
    ds_wr: usize,
    ds_n: usize,
    ds_lpf: f64,
    ds_lpf_coeff: f64,
    eh_hp: f64,
    eh_hp_prev: f64,
    eh_hp_buf: Vec<f32>,
    track_e: [f32; EH_TRACK_N],
    track_h: [f32; EH_TRACK_N],
    eh_offset: i64,
    eh_refine_cnt: u32,
    eh_seeded: bool,
    detection_mode: bool,
    eh_clarity: f64,
    eh_eps: f64,
    eh_fail: u32,
    eh_hold_ms: f64,
    hp_coeff: f64,

    // config
    on: bool,
    viz: bool,
    key: f64,
    scale: Scale,
    custom: [f64; MAX_CUSTOM_PCS],
    n_custom: usize,
    /// Per-note Bypass (Pro 11): pitch classes relative to the key that pass through
    /// uncorrected — singing nearest one, the correction relaxes to zero
    bypass: [bool; 12],
    any_bypass: bool,
    midi_follow: bool,
    midi_notes: [f64; MAX_MIDI_NOTES],
    n_midi: usize,
    f_min: f64,
    f_max: f64,

    // ratio chain
    inphinc: f64,
    inphinc_tgt: f64,

    // splice
    splice_delay: f64,
    splice_init: bool,
    splice_xf: f64,
    splice_xf_n: f64,
    splice_xf_delay: f64,
    splice_pe_last: f64,
    splice_clean: bool,

    // LPC
    lpc_a_work: [f64; LPC_P + 1],
    lpc_at: [f64; LPC_P + 1],
    /// Envelope analysis (`f64` real FFT, all preallocated).
    cep_fft: RealFft,
    cep_x: Vec<f64>,
    cep_spec: Vec<Complex64>,
    cep_hann: Vec<f64>,
    lpc_k_dry: [f64; LPC_P],
    /// per-sample steps of the linear coefficient ramp toward the latest fit (dry, wet, wt)
    lpc_k_step: [[f64; LPC_P]; 3],
    lpc_k_left: u32,
    lpc_k_wet: [f64; LPC_P],
    lpc_k_dry_tgt: [f64; LPC_P],
    lpc_k_wet_tgt: [f64; LPC_P],
    lpc_k_fit: [f64; LPC_P],
    lpc_k_fit2: [f64; LPC_P],
    /// Throat Length: the wet envelope with the throat's formant move (`lpc_k_wt`), what the
    /// shaping fades from when preserve is off — so the move never depends on the gate
    lpc_k_wt: [f64; LPC_P],
    lpc_k_wt_tgt: [f64; LPC_P],
    lpc_k_fit3: [f64; LPC_P],
    lpc_k_shape: [f64; LPC_P],
    /// Smoothed log envelope of the dry audio at the read position (`CEP_N/2 + 1` bins).
    lpc_env: Vec<f64>,
    /// the log envelope averaged over hops (`LPC_ENV_TAU_MS`) — what the fits are taken from
    lpc_env_avg: Vec<f64>,
    lpc_env_have: bool,
    /// Lattice states: whitening (FIR, backward errors) and shaping (IIR), per channel.
    lat_w_l: [f64; LPC_P],
    lat_w_r: [f64; LPC_P],
    lat_s_l: [f64; LPC_P],
    lat_s_r: [f64; LPC_P],
    /// Splice rate summed over the current hop: the wet envelope is the dry one warped by it.
    lpc_rate_sum: f64,
    lpc_hop: u32,
    lpc_pre_xl: f64,
    lpc_pre_xr: f64,
    lpc_pre_yl: f64,
    lpc_pre_yr: f64,
    lpc_have: bool,
    lpc_gain_a: f64,
    lpc_env_alpha: f64,
    lpc_rms_s: f64,
    lpc_rms_y: f64,
    formant_amt: f64,
    formant_open: bool,
    formant_live_hold_ms: f64,

    // note state
    onset_unity: bool,
    onset_unity_ms: f64,
    det_midi: f64,
    locked_det: f64,
    period_samp: f64,
    period_midi: f64,
    track_ok: bool,
    committed_tgt: f64,
    have_pitch: bool,
    voiced: bool,
    stable: i32,
    armed: bool,
    ever_locked: bool,
    unvoiced_n: i32,
    analysis_rms: f64,
    edge_quiet: bool,
    edge_quiet_ms: f64,
    speed_ms: f64,
    humanize: f64,
    /// Flex-Tune, Pro 11 units (0–100).
    flex: f64,
    vibrato: f64,
    /// Preserve amount (0–1)
    preserve: f64,
    note_age_ms: f64,
    in_run: bool,
    pitch_vel: f64,
    signed_pitch_vel: f64,
    prev_raw_vel: f64,
    have_raw_vel: bool,
    cold_start: bool,
    cold_start_ms: f64,
    viz_tick: u32,
    warmup: i64,
    detect_dt: f64,

    viz_det: [f32; VIZ_BINS],
    viz_tgt: [f32; VIZ_BINS],
    viz_out: [f32; VIZ_BINS],
    viz_seq: u32,
    /// The E/H period per sample (ring position = `cbiwr`; 0 = no lock), so the retune bends
    /// the audio the splice reads by *that* audio's pitch (`READ_LOOK`).
    pe_ring: Vec<f64>,
    /// Voicing: two-pole low-pass state, smoothed low-band / total energies, the per-sample
    /// low-band share ring, hysteresis flags (newest input for decisions, read position for the
    /// audio) and the read-side gate (1 = voiced, retune; 0 = pass through).
    vo_lp1: f64,
    vo_lp2: f64,
    vo_elo: f64,
    vo_eall: f64,
    vo_lp_a: f64,
    vo_sm_b: f64,
    vo_ring: Vec<f64>,
    vo_now: bool,
    vo_read: bool,
    vo_gate: f64,
    /// A leap past `MAX_JUMP_SEMI` waits for the next detection to agree before it commits.
    jump_pending: bool,
    jump_cand: f64,
    /// Retune: low-passed correction (semitones) and the target ring it reads (read-aligned).
    rt_c: f64,
    /// Natural Vibrato: the measured pitch's slow centre, and whether it's seeded.
    nv_center: f64,
    nv_have: bool,
    nv_alpha: f64,
    /// `nat_vib_gain(vibrato)`, refreshed only when the knob moves (it's a `pow`).
    nv_gain: f64,
    nv_gain_for: f64,
    /// The shift (semitones) the last sample applied, for the pitch viz.
    rt_shift: f64,
    /// Formant shift (semitones) and the scale's offset from A = 440 Hz, semitones (Detune).
    formant_st: f64,
    detune_st: f64,
    /// Low Latency: on, the splice band's centre (samples, smoothed) and the dry tap's delay
    low_latency: bool,
    ll_center: f64,
    dry_d: f64,
}

impl Centinel {
    /// All memory is allocated here.
    pub fn new(sample_rate: f64) -> Self {
        let sr = sample_rate;
        let mut cep_hann = vec![0.0f64; CEP_N];
        for (i, h) in cep_hann.iter_mut().enumerate() {
            *h = 0.5 * (1.0 - m::cos((2.0 * PI * i as f64) / CEP_N as f64));
        }
        let n0 = midi_to_norm(60.0) as f32;
        Self {
            sr,
            cbi_l: vec![0.0; N],
            cbi_r: vec![0.0; N],
            cbiwr: 0,
            ed: [0.0; EH_LMAX + 1],
            hd: [0.0; EH_LMAX + 1],
            ds_buf: [0.0; EH_DS_BUF],
            ds_wr: 0,
            ds_n: 0,
            ds_lpf: 0.0,
            ds_lpf_coeff: m::exp((-2.0 * PI * (0.45 * sr) / EH_DS as f64) / sr),
            eh_hp: 0.0,
            eh_hp_prev: 0.0,
            eh_hp_buf: vec![0.0; N],
            track_e: [0.0; EH_TRACK_N],
            track_h: [0.0; EH_TRACK_N],
            eh_offset: 0,
            eh_refine_cnt: 0,
            eh_seeded: false,
            detection_mode: true,
            eh_clarity: 0.0,
            eh_eps: EH_EPS_TIGHT,
            eh_fail: 0,
            eh_hold_ms: 0.0,
            hp_coeff: m::exp((-2.0 * PI * 120.0) / sr),
            on: true,
            viz: true,
            key: 0.0,
            scale: Scale::Major,
            custom: {
                let mut c = [0.0; MAX_CUSTOM_PCS];
                c[..7].copy_from_slice(&DEFAULT_CUSTOM);
                c
            },
            n_custom: 7,
            bypass: [false; 12],
            any_bypass: false,
            midi_follow: false,
            midi_notes: [0.0; MAX_MIDI_NOTES],
            n_midi: 0,
            f_min: F_MIN_DEFAULT,
            f_max: F_MAX_DEFAULT,
            inphinc: AREF / sr,
            inphinc_tgt: AREF / sr,
            splice_delay: N2 as f64,
            splice_init: false,
            splice_xf: 0.0,
            splice_xf_n: 24.0,
            splice_xf_delay: N2 as f64,
            splice_pe_last: 0.0,
            splice_clean: false,
            lpc_a_work: [0.0; LPC_P + 1],
            lpc_at: [0.0; LPC_P + 1],
            cep_fft: RealFft::new(CEP_N),
            cep_x: vec![0.0; CEP_N],
            cep_spec: vec![Complex64::default(); CEP_N / 2 + 1],
            cep_hann,
            lpc_k_dry: [0.0; LPC_P],
            lpc_k_step: [[0.0; LPC_P]; 3],
            lpc_k_left: 0,
            lpc_k_wet: [0.0; LPC_P],
            lpc_k_dry_tgt: [0.0; LPC_P],
            lpc_k_wet_tgt: [0.0; LPC_P],
            lpc_k_fit: [0.0; LPC_P],
            lpc_k_fit2: [0.0; LPC_P],
            lpc_k_wt: [0.0; LPC_P],
            lpc_k_wt_tgt: [0.0; LPC_P],
            lpc_k_fit3: [0.0; LPC_P],
            lpc_k_shape: [0.0; LPC_P],
            lpc_env: vec![0.0; CEP_N / 2 + 1],
            lpc_env_avg: vec![0.0; CEP_N / 2 + 1],
            lpc_env_have: false,
            lat_w_l: [0.0; LPC_P],
            lat_w_r: [0.0; LPC_P],
            lat_s_l: [0.0; LPC_P],
            lat_s_r: [0.0; LPC_P],
            lpc_rate_sum: 0.0,
            lpc_hop: 0,
            lpc_pre_xl: 0.0,
            lpc_pre_xr: 0.0,
            lpc_pre_yl: 0.0,
            lpc_pre_yr: 0.0,
            lpc_have: false,
            lpc_gain_a: 1.0 - m::exp(-1.0 / js_max(1.0, (LPC_GAIN_TAU_MS / 1000.0) * sr)),
            // per analysis hop
            lpc_env_alpha: 1.0
                - m::exp(-(LPC_HOP as f64) / js_max(1.0, (LPC_ENV_TAU_MS / 1000.0) * sr)),
            lpc_rms_s: 1e-6,
            lpc_rms_y: 1e-6,
            formant_amt: 0.0,
            formant_open: false,
            formant_live_hold_ms: 0.0,
            onset_unity: false,
            onset_unity_ms: 0.0,
            det_midi: 60.0,
            locked_det: 60.0,
            period_samp: 0.0,
            period_midi: 60.0,
            track_ok: false,
            committed_tgt: 60.0,
            have_pitch: false,
            voiced: false,
            stable: 0,
            armed: false,
            ever_locked: false,
            unvoiced_n: 0,
            analysis_rms: 0.0,
            edge_quiet: false,
            edge_quiet_ms: 0.0,
            speed_ms: 0.0,
            humanize: 0.0,
            flex: 0.0,
            vibrato: 0.0,
            preserve: 0.0,
            note_age_ms: 0.0,
            in_run: false,
            pitch_vel: 0.0,
            signed_pitch_vel: 0.0,
            prev_raw_vel: 60.0,
            have_raw_vel: false,
            cold_start: false,
            cold_start_ms: 0.0,
            viz_tick: 0,
            warmup: N as i64,
            detect_dt: DETECT_EVERY as f64 / sr,
            viz_det: [n0; VIZ_BINS],
            viz_tgt: [n0; VIZ_BINS],
            viz_out: [n0; VIZ_BINS],
            viz_seq: 0,
            pe_ring: vec![0.0; N],
            vo_lp1: 0.0,
            vo_lp2: 0.0,
            vo_elo: 0.0,
            vo_eall: 0.0,
            vo_lp_a: m::exp((-2.0 * PI * VOICE_LP_HZ) / sr),
            vo_sm_b: m::exp(-1.0 / ((VOICE_SMOOTH_MS / 1000.0) * sr)),
            vo_ring: vec![1.0; N],
            vo_now: true,
            vo_read: true,
            vo_gate: 1.0,
            jump_pending: false,
            jump_cand: 0.0,
            rt_c: 0.0,
            nv_center: 0.0,
            nv_have: false,
            nv_alpha: 1.0 - m::exp(-1.0 / ((NAT_VIB_CENTER_MS / 1000.0) * sr)),
            nv_gain: 1.0,
            nv_gain_for: 0.0,
            rt_shift: 0.0,
            formant_st: 0.0,
            detune_st: 0.0,
            low_latency: false,
            ll_center: N2 as f64,
            dry_d: N2 as f64,
        }
    }

    /// Latency in samples: the dry tap / nominal splice delay (`N/2`). In Low Latency the
    /// delay follows the voice instead ([`Centinel::splice_delay_now`]).
    pub fn latency_samples(&self) -> usize {
        N2
    }

    /// The splice's delay right now (samples) and whether it's reading voiced audio — what the
    /// wet output lags the input by. For measurement; Low Latency moves it with the pitch.
    pub fn splice_delay_now(&self) -> (f64, bool) {
        (self.splice_delay, self.vo_read)
    }

    // ───────── config (JS port messages) ─────────

    pub fn set_on(&mut self, on: bool) {
        self.on = on;
    }
    pub fn set_viz(&mut self, viz: bool) {
        self.viz = viz;
    }
    /// JS: `((key % 12) + 12) % 12`.
    pub fn set_key(&mut self, key: f64) {
        self.key = ((key % 12.0) + 12.0) % 12.0;
    }
    pub fn set_scale(&mut self, s: Scale) {
        self.scale = s;
    }
    /// JS `customPcs.filter(n => n >= 0 && n <= 11)` (the filtered list may be empty: the
    /// default major set is used then). Extra entries past `MAX_CUSTOM_PCS` are dropped.
    pub fn set_custom_pcs(&mut self, pcs: &[f64]) {
        let mut n = 0;
        for &p in pcs {
            if (0.0..=11.0).contains(&p) && n < MAX_CUSTOM_PCS {
                self.custom[n] = p;
                n += 1;
            }
        }
        self.n_custom = n;
    }
    /// JS `bypassPcs`: pitch classes (0–11, relative to the key) to pass through uncorrected.
    /// Anything else is ignored; an empty list clears Bypass.
    pub fn set_bypass_pcs(&mut self, pcs: &[f64]) {
        self.bypass = [false; 12];
        for &p in pcs {
            if (0.0..=11.0).contains(&p) {
                self.bypass[m::js_round(p) as usize % 12] = true;
            }
        }
        self.any_bypass = self.bypass.iter().any(|&b| b);
    }
    pub fn set_midi_follow(&mut self, on: bool) {
        self.midi_follow = on;
    }
    /// JS `{type:"midi", notes}`. Extra notes past `MAX_MIDI_NOTES` are dropped.
    pub fn set_midi_notes(&mut self, notes: &[f64]) {
        let n = notes.len().min(MAX_MIDI_NOTES);
        self.midi_notes[..n].copy_from_slice(&notes[..n]);
        self.n_midi = n;
    }
    pub fn set_input_type(&mut self, t: InputType) {
        let (lo, hi) = t.band();
        self.f_min = lo;
        self.f_max = hi;
    }
    /// JS `{type:"reset"}` (transport seek / loop wrap).
    pub fn reset(&mut self) {
        self.reset_correction_state(true);
    }

    fn scale_pcs(&self) -> &[f64] {
        if self.scale == Scale::Custom {
            if self.n_custom > 0 {
                return &self.custom[..self.n_custom];
            }
            return &DEFAULT_CUSTOM;
        }
        self.scale.pcs()
    }

    // ───────── viz ─────────

    pub fn viz_det(&self) -> &[f32; VIZ_BINS] {
        &self.viz_det
    }
    pub fn viz_tgt(&self) -> &[f32; VIZ_BINS] {
        &self.viz_tgt
    }
    pub fn viz_out(&self) -> &[f32; VIZ_BINS] {
        &self.viz_out
    }
    pub fn viz_seq(&self) -> u32 {
        self.viz_seq
    }

    fn push_viz(&mut self, det: f64, tgt: f64, out: f64) {
        for b in [&mut self.viz_det, &mut self.viz_tgt, &mut self.viz_out] {
            b.copy_within(1.., 0);
        }
        self.viz_det[VIZ_BINS - 1] = midi_to_norm(det) as f32;
        self.viz_tgt[VIZ_BINS - 1] = midi_to_norm(tgt) as f32;
        self.viz_out[VIZ_BINS - 1] = midi_to_norm(out) as f32;
        if self.viz {
            self.viz_seq = self.viz_seq.wrapping_add(1);
        }
    }

    // ───────── state resets ─────────

    fn reset_correction_state(&mut self, clear_ring: bool) {
        if clear_ring {
            self.cbi_l.fill(0.0);
            self.cbi_r.fill(0.0);
            self.cbiwr = 0;
            self.warmup = N as i64;
        }
        self.armed = false;
        self.have_pitch = false;
        self.stable = 0;
        self.jump_pending = false;
        self.voiced = false;
        self.unvoiced_n = 0;
        self.ever_locked = false;
        self.cold_start = false;
        self.cold_start_ms = 0.0;
        self.note_age_ms = 0.0;
        self.in_run = false;
        self.have_raw_vel = false;
        self.pitch_vel = 0.0;
        self.signed_pitch_vel = 0.0;
        self.edge_quiet = false;
        self.edge_quiet_ms = 0.0;
        self.onset_unity = false;
        self.onset_unity_ms = 0.0;
        self.inphinc = 0.0;
        self.inphinc_tgt = 0.0;
        if clear_ring {
            self.reset_cycle_splice();
        } else {
            // Phrase reset with audio still flowing (a long "sss", a breath): keep reading at the
            // current delay — snapping it back to `N/2` was an unfaded jump mid-consonant.
            self.splice_pe_last = 0.0;
            self.lpc_reset();
        }
        self.det_midi = 60.0;
        self.locked_det = 60.0;
        self.committed_tgt = 60.0;
        if clear_ring {
            self.stop_period_track();
        } else {
            self.track_ok = false;
            self.period_samp = 0.0;
            self.detection_mode = true;
            self.eh_refine_cnt = 0;
            self.eh_seeded = false;
            self.eh_fail = 0;
            self.eh_hold_ms = 0.0;
            self.track_e.fill(0.0);
            self.track_h.fill(0.0);
        }
    }

    fn stop_period_track(&mut self) {
        self.track_ok = false;
        self.period_samp = 0.0;
        self.detection_mode = true;
        self.eh_refine_cnt = 0;
        self.eh_seeded = false;
        self.eh_clarity = 0.0;
        self.eh_fail = 0;
        self.eh_hold_ms = 0.0;
        self.ed.fill(0.0);
        self.hd.fill(0.0);
        self.track_e.fill(0.0);
        self.track_h.fill(0.0);
        self.ds_buf.fill(0.0);
        self.ds_wr = 0;
        self.ds_n = 0;
        self.ds_lpf = 0.0;
        self.eh_hp = 0.0;
        self.eh_hp_prev = 0.0;
        self.eh_hp_buf.fill(0.0);
    }

    fn reset_cycle_splice(&mut self) {
        // While bypassed the JS resets every sample; the second time is a no-op, so skip it.
        if self.splice_clean {
            return;
        }
        self.splice_delay = self.splice_center();
        self.splice_init = false;
        self.splice_xf = 0.0;
        self.splice_xf_delay = self.splice_delay;
        self.splice_pe_last = 0.0;
        self.lpc_reset();
        self.splice_clean = true;
    }

    fn lpc_reset(&mut self) {
        self.lpc_k_dry.fill(0.0);
        self.lpc_k_wet.fill(0.0);
        self.lpc_k_dry_tgt.fill(0.0);
        self.lpc_k_wet_tgt.fill(0.0);
        self.lpc_k_wt.fill(0.0);
        self.lpc_k_wt_tgt.fill(0.0);
        self.lpc_k_shape.fill(0.0);
        self.lat_w_l.fill(0.0);
        self.lat_w_r.fill(0.0);
        self.lat_s_l.fill(0.0);
        self.lat_s_r.fill(0.0);
        self.lpc_rate_sum = 0.0;
        self.lpc_hop = 0;
        self.lpc_pre_xl = 0.0;
        self.lpc_pre_xr = 0.0;
        self.lpc_pre_yl = 0.0;
        self.lpc_pre_yr = 0.0;
        self.lpc_have = false;
        self.lpc_env_have = false;
        self.lpc_rms_s = 1e-6;
        self.lpc_rms_y = 1e-6;
        self.formant_amt = 0.0;
        self.formant_open = false;
        self.formant_live_hold_ms = 0.0;
    }

    // ───────── E/H (US5973252A) ─────────

    #[inline]
    fn ring_mono(&self, at: f64) -> f64 {
        0.5 * (js_read(&self.cbi_l, at) + js_read(&self.cbi_r, at))
    }

    /// `E(L)`, `H(L)` over the last `2L` HP'd samples ending at `wr`. `L` may be fractional
    /// (the JS's harmonic re-seed): `E` reads integer indices, `H`'s lagged reads go NaN.
    fn eh_snapshot(&self, l: f64, wr: f64) -> (f64, f64) {
        let (mut e, mut h) = (0.0, 0.0);
        let mut j = 0.0;
        while j < 2.0 * l {
            let x = js_read(&self.eh_hp_buf, wr - j);
            e += x * x;
            j += 1.0;
        }
        let mut j = 0.0;
        while j < l {
            h += js_read(&self.eh_hp_buf, wr - j) * js_read(&self.eh_hp_buf, wr - j - l);
            j += 1.0;
        }
        (e, h)
    }

    fn fold_into_range(&self, midi: f64) -> f64 {
        let lo = hz_to_midi(self.f_min);
        let hi = hz_to_midi(self.f_max);
        let mut mm = midi;
        let mut guard = 0;
        while mm > hi + 0.5 && mm - 12.0 >= lo - 0.5 && {
            let g = guard;
            guard += 1;
            g < 4
        } {
            mm -= 12.0;
        }
        guard = 0;
        while mm < lo - 0.5 && mm + 12.0 <= hi + 0.5 && {
            let g = guard;
            guard += 1;
            g < 4
        } {
            mm += 12.0;
        }
        mm
    }

    fn eh_enter_correction(&mut self, pe_full: f64) -> bool {
        let pe_min = js_max(16.0, m::floor(self.sr / self.f_max));
        let pe_max = js_min((N2 - 4) as f64, m::floor(self.sr / self.f_min));
        let mut pe = pe_full;
        if !(pe >= pe_min && pe <= pe_max) {
            return false;
        }
        pe = js_max(pe_min, js_min(pe_max, pe));
        let l0 = m::js_round(pe);
        let half = (EH_TRACK_N >> 1) as f64;
        let mut off = l0 - half;
        if off < pe_min {
            off = pe_min;
        }
        if off + EH_TRACK_N as f64 - 1.0 > pe_max {
            off = js_max(pe_min, pe_max - EH_TRACK_N as f64 + 1.0);
        }
        self.eh_offset = js_trunc_i32(off) as i64;
        let wr = self.cbiwr as f64;
        for k in 0..EH_TRACK_N {
            let l = (self.eh_offset + k as i64) as f64;
            let (e, h) = self.eh_snapshot(l, wr);
            self.track_e[k] = e as f32;
            self.track_h[k] = h as f32;
        }
        let prev_pe = self.period_samp;
        self.period_samp = pe;
        self.period_midi = self.fold_into_range(hz_to_midi(self.sr / pe));
        self.detection_mode = false;
        self.track_ok = true;
        self.eh_refine_cnt = 0;
        self.eh_fail = 0;
        self.eh_hold_ms = 0.0;
        self.eh_seeded = true;
        if prev_pe > 1.0 {
            let ratio = pe / prev_pe;
            let oct = (ratio > 1.8 && ratio < 2.3) || (ratio > 0.43 && ratio < 0.56);
            if oct {
                let pm = self.period_midi;
                self.locked_det = pm;
                self.det_midi = pm;
                self.committed_tgt = octave_lock(self.committed_tgt, pm);
            }
        }
        if self.eh_clarity < 0.4 {
            self.eh_clarity = 0.55;
        }
        true
    }

    fn eh_drop_lock(&mut self) {
        let keep_rate = self.hop_land_active();
        self.detection_mode = true;
        self.track_ok = false;
        self.period_samp = 0.0;
        self.eh_clarity *= 0.5;
        self.eh_fail = 0;
        self.eh_hold_ms = 0.0;
        if !keep_rate {}
    }

    fn hop_land_active(&self) -> bool {
        self.armed
            && !self.onset_unity
            && !self.edge_quiet
            && self.voiced
            && !self.cold_start
            && self.note_age_ms < COMMIT_FAST_MS
    }

    fn eh_fail_to_detect(&mut self) {
        self.eh_fail += 1;
        if self.eh_fail < EH_FAIL_NEED {
            return;
        }
        let hold = self.in_run
            && self.voiced
            && !self.cold_start
            && !self.edge_quiet
            && self.edge_quiet_ms <= 0.0
            && self.period_samp > 1.0
            && self.track_ok;
        self.eh_fail = 0;
        self.eh_clarity *= 0.5;
        self.detection_mode = true;
        if hold {
            self.eh_hold_ms = 0.0;
            return;
        }
        self.eh_drop_lock();
    }

    fn eh_detect_from_down(&mut self) {
        let eps = self.eh_eps;
        let pe_min = js_max(16.0, m::floor(self.sr / self.f_max));
        let pe_max = js_min((N2 - 4) as f64, m::floor(self.sr / self.f_min));
        let l_min = js_max(EH_LMIN as f64, m::ceil(pe_min / EH_DS as f64)) as usize;
        let l_max = js_min(EH_LMAX as f64, m::floor(pe_max / EH_DS as f64)) as usize;
        if l_max <= l_min + 1 {
            return;
        }
        let ed = |l: usize| self.ed[l] as f64;
        let hd = |l: usize| self.hd[l] as f64;
        let mut best_l = 0usize;
        let mut best_nrm = f64::INFINITY;
        let mut best_body = -1i32;
        for l in l_min..=l_max {
            let e = ed(l);
            if !(e > 1e-8) {
                continue;
            }
            let cost = e - 2.0 * hd(l);
            if cost > eps * e {
                continue;
            }
            let c0 = if l > l_min {
                ed(l - 1) - 2.0 * hd(l - 1)
            } else {
                f64::INFINITY
            };
            let c2 = if l < l_max {
                ed(l + 1) - 2.0 * hd(l + 1)
            } else {
                f64::INFINITY
            };
            if !(cost <= c0 && cost <= c2) {
                continue;
            }
            let nrm = cost / e;
            let mut body = 0;
            let l2 = l * 2;
            if l2 <= l_max {
                let e2 = ed(l2);
                if e2 > 1e-8 {
                    let n2 = (e2 - 2.0 * hd(l2)) / e2;
                    if n2 <= EH_EPS_LOOSE {
                        body = 1;
                    }
                }
            }
            if body > best_body || (body == best_body && nrm < best_nrm) {
                best_body = body;
                best_nrm = nrm;
                best_l = l;
            }
        }
        if best_l == 0 {
            return;
        }
        let mut l = best_l;
        for _ in 0..2 {
            let l2 = l * 2;
            if l2 > l_max {
                break;
            }
            let pe2 = (l2 * EH_DS) as f64;
            if pe2 > pe_max || self.sr / pe2 < 140.0 {
                break;
            }
            let e2 = ed(l2);
            if !(e2 > 1e-8) {
                break;
            }
            let n2 = (e2 - 2.0 * hd(l2)) / e2;
            if n2 <= EH_EPS_LOOSE {
                l = l2;
            } else {
                break;
            }
        }
        self.eh_fail = 0;
        self.eh_enter_correction((l * EH_DS) as f64);
    }

    /// Correction-mode refine; `false` → tracking failed. The period is smoothed (τ = 6 ms) on
    /// every refine — the JS did that only inside note runs; per-refine trough jitter otherwise
    /// went straight into the output pitch.
    fn eh_refine_track(&mut self) -> bool {
        let mut best_k = -1i32;
        let mut best_cost = f64::INFINITY;
        let mut best_e = 0.0;
        for k in 0..EH_TRACK_N {
            let e = self.track_e[k] as f64;
            if !(e > 1e-12) {
                continue;
            }
            let cost = e - 2.0 * self.track_h[k] as f64;
            if cost < best_cost {
                best_cost = cost;
                best_k = k as i32;
                best_e = e;
            }
        }
        if best_k < 0 || best_cost > EH_EPS_LOOSE * best_e {
            return false;
        }
        let bk = best_k as usize;
        let mut l = (self.eh_offset + bk as i64) as f64;
        if bk > 0 && bk < EH_TRACK_N - 1 {
            let c0 = self.track_e[bk - 1] as f64 - 2.0 * self.track_h[bk - 1] as f64;
            let c1 = best_cost;
            let c2 = self.track_e[bk + 1] as f64 - 2.0 * self.track_h[bk + 1] as f64;
            let denom = 2.0 * (2.0 * c1 - c2 - c0);
            if denom.abs() > 1e-18 {
                let delta = (c2 - c0) / denom;
                if delta > -1.25 && delta < 1.25 {
                    l += delta;
                }
            }
        }
        let pe_min = js_max(16.0, self.sr / self.f_max);
        let pe_max = js_min((N2 - 4) as f64, self.sr / self.f_min);
        let mut pe = js_max(pe_min, js_min(pe_max, l));
        let prev = self.period_samp;
        if prev > 1.0 {
            let rel = (pe - prev).abs() / prev;
            if rel > EH_MAX_REL_STEP {
                return false;
            }
            {
                let dt_ms = (EH_REFINE_EVERY as f64 / self.sr) * 1000.0;
                let a = 1.0 - m::exp(-dt_ms / EH_RUN_PE_TAU_MS);
                pe = prev + (pe - prev) * a;
            }
        }
        self.period_samp = pe;
        self.period_midi = self.fold_into_range(hz_to_midi(self.sr / pe));
        self.track_ok = true;
        self.eh_fail = 0;
        let fit = if best_e > 1e-12 {
            js_max(0.0, 1.0 - best_cost / best_e)
        } else {
            0.0
        };
        self.eh_clarity = js_max(0.0, js_min(1.0, fit));

        let pe2 = pe * 2.0;
        let hz = self.sr / pe;
        let hz2 = self.sr / pe2;
        if hz > 450.0 && pe2 >= pe_min && pe2 <= pe_max && hz2 >= 140.0 {
            // integer lag: the JS read E/H at the fractional 2·pe (H = NaN → never at 450–520 Hz)
            let (e, h) = self.eh_snapshot(m::js_round(pe2), self.cbiwr as f64);
            let cb = if e > 1e-12 {
                (e - 2.0 * h) / e
            } else {
                f64::INFINITY
            };
            if cb <= EH_EPS_LOOSE || hz > 520.0 {
                self.eh_enter_correction(pe2);
                return true;
            }
        }
        if bk <= 1 || bk >= EH_TRACK_N - 2 {
            self.eh_enter_correction(pe);
        }
        true
    }

    /// Low-band share of the HP'd input (`eh_hp`, set by `eh_on_sample`), smoothed, into
    /// `vo_ring`; `vo_now` is its hysteresis flag for decisions on the newest input.
    fn voicing_on_sample(&mut self) {
        let x = self.eh_hp;
        let a = self.vo_lp_a;
        self.vo_lp1 = a * self.vo_lp1 + (1.0 - a) * x;
        self.vo_lp2 = a * self.vo_lp2 + (1.0 - a) * self.vo_lp1;
        let b = self.vo_sm_b;
        self.vo_elo = b * self.vo_elo + (1.0 - b) * (self.vo_lp2 * self.vo_lp2);
        self.vo_eall = b * self.vo_eall + (1.0 - b) * (x * x);
        let share = if self.vo_eall > 1e-10 {
            self.vo_elo / self.vo_eall
        } else {
            1.0
        };
        self.vo_ring[self.cbiwr] = share;
        if self.vo_now && share < VOICE_OFF {
            self.vo_now = false;
        } else if !self.vo_now && share > VOICE_ON {
            self.vo_now = true;
        }
    }

    fn eh_on_sample(&mut self) {
        let w = self.cbiwr;
        let x_raw = 0.5 * (self.cbi_l[w] as f64 + self.cbi_r[w] as f64);
        let r = self.hp_coeff;
        let x = r * (self.eh_hp + x_raw - self.eh_hp_prev);
        self.eh_hp = x;
        self.eh_hp_prev = x_raw;
        self.eh_hp_buf[w] = x as f32;
        let a = self.ds_lpf_coeff;
        self.ds_lpf = a * self.ds_lpf + (1.0 - a) * x;
        self.ds_n += 1;
        if self.ds_n >= EH_DS {
            self.ds_n = 0;
            let y = self.ds_lpf;
            self.ds_buf[self.ds_wr] = y as f32;
            let dwr = self.ds_wr as i64;
            let y2 = y * y;
            for l in EH_LMIN..=EH_LMAX {
                let y_l = self.ds_buf[wrap_idx(dwr - l as i64, EH_DS_BUF)] as f64;
                let y2_l = self.ds_buf[wrap_idx(dwr - 2 * l as i64, EH_DS_BUF)] as f64;
                let mut e = self.ed[l] as f64 + y2 - y2_l * y2_l;
                let h = self.hd[l] as f64 + y * y_l - y_l * y2_l;
                if e < 0.0 {
                    e = 0.0;
                }
                self.ed[l] = e as f32;
                self.hd[l] = h as f32;
            }
            self.ds_wr += 1;
            if self.ds_wr >= EH_DS_BUF {
                self.ds_wr = 0;
            }
            if self.detection_mode {
                self.eh_detect_from_down();
            }
        }

        if self.detection_mode {
            if self.track_ok && self.period_samp > 1.0 {
                if self.edge_quiet || self.edge_quiet_ms > 0.0 || self.cold_start || !self.voiced {
                    self.eh_drop_lock();
                } else {
                    self.eh_hold_ms += 1000.0 / self.sr;
                    if self.eh_hold_ms >= EH_RUN_HOLD_MS {
                        self.eh_drop_lock();
                    }
                }
            }
            return;
        }
        if self.eh_seeded {
            self.eh_seeded = false;
            return;
        }
        let xi = x;
        let xi2 = xi * xi;
        let wi = w as i64;
        for k in 0..EH_TRACK_N {
            let l = self.eh_offset + k as i64;
            let xi_l = self.eh_hp_buf[wrap_idx(wi - l, N)] as f64;
            let xi2_l = self.eh_hp_buf[wrap_idx(wi - 2 * l, N)] as f64;
            let mut e = self.track_e[k] as f64 + xi2 - xi2_l * xi2_l;
            let h = self.track_h[k] as f64 + xi * xi_l - xi_l * xi2_l;
            if e < 0.0 {
                e = 0.0;
            }
            self.track_e[k] = e as f32;
            self.track_h[k] = h as f32;
        }
        self.eh_refine_cnt += 1;
        if self.eh_refine_cnt.is_multiple_of(EH_REFINE_EVERY) && !self.eh_refine_track() {
            self.eh_fail_to_detect();
        }
    }

    // ───────── splice + formant ─────────

    fn clamp_pe(pe: f64) -> f64 {
        if pe < 16.0 {
            return 16.0;
        }
        if pe > (N2 - 4) as f64 {
            return (N2 - 4) as f64;
        }
        pe
    }

    fn aligned_pe(&mut self, delay: f64, pe: f64, dir: f64) -> f64 {
        if self.splice_pe_last > 1.0 && (pe - self.splice_pe_last).abs() < 4.0 {
            return pe;
        }
        let span = js_max(2.0, js_min(14.0, js_trunc_i32(pe * 0.12)));
        let n_w = js_max(8.0, js_min(20.0, js_trunc_i32(pe * 0.18)));
        let wr = self.cbiwr as f64;
        let mut best = pe;
        let mut best_err = f64::INFINITY;
        let mut k = -span;
        while k <= span {
            let cand = pe + k;
            if !(cand < 8.0 || cand > (N2 - 4) as f64) {
                let mut err = 0.0;
                let mut i = 0.0;
                while i < n_w {
                    // integer taps: the JS compared reads at the fractional delay (NaN → no-op)
                    let (dd, cc) = (m::js_round(delay), m::js_round(cand));
                    let a = self.ring_mono(wr - dd - i);
                    let b = self.ring_mono(wr - (dd + dir * cc) - i);
                    let d = a - b;
                    err += d * d;
                    i += 1.0;
                }
                if err < best_err {
                    best_err = err;
                    best = cand;
                }
            }
            k += 1.0;
        }
        self.splice_pe_last = best;
        best
    }

    /// Where the splice band is centred: `N2`, or in Low Latency ~1.35 periods.
    fn splice_center(&self) -> f64 {
        if self.low_latency {
            self.ll_center
        } else {
            N2 as f64
        }
    }

    fn cycle_splice_sample(&mut self, rate: f64) -> (f64, f64) {
        self.splice_clean = false;
        if !self.splice_init {
            self.splice_delay = self.splice_center();
            self.splice_init = true;
        }
        let mut pe = if self.track_ok && self.period_samp > 1.0 {
            self.period_samp
        } else if self.inphinc > 1e-6 {
            1.0 / self.inphinc
        } else {
            self.sr / js_max(1e-6, midi_to_hz(self.locked_det))
        };
        if !(pe > 1.0) || pe.is_nan() {
            pe = (N2 / 8) as f64;
        }
        pe = Self::clamp_pe(pe);
        let mut r = js_max(FACT_MIN, js_min(FACT_MAX, rate));
        if !(r > 0.0) || r.is_nan() {
            r = 1.0;
        }
        self.splice_delay += 1.0 - r;
        if self.splice_delay.is_nan() {
            self.splice_delay = N2 as f64;
        }
        if self.splice_xf > 0.0 {
            self.splice_xf_delay += 1.0 - r;
        }
        // Unvoiced (consonant) audio passes untouched: no cycle joins (a join in noise is a
        // click), and the delay creeps (≤0.5 sample per 1000 — a fraction of a cent) to a whole
        // sample, where the cubic read is exact and the "s" keeps its top end.
        let center = self.splice_center();
        let half = if self.low_latency {
            0.5 * LL_WIDTH * pe
        } else {
            pe
        };
        let min_d = js_max(pe * 0.35, center - half);
        let max_d = js_min(N as f64 - pe - 4.0, center + half);
        if !self.vo_read && self.splice_xf <= 0.0 {
            if self.low_latency && (self.splice_delay < min_d || self.splice_delay > max_d) {
                // no join in noise: slide into the band instead
                let e = center - self.splice_delay;
                self.splice_delay += js_max(-LL_UNVOICED_SLIDE, js_min(LL_UNVOICED_SLIDE, e));
            } else {
                let e = m::js_round(self.splice_delay) - self.splice_delay;
                self.splice_delay += js_max(-VOICE_SNAP, js_min(VOICE_SNAP, e));
            }
        }
        let before = self.splice_delay;
        let can_join = self.splice_xf <= 0.0 && self.vo_read;
        if can_join && self.splice_delay < min_d {
            let d = self.splice_delay;
            self.splice_delay += self.aligned_pe(d, pe, 1.0);
        } else if can_join && self.splice_delay > max_d {
            let d = self.splice_delay;
            self.splice_delay -= self.aligned_pe(d, pe, -1.0);
        }
        if self.splice_delay < 4.0 {
            self.splice_delay = 4.0;
        }
        if self.splice_delay > (N - 4) as f64 {
            self.splice_delay = (N - 4) as f64;
        }
        if self.splice_delay != before {
            self.splice_xf_delay = before;
            self.splice_xf_n = js_max(8.0, js_min(48.0, pe * 0.25));
            self.splice_xf = 1.0;
        }
        let indd = self.cbiwr as f64 - self.splice_delay;
        let mut l = cubic_at(&self.cbi_l, indd);
        let mut rs = cubic_at(&self.cbi_r, indd);
        if self.splice_xf > 0.0 {
            let ind0 = self.cbiwr as f64 - self.splice_xf_delay;
            let t = 1.0 - self.splice_xf;
            let w_old = 0.5 * (1.0 + m::cos(PI * t));
            let w_new = 1.0 - w_old;
            l = w_old * cubic_at(&self.cbi_l, ind0) + w_new * l;
            rs = w_old * cubic_at(&self.cbi_r, ind0) + w_new * rs;
            self.splice_xf -= 1.0 / self.splice_xf_n;
            if self.splice_xf < 0.0 {
                self.splice_xf = 0.0;
            }
        }
        (l, rs)
    }

    /// Every `LPC_HOP`: the dry audio around the read position → cepstrally smoothed log
    /// envelope (lifter tied to the pitch period) → LPC (`lpc_k_dry_tgt`). The wet envelope isn't
    /// measured: the splice resamples at the hop's mean rate `r`, so it *is* the dry envelope
    /// warped by `r` — fit from that (`lpc_k_wet_tgt`). Both filters come from one envelope, so
    /// at `r = 1` (or Formant 0) whiten→shape is an exact identity.
    fn lpc_analyze(&mut self, rate: f64) -> bool {
        let d = m::js_round(self.splice_delay) as i64;
        let end = self.cbiwr as i64 - js_max(0.0, (d - (CEP_N / 2) as i64) as f64) as i64;
        for i in 0..CEP_N {
            let j = wrap_idx(end - (CEP_N - 1 - i) as i64, N);
            let x = 0.5 * (self.cbi_l[j] as f64 + self.cbi_r[j] as f64);
            self.cep_x[i] = x * self.cep_hann[i];
        }
        let lift = if self.track_ok && self.period_samp > 1.0 {
            let l = m::js_round(CEP_LIFT_FRAC * self.period_samp);
            js_max(CEP_LIFT_MIN as f64, js_min(CEP_LIFT_MAX as f64, l)) as usize
        } else {
            CEP_LIFT_UNPITCHED
        };
        let half = CEP_N / 2;
        // log magnitude (floored 120 dB under the peak) → real cepstrum → lifter → log envelope
        self.cep_fft.forward(&mut self.cep_x, &mut self.cep_spec);
        let mut peak = 0.0f64;
        for c in self.cep_spec.iter() {
            peak = js_max(peak, c.norm_sqr());
        }
        if !(peak > 1e-24) {
            return false;
        }
        let floor = peak * 1e-12;
        for c in self.cep_spec.iter_mut() {
            *c = Complex64::new(0.5 * m::log(js_max(c.norm_sqr(), floor)), 0.0);
        }
        self.cep_fft.inverse(&mut self.cep_spec, &mut self.cep_x);
        for v in self.cep_x.iter_mut().take(CEP_N - lift).skip(lift + 1) {
            *v = 0.0;
        }
        self.cep_fft.forward(&mut self.cep_x, &mut self.cep_spec);
        let mut top = f64::MIN;
        for (e, c) in self.lpc_env.iter_mut().zip(self.cep_spec.iter()) {
            *e = c.re;
            top = js_max(top, c.re);
        }
        // An all-pole fit spends its poles on deep valleys; the envelope only matters to
        // `ENV_RANGE_DB` under its peak (also where the warp leaves the top band empty).
        let lo = top - ENV_RANGE_DB * (LN_10 / 20.0);
        for e in self.lpc_env.iter_mut() {
            *e = js_max(*e, lo);
        }
        // Each 1024-sample fit sees a slightly different envelope, and 48 reflection
        // coefficients turn that into large swings; moving whiten/shape coefficients spray H1
        // into the band under f0 (+12…16 dB on a ±8 st formant move). Average the envelope
        // itself over ~`LPC_ENV_TAU_MS` — the splice-rate warp below still follows vibrato at
        // the hop rate, so preserve keeps tracking.
        let ea = self.lpc_env_alpha;
        if self.lpc_env_have {
            for (avg, e) in self.lpc_env_avg.iter_mut().zip(self.lpc_env.iter_mut()) {
                *avg += (*e - *avg) * ea;
                *e = *avg;
            }
        } else {
            self.lpc_env_avg.copy_from_slice(&self.lpc_env);
            self.lpc_env_have = true;
        }
        // dry, then wet (warped): power spectrum → autocorrelation → Levinson. Commit only if
        // both fit, so the pair always comes from the same envelope.
        // pass 0: the preserve target — the dry one, formants scaled by `formant_factor`;
        // pass 1: the wet one, warped by the splice rate (what the splice output is whitened by);
        // pass 2 (Throat ≠ 100 only): the wet one with the throat's move too
        let formant_k = formant_factor(self.formant_st);
        let passes = if formant_k == 1.0 { 2 } else { 3 };
        for pass in 0..passes {
            let warp = match pass {
                0 => formant_k,
                1 => rate,
                _ => rate * formant_k,
            };
            for k in 0..=half {
                let lg = if warp == 1.0 {
                    self.lpc_env[k]
                } else {
                    let src = k as f64 / warp;
                    if src >= half as f64 {
                        self.lpc_env[half]
                    } else {
                        let i0 = src as usize;
                        let t = src - i0 as f64;
                        self.lpc_env[i0] * (1.0 - t) + self.lpc_env[i0 + 1] * t
                    }
                };
                self.cep_spec[k] = Complex64::new(m::exp(2.0 * lg), 0.0);
            }
            self.cep_fft.inverse(&mut self.cep_spec, &mut self.cep_x);
            let out = match pass {
                0 => &mut self.lpc_k_fit,
                1 => &mut self.lpc_k_fit2,
                _ => &mut self.lpc_k_fit3,
            };
            if !lpc_levinson(
                &self.cep_x[..=LPC_P],
                out,
                &mut self.lpc_a_work,
                &mut self.lpc_at,
            ) {
                return false;
            }
        }
        self.lpc_k_dry_tgt = self.lpc_k_fit;
        self.lpc_k_wet_tgt = self.lpc_k_fit2;
        self.lpc_k_wt_tgt = if passes == 3 {
            self.lpc_k_fit3
        } else {
            self.lpc_k_fit2
        };
        true
    }

    /// Whiten the splice output by the wet envelope (FIR lattice), re-shape it by the dry one
    /// warped part-way back by `amt` (IIR lattice, reflection coefficients interpolated — always
    /// stable, and `amt = 0` is the same filter twice: identity). `rate` is the splice rate used.
    fn formant_restore(&mut self, s_l: f64, s_r: f64, amt: f64, rate: f64) -> (f64, f64) {
        let formant_on = self.formant_st.abs() > 0.005;
        if !(self.preserve > 0.0) && self.formant_amt == 0.0 && !formant_on {
            self.lpc_hop = 0;
            self.lpc_rate_sum = 0.0;
            self.lpc_have = false;
            self.lpc_env_have = false;
            return (s_l, s_r);
        }
        self.lpc_rate_sum += rate;
        self.lpc_hop += 1;
        if self.lpc_hop >= LPC_HOP {
            let r = self.lpc_rate_sum / LPC_HOP as f64;
            self.lpc_hop = 0;
            self.lpc_rate_sum = 0.0;
            if self.lpc_analyze(r) {
                if !self.lpc_have {
                    self.lpc_k_dry = self.lpc_k_dry_tgt;
                    self.lpc_k_wet = self.lpc_k_wet_tgt;
                    self.lpc_k_wt = self.lpc_k_wt_tgt;
                }
                // glide to the new fit in a straight line that lands as the next fit arrives:
                // a 2 ms step every hop was a 172 Hz staircase, sidebands H1 ± 172 Hz — under f0
                let inv = 1.0 / LPC_HOP as f64;
                for i in 0..LPC_P {
                    self.lpc_k_step[0][i] = (self.lpc_k_dry_tgt[i] - self.lpc_k_dry[i]) * inv;
                    self.lpc_k_step[1][i] = (self.lpc_k_wet_tgt[i] - self.lpc_k_wet[i]) * inv;
                    self.lpc_k_step[2][i] = (self.lpc_k_wt_tgt[i] - self.lpc_k_wt[i]) * inv;
                }
                self.lpc_k_left = LPC_HOP;
                self.lpc_have = true;
            }
        }
        if !self.lpc_have {
            return (s_l, s_r);
        }
        let a = if amt < 0.001 { 0.0 } else { amt };
        let step = self.lpc_k_left > 0;
        if step {
            self.lpc_k_left -= 1;
        }
        for i in 0..LPC_P {
            if step {
                self.lpc_k_dry[i] += self.lpc_k_step[0][i];
                self.lpc_k_wet[i] += self.lpc_k_step[1][i];
                self.lpc_k_wt[i] += self.lpc_k_step[2][i];
            }
            self.lpc_k_shape[i] = self.lpc_k_wt[i] + (self.lpc_k_dry[i] - self.lpc_k_wt[i]) * a;
        }

        let pre_l = s_l - LPC_PRE * self.lpc_pre_xl;
        self.lpc_pre_xl = s_l;
        let e_l = lattice_whiten(pre_l, &self.lpc_k_wet, &mut self.lat_w_l);
        let mut y_l =
            lattice_shape(e_l, &self.lpc_k_shape, &mut self.lat_s_l) + LPC_PRE * self.lpc_pre_yl;
        self.lpc_pre_yl = y_l;

        let pre_r = s_r - LPC_PRE * self.lpc_pre_xr;
        self.lpc_pre_xr = s_r;
        let e_r = lattice_whiten(pre_r, &self.lpc_k_wet, &mut self.lat_w_r);
        let mut y_r =
            lattice_shape(e_r, &self.lpc_k_shape, &mut self.lat_s_r) + LPC_PRE * self.lpc_pre_yr;
        self.lpc_pre_yr = y_r;

        let ga = self.lpc_gain_a;
        self.lpc_rms_s += (s_l * s_l + s_r * s_r - self.lpc_rms_s) * ga;
        self.lpc_rms_y += (y_l * y_l + y_r * y_r - self.lpc_rms_y) * ga;
        let mut g = 1.0;
        if self.lpc_rms_y > 1e-8 {
            g = m::sqrt(self.lpc_rms_s / self.lpc_rms_y);
        }
        if g > 2.0 {
            g = 2.0;
        } else if g < 0.5 {
            g = 0.5;
        }
        // preserve off and Throat at 100: the filter pair is the identity, pass the input
        if a == 0.0 && !formant_on {
            return (s_l, s_r);
        }
        y_l *= g;
        y_r *= g;
        (y_l, y_r)
    }

    // ───────── note law ─────────

    /// The splice rate for this sample: Retune (one-pole on the correction), Flex window, Amount,
    /// Natural Vibrato and Transpose, from the pitch measured at the splice's read position.
    fn retune_rate(&mut self, transpose: f64, amount: f64, alpha: f64) -> f64 {
        if !self.armed || self.onset_unity || self.edge_quiet {
            self.rt_c = 0.0;
            self.nv_have = false;
            self.rt_shift = 0.0;
            return 1.0;
        }
        if !self.track_ok {
            // a brief dropout mid-note keeps the correction it had; anything longer lets go
            if self.hop_land_active() {
                self.rt_shift = self.rt_c + transpose;
                return js_max(
                    FACT_MIN,
                    js_min(FACT_MAX, m::exp(self.rt_shift * (LN_2 / 12.0))),
                );
            }
            self.rt_c = 0.0;
            self.nv_have = false;
            self.rt_shift = 0.0;
            return 1.0;
        }
        let d = js_max(0.0, m::js_round(self.splice_delay) - READ_LOOK as f64) as i64;
        let rd = wrap_idx(self.cbiwr as i64 - d, N);
        let in_hz = if self.pe_ring[rd] > 1.0 {
            self.sr / self.pe_ring[rd]
        } else {
            self.inphinc * self.sr
        };
        // (Low Latency can't look `READ_LOOK` ahead: the read clamps to the newest estimate, a few
        // ms older than the audio. Extrapolating along the pitch velocity was tried and tracked
        // normal mode's output worse on real phrases, so it doesn't.)
        let det = hz_to_midi(in_hz);
        // Natural Vibrato acts on the *sung* vibrato (pitch minus its slow centre), before the
        // retune filter, as Pro 11's does
        let mut vib = 0.0;
        if self.vibrato != 0.0 {
            if !self.nv_have || (det - self.nv_center).abs() > 1.0 {
                self.nv_center = det;
                self.nv_have = true;
            }
            self.nv_center += (det - self.nv_center) * self.nv_alpha;
            vib = (self.nv_gain - 1.0) * (det - self.nv_center);
        }
        let sung = det + vib;
        // the target comes from the pitch as sung; only the error sees the boosted vibrato
        // a bypassed note gets no pull: the correction relaxes to zero along the same one-pole
        let note_err = if self.bypassed(det) {
            0.0
        } else {
            self.nearest_tgt(det, transpose, None) - transpose - sung
        };
        if note_err.abs() <= CORR_MAX_SEMI {
            let g =
                flex_window(100.0 * note_err.abs(), self.flex) * js_max(0.0, js_min(1.0, amount));
            self.rt_c += (note_err * g - self.rt_c) * alpha;
        }
        self.rt_shift = self.rt_c + transpose + vib;
        js_max(
            FACT_MIN,
            js_min(FACT_MAX, m::exp(self.rt_shift * (LN_2 / 12.0))),
        )
    }

    fn nearest_tgt(&self, det: f64, transpose: f64, ref_midi: Option<f64>) -> f64 {
        // Detune moves the whole grid: snap in the shifted frame, then shift back
        let off = self.detune_st;
        let mut tgt = if self.midi_follow && self.n_midi > 0 {
            nearest_midi_note(det - off, &self.midi_notes[..self.n_midi]) + off + transpose
        } else if self.any_bypass {
            nearest_scale_pick(det - off, self.key, self.scale_pcs(), &self.bypass).0
                + off
                + transpose
        } else {
            nearest_scale_midi(det - off, self.key, self.scale_pcs()) + off + transpose
        };
        if let Some(r) = ref_midi {
            tgt = octave_lock(tgt, r);
        }
        tgt
    }

    /// Is the note `det` is nearest to a bypassed one? (scale mode only; MIDI follow has none)
    fn bypassed(&self, det: f64) -> bool {
        self.any_bypass
            && !(self.midi_follow && self.n_midi > 0)
            && nearest_scale_pick(
                det - self.detune_st,
                self.key,
                self.scale_pcs(),
                &self.bypass,
            )
            .1
    }

    fn commit_target(&mut self, det: f64, transpose: f64) {
        self.committed_tgt = self.nearest_tgt(det, transpose, None);
    }

    fn sticky_retarget(&self, det: f64, transpose: f64) -> f64 {
        let sticky = self.committed_tgt;
        let fresh = self.nearest_tgt(det, transpose, Some(sticky));
        if (fresh - sticky).abs() < 0.25 {
            return sticky;
        }
        let toward = js_sign(fresh - sticky);
        let side = js_sign(det - sticky);
        if toward != 0.0 && side != 0.0 && toward != side {
            return sticky;
        }
        let d_s = (det - sticky).abs();
        let d_f = (det - fresh).abs();
        let scoop_toward = toward != 0.0 && self.signed_pitch_vel * toward >= RETARGET_RAW_VEL_ST_S;
        if scoop_toward && d_f < d_s {
            return fresh;
        }
        if d_f + STICKY_HYST_SEMI < d_s {
            return fresh;
        }
        sticky
    }

    fn set_unity_phases(&mut self, midi: f64) {
        let hz = midi_to_hz(midi);
        let inc = hz / self.sr;
        self.inphinc_tgt = inc;
        self.inphinc = inc;
    }
    /// The detection-rate note bookkeeping behind the retune: pitch velocity, the sticky
    /// committed target (its changes reset the note age that Humanize and the dropout hold
    /// read) and the input phase increment the retune falls back on. Returns `(det, tgt)`.
    fn apply_correction(&mut self, raw_midi: f64, transpose: f64) -> (f64, f64) {
        let dt_ms = self.detect_dt * 1000.0;
        if !self.have_raw_vel {
            self.prev_raw_vel = raw_midi;
            self.have_raw_vel = true;
            self.pitch_vel = 0.0;
            self.signed_pitch_vel = 0.0;
        } else {
            let d_st = (raw_midi - self.prev_raw_vel) / js_max(1e-4, self.detect_dt);
            self.signed_pitch_vel += (d_st - self.signed_pitch_vel) * 0.4;
            self.pitch_vel += (d_st.abs() - self.pitch_vel) * 0.4;
            self.prev_raw_vel = raw_midi;
        }
        self.locked_det = raw_midi;
        let det = raw_midi;
        self.det_midi = det;

        let tgt = if self.ever_locked {
            let t = self.sticky_retarget(det, transpose);
            if (t - self.committed_tgt).abs() >= 0.25 {
                self.in_run = self.note_age_ms < COMMIT_FAST_RUN_MS;
                self.note_age_ms = 0.0;
            }
            t
        } else {
            self.nearest_tgt(det, transpose, None)
        };
        self.committed_tgt = tgt;
        self.note_age_ms += dt_ms;
        let in_hz = if self.track_ok && self.period_samp > 1.0 {
            self.sr / self.period_samp
        } else {
            midi_to_hz(det)
        };
        self.inphinc_tgt = in_hz / self.sr;
        self.inphinc = self.inphinc_tgt;
        (det, tgt)
    }

    /// Mono analysis window: HP'd, ramp-weighted RMS over the last `N/2` samples.
    fn read_mono_window_rms(&mut self) {
        let n = N2;
        let mut idx = self.cbiwr as i64 - n as i64;
        if idx < 0 {
            idx += N as i64;
        }
        let r = self.hp_coeff;
        let (mut hp, mut prev, mut sum_sq) = (0.0f64, 0.0f64, 0.0f64);
        for i in 0..n {
            let j = ((idx + i as i64) % N as i64) as usize;
            let x = 0.5 * (self.cbi_l[j] as f64 + self.cbi_r[j] as f64);
            if i == 0 {
                prev = x;
                hp = 0.0;
            } else {
                hp = r * (hp + x - prev);
                prev = x;
            }
            let w = 0.35 + 0.65 * (i as f64 / (n - 1) as f64);
            let y = hp * w;
            sum_sq += y * y;
        }
        self.analysis_rms = m::sqrt(sum_sq / n as f64);
    }

    fn low_rate(&mut self, tracking: f64, transpose: f64) {
        if self.warmup > 0 {
            self.warmup -= DETECT_EVERY as i64;
            return;
        }
        // Tracking in Pro 11's units, 1–100 (100 = relaxed): 50 is the old default (tight ε),
        // 100 the loosest, 1 half as strict again.
        let t = js_max(1.0, js_min(100.0, tracking));
        self.eh_eps = if t <= 50.0 {
            0.5 * EH_EPS_TIGHT + 0.5 * EH_EPS_TIGHT * (t - 1.0) / 49.0
        } else {
            EH_EPS_TIGHT + (EH_EPS_LOOSE - EH_EPS_TIGHT) * (t - 50.0) / 50.0
        };
        self.read_mono_window_rms();
        let pe_eh = self.period_samp;
        let f0 = if self.track_ok && pe_eh > 1.0 {
            self.sr / pe_eh
        } else {
            0.0
        };
        let loud_enough = self.analysis_rms >= RMS_GATE;
        let f0 = if self.vo_now { f0 } else { 0.0 };
        if !loud_enough {
            self.edge_quiet_ms += self.detect_dt * 1000.0;
            if self.edge_quiet_ms >= EDGE_QUIET_MS {
                self.edge_quiet = true;
                self.in_run = false;
            }
        } else {
            self.edge_quiet_ms = 0.0;
            self.edge_quiet = false;
        }

        let mut det = self.det_midi;
        let tgt;

        if loud_enough && f0 > 0.0 {
            let mut midi = self.fold_into_range(hz_to_midi(f0));
            if self.have_pitch {
                midi = self.fold_into_range(midi);
                let prev = ain_dsp_core::js_or(self.locked_det, self.det_midi);
                let jump = (midi - prev).abs();
                if (11.0..=13.0).contains(&jump) {
                    self.jump_pending = false;
                    self.stable += 1;
                } else if jump > MAX_JUMP_SEMI
                    && !(self.jump_pending && (midi - self.jump_cand).abs() <= 1.5)
                {
                    // Unconfirmed leap: hold the note one detection.
                    self.jump_pending = true;
                    self.jump_cand = midi;
                    midi = prev;
                } else if jump > MAX_JUMP_SEMI {
                    self.jump_pending = false;
                    self.locked_det = midi;
                    self.det_midi = midi;
                    self.commit_target(midi, transpose);
                    self.stable = STABLE_NEED;
                } else {
                    self.jump_pending = false;
                    self.stable += 1;
                    midi = prev + (midi - prev) * 0.55;
                }
            } else {
                if self.stable == 0 {
                    self.det_midi = midi;
                    self.locked_det = midi;
                    self.stable = 1;
                } else if (midi - self.det_midi).abs() <= 1.5 {
                    self.det_midi += (midi - self.det_midi) * 0.5;
                    self.stable += 1;
                } else {
                    self.det_midi = midi;
                    self.stable = 1;
                }
                midi = self.det_midi;
                if self.stable >= STABLE_NEED {
                    self.have_pitch = true;
                    self.armed = true;
                    self.locked_det = midi;
                    self.commit_target(midi, transpose);
                    self.set_unity_phases(midi);
                    self.onset_unity = true;
                    self.onset_unity_ms = 0.0;
                    self.cold_start = true;
                    self.cold_start_ms = 0.0;
                    self.note_age_ms = 0.0;
                    self.in_run = false;
                    self.have_raw_vel = false;
                    self.pitch_vel = 0.0;
                    self.signed_pitch_vel = 0.0;
                }
            }
            self.voiced = true;
            self.unvoiced_n = 0;
            if self.armed {
                self.ever_locked = true;
                let c = self.apply_correction(midi, transpose);
                det = c.0;
                tgt = c.1;
            } else {
                self.set_unity_phases(midi);
                det = midi;
                self.det_midi = midi;
                tgt = nearest_scale_midi(midi, self.key, self.scale_pcs()) + transpose;
            }
        } else if loud_enough && self.armed && self.have_pitch {
            self.voiced = false;
            self.unvoiced_n += 1;
            if self.unvoiced_n >= UNVOICED_DROP {
                self.reset_correction_state(false);
            }
            det = self.locked_det;
            tgt = self.committed_tgt;
        } else {
            self.voiced = false;
            self.unvoiced_n += 1;
            self.stable = if self.stable - 1 > 0 {
                self.stable - 1
            } else {
                0
            };
            if self.unvoiced_n >= UNVOICED_DROP {
                self.reset_correction_state(false);
            } else if self.unvoiced_n > 6 && !self.detection_mode {
                self.eh_fail_to_detect();
            } else if self.unvoiced_n > 6 && self.track_ok {
                self.eh_drop_lock();
            }
            tgt = nearest_scale_midi(det, self.key, self.scale_pcs()) + transpose;
        }

        self.viz_tick += 1;
        if self.viz_tick >= VIZ_EVERY {
            self.viz_tick = 0;
            // what the retune is actually doing: the applied shift on top of the measured pitch
            let (t, o) = if self.armed && self.voiced {
                (self.nearest_tgt(det, transpose, None), det + self.rt_shift)
            } else {
                (tgt, det)
            };
            self.push_viz(det, t, o);
        }
    }

    // ───────── block ─────────

    /// One block. `in_r` may alias `in_l`; `out_r == None` is a mono output node.
    pub fn process(
        &mut self,
        in_l: &[f32],
        in_r: &[f32],
        out_l: &mut [f32],
        mut out_r: Option<&mut [f32]>,
        p: &Params,
    ) {
        let sr = self.sr;
        let mix0 = p.mix as f64;
        let amount = p.amount as f64;
        let tracking = p.tracking as f64;
        let transpose = p.transpose as f64;
        self.speed_ms = js_max(0.0, p.speed as f64);
        self.flex = p.flex as f64;
        self.humanize = p.humanize as f64;
        self.vibrato = p.vibrato as f64;
        if self.vibrato != self.nv_gain_for {
            self.nv_gain_for = self.vibrato;
            self.nv_gain = nat_vib_gain(self.vibrato);
        }
        self.preserve = p.preserve as f64;
        self.formant_st = js_max(-12.0, js_min(12.0, p.formant as f64));
        let a = js_max(415.3, js_min(466.2, p.detune as f64));
        self.detune_st = 12.0 * m::log(a / 440.0) / LN_2;
        self.low_latency = p.low_latency > 0.5;

        let formant_alpha = 1.0 - m::exp(-1.0 / js_max(1.0, (FORMANT_XFADE_MS / 1000.0) * sr));
        let dt_ms = 1000.0 / sr;
        let vo_alpha = 1.0 - m::exp(-1.0 / js_max(1.0, (VOICE_GATE_MS / 1000.0) * sr));
        let ll_alpha = 1.0 - m::exp(-1.0 / js_max(1.0, (LL_SMOOTH_MS / 1000.0) * sr));
        let rt_alpha = {
            let h = js_max(0.0, js_min(1.0, self.humanize));
            let sus = if self.pitch_vel < HUMANIZE_STEADY_VEL {
                js_max(
                    0.0,
                    js_min(
                        1.0,
                        (self.note_age_ms - HUMANIZE_SUSTAIN_MS) / HUMANIZE_RAMP_MS,
                    ),
                )
            } else {
                0.0
            };
            let tau_ms = RETUNE_TAU_PER_MS * self.speed_ms * (1.0 + HUMANIZE_TAU_GAIN * h * sus);
            if tau_ms < 0.5 {
                1.0
            } else {
                1.0 - m::exp(-1.0 / ((tau_ms / 1000.0) * sr))
            }
        };

        for i in 0..in_l.len() {
            let xl = ain_dsp_core::js_or_zero(in_l[i]);
            let xr = ain_dsp_core::js_or_zero(in_r[i]);
            self.cbi_l[self.cbiwr] = xl;
            self.cbi_r[self.cbiwr] = xr;
            if self.cbiwr.is_multiple_of(DETECT_EVERY) {
                self.low_rate(tracking, transpose);
            }
            self.eh_on_sample();
            self.pe_ring[self.cbiwr] = if self.track_ok { self.period_samp } else { 0.0 };
            self.voicing_on_sample();

            if self.low_latency {
                if self.track_ok && self.period_samp > 1.0 {
                    let tgt = js_max(
                        LL_MIN,
                        js_min(
                            N2 as f64,
                            LL_PERIODS * Self::clamp_pe(self.period_samp) + LL_PAD,
                        ),
                    );
                    self.ll_center += (tgt - self.ll_center) * ll_alpha;
                }
            } else {
                self.ll_center = N2 as f64;
            }
            let center = self.splice_center();
            let (dry_l, dry_r) = if self.dry_d == N2 as f64 && center == N2 as f64 {
                let dry_idx = wrap_idx(self.cbiwr as i64 - N2 as i64, N);
                (self.cbi_l[dry_idx] as f64, self.cbi_r[dry_idx] as f64)
            } else {
                let e = center - self.dry_d;
                self.dry_d += js_max(-LL_DRY_SLEW, js_min(LL_DRY_SLEW, e));
                if (self.dry_d - N2 as f64).abs() < LL_DRY_SLEW && center == N2 as f64 {
                    self.dry_d = N2 as f64;
                }
                let indd = self.cbiwr as f64 - self.dry_d;
                (cubic_at(&self.cbi_l, indd), cubic_at(&self.cbi_r, indd))
            };

            if self.on {
                if self.track_ok && self.period_samp > 1.0 {
                    self.inphinc_tgt = 1.0 / self.period_samp;
                }
                self.inphinc = self.inphinc_tgt;
                if self.cold_start {
                    self.cold_start_ms += 1000.0 / sr;
                    if self.cold_start_ms >= COLD_START_MS {
                        self.cold_start = false;
                    }
                }
                if self.onset_unity {
                    self.onset_unity_ms += 1000.0 / sr;
                    if self.onset_unity_ms >= ONSET_SPLICE_MS
                        || self.onset_unity_ms >= ONSET_UNITY_MAX_MS
                    {
                        self.onset_unity = false;
                    }
                }
                if !(self.inphinc > 1e-6) || !(self.inphinc < 0.5) {
                    self.inphinc = AREF / sr;
                }
            } else {
                self.rt_c = 0.0;
                self.reset_cycle_splice();
                self.note_age_ms = 0.0;
                self.in_run = false;
                self.cold_start = false;
                self.cold_start_ms = 0.0;
                self.have_raw_vel = false;
                self.pitch_vel = 0.0;
                self.signed_pitch_vel = 0.0;
                self.edge_quiet = false;
                self.edge_quiet_ms = 0.0;
                self.onset_unity = false;
                self.onset_unity_ms = 0.0;
                self.armed = false;
                self.stable = 0;
                self.ever_locked = false;
            }

            let (out_ll, out_rr) = if self.on {
                let splice_rate = self.retune_rate(transpose, amount, rt_alpha);
                let rd = wrap_idx(
                    self.cbiwr as i64 - m::js_round(self.splice_delay) as i64
                        + js_min(VOICE_LOOK as f64, m::js_round(self.splice_delay)) as i64,
                    N,
                );
                let share = self.vo_ring[rd];
                if self.vo_read && share < VOICE_OFF {
                    self.vo_read = false;
                } else if !self.vo_read && share > VOICE_ON {
                    self.vo_read = true;
                }
                let g_tgt = if self.vo_read { 1.0 } else { 0.0 };
                self.vo_gate += (g_tgt - self.vo_gate) * vo_alpha;
                if self.vo_gate > 1.0 - 1e-6 {
                    self.vo_gate = 1.0;
                } else if self.vo_gate < 1e-6 {
                    self.vo_gate = 0.0;
                }
                let splice_rate = if self.vo_gate >= 1.0 || splice_rate == 1.0 {
                    splice_rate
                } else if self.vo_gate <= 0.0 {
                    1.0
                } else {
                    m::exp(self.vo_gate * m::log(splice_rate))
                };
                let (s_l, s_r) = self.cycle_splice_sample(splice_rate);
                let shift_cents = if splice_rate > 1e-12 {
                    ((1200.0 * m::log(splice_rate)) / LN_2).abs()
                } else {
                    0.0
                };
                let hard_close = self.onset_unity || self.edge_quiet || !self.armed;
                let live = self.track_ok && self.armed && !self.onset_unity && !self.edge_quiet;
                if hard_close {
                    self.formant_open = false;
                    self.formant_live_hold_ms = 0.0;
                } else if live && (self.formant_open || shift_cents >= FORMANT_SHIFT_MIN_CENTS) {
                    // open whenever the voice is tracked and something is shifting — not only
                    // once the retune has settled: on real singing (vibrato, drift) it rarely
                    // settles, so the gate sat shut and 35–60 % of a Transpose's formant move
                    // leaked through (synthetic steady vowels never showed it).
                    self.formant_open = true;
                    self.formant_live_hold_ms = FORMANT_LIVE_HOLD_MS;
                } else if self.formant_open && !live {
                    self.formant_live_hold_ms -= dt_ms;
                    if self.formant_live_hold_ms <= 0.0 {
                        self.formant_open = false;
                        self.formant_live_hold_ms = 0.0;
                    }
                }
                let tgt_amt = if self.formant_open {
                    self.preserve
                } else {
                    0.0
                };
                self.formant_amt += (tgt_amt - self.formant_amt) * formant_alpha;
                if self.formant_amt < 1e-4 {
                    self.formant_amt = 0.0;
                }
                let f_amt = self.formant_amt * self.vo_gate;
                let (mut wet_l, mut wet_r) = self.formant_restore(s_l, s_r, f_amt, splice_rate);
                wet_l = wet_l.clamp(-1.5, 1.5);
                wet_r = wet_r.clamp(-1.5, 1.5);
                let mix = mix0;
                if mix < 0.0001 {
                    (dry_l, dry_r)
                } else if mix > 0.995 {
                    (wet_l, wet_r)
                } else {
                    (
                        dry_l * (1.0 - mix) + wet_l * mix,
                        dry_r * (1.0 - mix) + wet_r * mix,
                    )
                }
            } else {
                (dry_l, dry_r)
            };
            out_l[i] = out_ll as f32;
            if let Some(o) = out_r.as_deref_mut() {
                o[i] = out_rr as f32;
            }

            self.cbiwr += 1;
            if self.cbiwr >= N {
                self.cbiwr = 0;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scale_math_matches_js() {
        // values from the JS functions themselves
        assert_eq!(nearest_scale_midi(61.3, 0.0, Scale::Major.pcs()), 62.0);
        assert_eq!(
            nearest_scale_midi(-0.4, 0.0, Scale::Major.pcs()),
            -1.4432899320127035e-15
        );
        assert_eq!(octave_lock(73.0, 60.0), 61.0);
        assert_eq!(nearest_midi_note(62.4, &[0.0, 7.0]), 60.0);
    }

    #[test]
    fn js_read_fractional_is_nan() {
        let b = [1.0f32, 2.0, 3.0, 4.0];
        assert_eq!(js_read(&b, -1.0), 4.0);
        assert!(js_read(&b, 1.5).is_nan());
    }

    #[test]
    fn lattice_whiten_then_shape_is_identity() {
        let mut k = [0.0f64; LPC_P];
        for (i, v) in k.iter_mut().enumerate() {
            *v = 0.9 * ((i as f64 * 1.7).sin()) * 0.93f64.powi(i as i32);
        }
        let (mut bw, mut bs) = ([0.0f64; LPC_P], [0.0f64; LPC_P]);
        let mut worst = 0.0f64;
        for n in 0..4000 {
            let x = ((n as f64) * 0.031).sin() + 0.3 * ((n as f64) * 0.47).cos();
            let y = lattice_shape(lattice_whiten(x, &k, &mut bw), &k, &mut bs);
            worst = worst.max((y - x).abs());
        }
        assert!(worst < 1e-9, "{worst}");
    }
}
