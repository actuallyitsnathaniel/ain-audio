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
//! Lockstep-verified against the JS processor (`scripts/centinel-lockstep.mjs`: same inputs, the
//! JS's transcendental `Math` functions bound to the same libm, bit-exact output).

// JS-faithful NaN guards: `!(x > y)` is true for NaN, which `x <= y` is not.
#![allow(clippy::neg_cmp_op_on_partial_ord, clippy::manual_clamp)]

use ain_dsp_core::m;
use core::f64::consts::{LN_2, PI};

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
const EH_REFINE_EVERY: u32 = 5;
const EH_EPS_TIGHT: f64 = 0.1;
const EH_EPS_LOOSE: f64 = 0.4;
const EH_DS_BUF: usize = 256;
const EH_MAX_REL_STEP: f64 = 0.18;
const EH_FAIL_NEED: u32 = 2;
const EH_RUN_HOLD_MS: f64 = 24.0;
const EH_RUN_PE_TAU_MS: f64 = 6.0;
const LPC_P: usize = 16;
const CEP_N: usize = 1024;
const CEP_LIFT: usize = 30;
const LPC_WIN: usize = CEP_N;
const LPC_HOP: u32 = 512;
const LPC_PRE: f64 = 0.97;
const LPC_KMAX: f64 = 0.995;
const LPC_BW: f64 = 0.96;
const FORMANT_SHIFT_MIN_CENTS: f64 = 8.0;
const FORMANT_SETTLE_CENTS: f64 = 8.0;
const FORMANT_SETTLE_HOLD_CENTS: f64 = 18.0;
const FORMANT_XFADE_MS: f64 = 40.0;
const FORMANT_LIVE_HOLD_MS: f64 = 40.0;
const LPC_GAIN_TAU_MS: f64 = 28.0;
const LPC_K_TAU_MS: f64 = 28.0;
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
const WITHIN_NOTE_SOFT_CENTS: f64 = 40.0;
const ONSET_SPLICE_MS: f64 = 18.0;
const ONSET_UNITY_MAX_MS: f64 = 260.0;
const COLD_START_MS: f64 = 400.0;
const VIB_LEAVE_SCALE: f64 = 0.5;
const VIB_RESID_MAX_SEMI: f64 = 0.38;
const VIB_RESID_SLEW_MS: f64 = 18.0;
const VIB_GATE_FULL: f64 = 0.55;
const VIB_GATE_SLEW_MS: f64 = 14.0;
const HUMANIZE_SUSTAIN_MS: f64 = 100.0;
const HUMANIZE_RAMP_MS: f64 = 120.0;
const HUMANIZE_EXTRA_MS: f64 = 190.0;
const COMMIT_FAST_MS: f64 = 40.0;
const COMMIT_FAST_SPEED_MS: f64 = 8.0;
const COMMIT_FAST_ISOLATED_FRAC: f64 = 0.7;
const COMMIT_FAST_RUN_MS: f64 = 160.0;
const COMMIT_FAST_RUN_FRAC: f64 = 0.85;
const HUMANIZE_OFF_CENTER_CENTS: f64 = 8.0;
const CENTER_LOCK_AGE_MS: f64 = 22.0;
const CENTER_LOCK_SETTLE_CENTS: f64 = 32.0;
const LOOSE_HOLD_LO_CENTS: f64 = 8.0;
const LOOSE_HOLD_HI_CENTS: f64 = 55.0;
const LOOSE_HOLD_SPEED_MS: f64 = 6.0;
const STABLE_VEL_ST_S: f64 = 2.8;
const SCOOP_VEL_ST_S: f64 = 4.5;
const STABLE_PITCH_MS: f64 = 28.0;
const VIB_CENTER_MS: f64 = 110.0;
/// The want applied at the read position is the one decided this many samples ago (one analysis
/// hop). Decisions come from the newest input, ~`N2` ahead of the read position, so this leaves a
/// lookahead of ~`N2 − WANT_DELAY` samples: about one Retune Speed at the pop setting.
const WANT_DELAY: usize = DETECT_EVERY;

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
    pub formant: f32,
    pub transpose: f32,
}

impl Params {
    pub const COUNT: usize = 9;
    pub fn from_slice(p: &[f32]) -> Self {
        Self {
            mix: p[0],
            amount: p[1],
            speed: p[2],
            flex: p[3],
            humanize: p[4],
            vibrato: p[5],
            tracking: p[6],
            formant: p[7],
            transpose: p[8],
        }
    }
}

impl Default for Params {
    /// The JS descriptor defaults.
    fn default() -> Self {
        Self {
            mix: 1.0,
            amount: 1.0,
            speed: 25.0,
            flex: 0.0,
            humanize: 0.0,
            vibrato: 0.0,
            tracking: 1.0,
            formant: 0.0,
            transpose: 0.0,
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

fn flex_correction_strength(abs_err: f64, flex_cents: f64) -> f64 {
    let f = js_max(0.0, js_min(100.0, flex_cents));
    if f < 0.5 {
        return 1.0;
    }
    let u = f / 100.0;
    let radius = 0.5 * (1.0 - 0.8 * u);
    if abs_err >= radius {
        return 0.0;
    }
    let x = abs_err / js_max(1e-6, radius);
    (1.0 - x) * (1.0 - x)
}

fn pull_toward(det: f64, tgt: f64, amount: f64, flex_cents: f64) -> f64 {
    let err = tgt - det;
    let amt = js_max(0.0, js_min(1.0, amount));
    det + err * amt * flex_correction_strength(err.abs(), flex_cents)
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

/// Levinson–Durbin on `f32` storage (JS `lpcLevinson`). `false` on silence / instability.
fn lpc_levinson(r: &[f32], k: &mut [f32], a: &mut [f32], at: &mut [f32]) -> bool {
    let p = LPC_P;
    let mut e = r[0] as f64;
    if !(e > 1e-10) {
        return false;
    }
    a[0] = 1.0;
    for v in a.iter_mut().take(p + 1).skip(1) {
        *v = 0.0;
    }
    for mm in 1..=p {
        let mut acc = r[mm] as f64;
        for j in 1..mm {
            acc += a[j] as f64 * r[mm - j] as f64;
        }
        let mut km = -acc / e;
        if km > LPC_KMAX {
            km = LPC_KMAX;
        } else if km < -LPC_KMAX {
            km = -LPC_KMAX;
        }
        k[mm - 1] = km as f32;
        for j in 1..mm {
            at[j] = (a[j] as f64 + km * a[mm - j] as f64) as f32;
        }
        a[1..mm].copy_from_slice(&at[1..mm]);
        a[mm] = km as f32;
        e *= 1.0 - km * km;
        if !(e > 1e-12) {
            return false;
        }
    }
    true
}

/// Reflection coefficients → LPC polynomial (JS `lpcKToA`).
fn lpc_k_to_a(k: &[f32; LPC_P], a: &mut [f32; LPC_P + 1], at: &mut [f32; LPC_P + 1]) {
    a[0] = 1.0;
    for v in a.iter_mut().skip(1) {
        *v = 0.0;
    }
    for mm in 1..=LPC_P {
        let km = k[mm - 1] as f64;
        for j in 1..mm {
            at[j] = (a[j] as f64 + km * a[mm - j] as f64) as f32;
        }
        a[1..mm].copy_from_slice(&at[1..mm]);
        a[mm] = km as f32;
    }
}

/// `e = x + Σ a[i+1]·z[i]`, then shift `x` into `z` (`f32` state).
#[inline]
fn lpc_whiten(x: f64, a: &[f32; LPC_P + 1], z: &mut [f32; LPC_P]) -> f64 {
    let mut e = x;
    for i in 0..LPC_P {
        e += a[i + 1] as f64 * z[i] as f64;
    }
    z.copy_within(0..LPC_P - 1, 1);
    z[0] = x as f32;
    e
}

/// `y = e − Σ a[i+1]·z[i]`, then shift `y` into `z` (`f32` state).
#[inline]
fn lpc_shape(e: f64, a: &[f32; LPC_P + 1], z: &mut [f32; LPC_P]) -> f64 {
    let mut y = e;
    for i in 0..LPC_P {
        y -= a[i + 1] as f64 * z[i] as f64;
    }
    z.copy_within(0..LPC_P - 1, 1);
    z[0] = y as f32;
    y
}

/// Twiddles for [`fft_radix2`], per stage, generated by the JS's own recurrence
/// (`w ← w·wlen` from `wlen = e^{∓2πi/len}`), so the values are identical to what the JS computes
/// inside its loops — just not recomputed every call.
struct Twiddles {
    /// forward then inverse: `CEP_N − 1` (re, im) pairs each, stage by stage
    fwd: Vec<(f64, f64)>,
    inv: Vec<(f64, f64)>,
}

impl Twiddles {
    fn new(n: usize) -> Self {
        let make = |inverse: bool| {
            let mut v = Vec::with_capacity(n);
            let mut len = 2;
            while len <= n {
                let ang = ((if inverse { 2.0 } else { -2.0 }) * PI) / len as f64;
                let (wlen_re, wlen_im) = (m::cos(ang), m::sin(ang));
                let (mut w_re, mut w_im) = (1.0f64, 0.0f64);
                for _ in 0..len >> 1 {
                    v.push((w_re, w_im));
                    let n_re = w_re * wlen_re - w_im * wlen_im;
                    w_im = w_re * wlen_im + w_im * wlen_re;
                    w_re = n_re;
                }
                len <<= 1;
            }
            v
        };
        Self {
            fwd: make(false),
            inv: make(true),
        }
    }
}

/// In-place radix-2 FFT on `f32` storage (JS `fftRadix2` over `Float32Array`s): each butterfly
/// computes in `f64` and stores `f32`, like the JS. Bit-identical to the JS loop.
fn fft_radix2(re: &mut [f32], im: &mut [f32], inverse: bool, tw: &Twiddles) {
    let n = re.len();
    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let table = if inverse { &tw.inv } else { &tw.fwd };
    let mut len = 2;
    let mut t0 = 0;
    while len <= n {
        let half = len >> 1;
        let w = &table[t0..t0 + half];
        for (rc, ic) in re.chunks_exact_mut(len).zip(im.chunks_exact_mut(len)) {
            let (ra, rb) = rc.split_at_mut(half);
            let (ia, ib) = ic.split_at_mut(half);
            for jj in 0..half {
                let (w_re, w_im) = w[jj];
                let u_re = ra[jj] as f64;
                let u_im = ia[jj] as f64;
                let (b_re, b_im) = (rb[jj] as f64, ib[jj] as f64);
                let v_re = b_re * w_re - b_im * w_im;
                let v_im = b_re * w_im + b_im * w_re;
                ra[jj] = (u_re + v_re) as f32;
                ia[jj] = (u_im + v_im) as f32;
                rb[jj] = (u_re - v_re) as f32;
                ib[jj] = (u_im - v_im) as f32;
            }
        }
        t0 += half;
        len <<= 1;
    }
    if inverse {
        let inv = 1.0 / n as f64;
        for (r, i) in re.iter_mut().zip(im.iter_mut()) {
            *r = (*r as f64 * inv) as f32;
            *i = (*i as f64 * inv) as f32;
        }
    }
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
    midi_follow: bool,
    midi_notes: [f64; MAX_MIDI_NOTES],
    n_midi: usize,
    f_min: f64,
    f_max: f64,

    // ratio chain
    inphinc: f64,
    inphinc_tgt: f64,
    phincfact: f64,
    phinc_slew: f64,
    r_star: f64,

    // splice
    splice_delay: f64,
    splice_init: bool,
    splice_xf: f64,
    splice_xf_n: f64,
    splice_xf_delay: f64,
    splice_pe_last: f64,
    splice_clean: bool,

    // LPC
    lpc_r: [f32; LPC_P + 1],
    lpc_a_work: [f32; LPC_P + 1],
    lpc_at: [f32; LPC_P + 1],
    cep_re: Vec<f32>,
    cep_im: Vec<f32>,
    cep_hann: Vec<f32>,
    twiddles: Twiddles,
    lpc_k_dry: [f32; LPC_P],
    lpc_k_wet: [f32; LPC_P],
    lpc_k_dry_tgt: [f32; LPC_P],
    lpc_k_wet_tgt: [f32; LPC_P],
    lpc_k_fit: [f32; LPC_P],
    lpc_a_dry: [f32; LPC_P + 1],
    lpc_a_wet: [f32; LPC_P + 1],
    lpc_zx_l: [f32; LPC_P],
    lpc_zx_r: [f32; LPC_P],
    lpc_zy_l: [f32; LPC_P],
    lpc_zy_r: [f32; LPC_P],
    lpc_wet_l: Vec<f32>,
    lpc_wet_r: Vec<f32>,
    lpc_wet_wr: usize,
    lpc_hop: u32,
    lpc_pre_xl: f64,
    lpc_pre_xr: f64,
    lpc_pre_yl: f64,
    lpc_pre_yr: f64,
    lpc_have: bool,
    lpc_k_alpha: f64,
    lpc_gain_a: f64,
    lpc_rms_s: f64,
    lpc_rms_y: f64,
    formant_amt: f64,
    formant_open: bool,
    formant_live_hold_ms: f64,

    // note state
    onset_unity: bool,
    onset_unity_ms: f64,
    det_midi: f64,
    tgt_midi: f64,
    out_midi: f64,
    corr_midi: f64,
    locked_det: f64,
    period_samp: f64,
    period_midi: f64,
    track_ok: bool,
    committed_want: f64,
    committed_tgt: f64,
    natural_tgt: f64,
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
    eff_speed_ms: f64,
    humanize: f64,
    flex_cents: f64,
    vibrato: f64,
    formant: f64,
    note_age_ms: f64,
    in_run: bool,
    vib_center: f64,
    vib_semi_slew: f64,
    vib_gate_slew: f64,
    vib_offset: f64,
    pitch_vel: f64,
    signed_pitch_vel: f64,
    prev_raw_vel: f64,
    have_raw_vel: bool,
    stable_pitch_ms: f64,
    cold_start: bool,
    cold_start_ms: f64,
    audible_want: f64,
    want_tgt: f64,
    viz_tick: u32,
    warmup: i64,
    detect_dt: f64,

    viz_det: [f32; VIZ_BINS],
    viz_tgt: [f32; VIZ_BINS],
    viz_out: [f32; VIZ_BINS],
    viz_seq: u32,
    /// Per-sample histories (ring position = `cbiwr`): the E/H period (0 = no lock), the
    /// sounding want and the natural target, so the ratio applied to the audio the splice reads
    /// uses *that* audio's period, not the newest input's (see `WANT_DELAY`).
    pe_ring: Vec<f64>,
    want_ring: Vec<f64>,
    nat_ring: Vec<f64>,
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
}

impl Centinel {
    /// All memory is allocated here.
    pub fn new(sample_rate: f64) -> Self {
        let sr = sample_rate;
        let mut cep_hann = vec![0.0f32; CEP_N];
        for (i, h) in cep_hann.iter_mut().enumerate() {
            *h = (0.5 * (1.0 - m::cos((2.0 * PI * i as f64) / CEP_N as f64))) as f32;
        }
        let mut lpc_a_dry = [0.0f32; LPC_P + 1];
        lpc_a_dry[0] = 1.0;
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
            midi_follow: false,
            midi_notes: [0.0; MAX_MIDI_NOTES],
            n_midi: 0,
            f_min: F_MIN_DEFAULT,
            f_max: F_MAX_DEFAULT,
            inphinc: AREF / sr,
            inphinc_tgt: AREF / sr,
            phincfact: 1.0,
            phinc_slew: 1.0,
            r_star: 1.0,
            splice_delay: N2 as f64,
            splice_init: false,
            splice_xf: 0.0,
            splice_xf_n: 24.0,
            splice_xf_delay: N2 as f64,
            splice_pe_last: 0.0,
            splice_clean: false,
            lpc_r: [0.0; LPC_P + 1],
            lpc_a_work: [0.0; LPC_P + 1],
            lpc_at: [0.0; LPC_P + 1],
            cep_re: vec![0.0; CEP_N],
            cep_im: vec![0.0; CEP_N],
            cep_hann,
            twiddles: Twiddles::new(CEP_N),
            lpc_k_dry: [0.0; LPC_P],
            lpc_k_wet: [0.0; LPC_P],
            lpc_k_dry_tgt: [0.0; LPC_P],
            lpc_k_wet_tgt: [0.0; LPC_P],
            lpc_k_fit: [0.0; LPC_P],
            lpc_a_dry,
            lpc_a_wet: lpc_a_dry,
            lpc_zx_l: [0.0; LPC_P],
            lpc_zx_r: [0.0; LPC_P],
            lpc_zy_l: [0.0; LPC_P],
            lpc_zy_r: [0.0; LPC_P],
            lpc_wet_l: vec![0.0; LPC_WIN],
            lpc_wet_r: vec![0.0; LPC_WIN],
            lpc_wet_wr: 0,
            lpc_hop: 0,
            lpc_pre_xl: 0.0,
            lpc_pre_xr: 0.0,
            lpc_pre_yl: 0.0,
            lpc_pre_yr: 0.0,
            lpc_have: false,
            lpc_k_alpha: 1.0 - m::exp(-1.0 / js_max(1.0, (LPC_K_TAU_MS / 1000.0) * sr)),
            lpc_gain_a: 1.0 - m::exp(-1.0 / js_max(1.0, (LPC_GAIN_TAU_MS / 1000.0) * sr)),
            lpc_rms_s: 1e-6,
            lpc_rms_y: 1e-6,
            formant_amt: 0.0,
            formant_open: false,
            formant_live_hold_ms: 0.0,
            onset_unity: false,
            onset_unity_ms: 0.0,
            det_midi: 60.0,
            tgt_midi: 60.0,
            out_midi: 60.0,
            corr_midi: 60.0,
            locked_det: 60.0,
            period_samp: 0.0,
            period_midi: 60.0,
            track_ok: false,
            committed_want: 60.0,
            committed_tgt: 60.0,
            natural_tgt: 60.0,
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
            eff_speed_ms: 0.0,
            humanize: 0.0,
            flex_cents: 0.0,
            vibrato: 0.0,
            formant: 0.0,
            note_age_ms: 0.0,
            in_run: false,
            vib_center: 60.0,
            vib_semi_slew: 0.0,
            vib_gate_slew: 0.0,
            vib_offset: 0.0,
            pitch_vel: 0.0,
            signed_pitch_vel: 0.0,
            prev_raw_vel: 60.0,
            have_raw_vel: false,
            stable_pitch_ms: 0.0,
            cold_start: false,
            cold_start_ms: 0.0,
            audible_want: 60.0,
            want_tgt: 60.0,
            viz_tick: 0,
            warmup: N as i64,
            detect_dt: DETECT_EVERY as f64 / sr,
            viz_det: [n0; VIZ_BINS],
            viz_tgt: [n0; VIZ_BINS],
            viz_out: [n0; VIZ_BINS],
            viz_seq: 0,
            pe_ring: vec![0.0; N],
            want_ring: vec![60.0; N],
            nat_ring: vec![60.0; N],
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
        }
    }

    /// Latency in samples: the dry tap / nominal splice delay (`N/2`).
    pub fn latency_samples(&self) -> usize {
        N2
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
        self.stable_pitch_ms = 0.0;
        self.edge_quiet = false;
        self.edge_quiet_ms = 0.0;
        self.onset_unity = false;
        self.onset_unity_ms = 0.0;
        self.phincfact = 1.0;
        self.phinc_slew = 1.0;
        self.r_star = 1.0;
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
        self.tgt_midi = 60.0;
        self.out_midi = 60.0;
        self.corr_midi = 60.0;
        self.locked_det = 60.0;
        self.committed_want = 60.0;
        self.committed_tgt = 60.0;
        self.natural_tgt = 60.0;
        self.audible_want = 60.0;
        self.want_tgt = 60.0;
        self.vib_center = 60.0;
        self.vib_semi_slew = 0.0;
        self.vib_gate_slew = 0.0;
        self.vib_offset = 0.0;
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
        self.splice_delay = N2 as f64;
        self.splice_init = false;
        self.splice_xf = 0.0;
        self.splice_xf_delay = N2 as f64;
        self.splice_pe_last = 0.0;
        self.lpc_reset();
        self.splice_clean = true;
    }

    fn lpc_reset(&mut self) {
        self.lpc_k_dry.fill(0.0);
        self.lpc_k_wet.fill(0.0);
        self.lpc_k_dry_tgt.fill(0.0);
        self.lpc_k_wet_tgt.fill(0.0);
        self.lpc_a_dry.fill(0.0);
        self.lpc_a_wet.fill(0.0);
        self.lpc_a_dry[0] = 1.0;
        self.lpc_a_wet[0] = 1.0;
        self.lpc_zx_l.fill(0.0);
        self.lpc_zx_r.fill(0.0);
        self.lpc_zy_l.fill(0.0);
        self.lpc_zy_r.fill(0.0);
        self.lpc_wet_l.fill(0.0);
        self.lpc_wet_r.fill(0.0);
        self.lpc_wet_wr = 0;
        self.lpc_hop = 0;
        self.lpc_pre_xl = 0.0;
        self.lpc_pre_xr = 0.0;
        self.lpc_pre_yl = 0.0;
        self.lpc_pre_yr = 0.0;
        self.lpc_have = false;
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
                self.audible_want = octave_lock(self.audible_want, pm);
                self.want_tgt = octave_lock(self.want_tgt, pm);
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
        if !keep_rate {
            self.phincfact = 1.0;
            self.phinc_slew = 1.0;
            self.r_star = 1.0;
        }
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

    fn cycle_splice_sample(&mut self, rate: f64) -> (f64, f64) {
        self.splice_clean = false;
        if !self.splice_init {
            self.splice_delay = N2 as f64;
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
        if !self.vo_read && self.splice_xf <= 0.0 {
            let e = m::js_round(self.splice_delay) - self.splice_delay;
            self.splice_delay += js_max(-VOICE_SNAP, js_min(VOICE_SNAP, e));
        }
        let min_d = js_max(pe * 0.35, N2 as f64 - pe);
        let max_d = js_min(N as f64 - pe - 4.0, N2 as f64 + pe);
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

    /// Cepstrally smoothed autocorrelation → Levinson → bandwidth-expanded reflection coeffs.
    /// `which`: 0 = dry input ring at `cbiwr − N2`, 1 = wet ring at its write head.
    fn lpc_fit(&mut self, wet: bool) -> bool {
        let (wr, n_buf) = if wet {
            (self.lpc_wet_wr as i64 - 1, LPC_WIN)
        } else {
            (self.cbiwr as i64 - N2 as i64, N)
        };
        for i in 0..CEP_N {
            let j = wrap_idx(wr - (CEP_N - 1 - i) as i64, n_buf);
            let x = if wet {
                self.lpc_wet_l[j]
            } else {
                self.cbi_l[j]
            } as f64;
            self.cep_re[i] = (x * self.cep_hann[i] as f64) as f32;
            self.cep_im[i] = 0.0;
        }
        let (re, im, tw) = (&mut self.cep_re, &mut self.cep_im, &self.twiddles);
        fft_radix2(re, im, false, tw);
        let half = CEP_N >> 1;
        re[0] = m::log((re[0] as f64).abs() + 1e-12) as f32;
        im[0] = 0.0;
        for k in 1..half {
            let mag = m::js_hypot(re[k] as f64, im[k] as f64) + 1e-12;
            let lg = m::log(mag) as f32;
            re[k] = lg;
            re[CEP_N - k] = lg;
            im[k] = 0.0;
            im[CEP_N - k] = 0.0;
        }
        re[half] = m::log((re[half] as f64).abs() + 1e-12) as f32;
        im[half] = 0.0;
        fft_radix2(re, im, true, tw);
        for i in CEP_LIFT + 1..CEP_N - CEP_LIFT {
            re[i] = 0.0;
            im[i] = 0.0;
        }
        im.fill(0.0);
        fft_radix2(re, im, false, tw);
        for k in 0..=half {
            let pwr = m::exp(2.0 * re[k] as f64) as f32;
            re[k] = pwr;
            if k > 0 && k < half {
                re[CEP_N - k] = pwr;
            }
            im[k] = 0.0;
            if k > 0 {
                im[CEP_N - k] = 0.0;
            }
        }
        im[half] = 0.0;
        fft_radix2(re, im, true, tw);
        self.lpc_r.copy_from_slice(&re[..=LPC_P]);
        if !lpc_levinson(
            &self.lpc_r,
            &mut self.lpc_k_fit,
            &mut self.lpc_a_work,
            &mut self.lpc_at,
        ) {
            return false;
        }
        let mut bw = LPC_BW;
        let tgt = if wet {
            &mut self.lpc_k_wet_tgt
        } else {
            &mut self.lpc_k_dry_tgt
        };
        for (t, &k) in tgt.iter_mut().zip(&self.lpc_k_fit) {
            *t = (k as f64 * bw) as f32;
            bw *= LPC_BW;
        }
        true
    }

    fn formant_restore(&mut self, s_l: f64, s_r: f64, amt: f64) -> (f64, f64) {
        self.lpc_wet_l[self.lpc_wet_wr] = s_l as f32;
        self.lpc_wet_r[self.lpc_wet_wr] = s_r as f32;
        self.lpc_wet_wr += 1;
        if self.lpc_wet_wr >= LPC_WIN {
            self.lpc_wet_wr = 0;
        }
        self.lpc_hop += 1;
        if self.lpc_hop >= LPC_HOP {
            self.lpc_hop = 0;
            let dry_ok = self.lpc_fit(false);
            let wet_ok = self.lpc_fit(true);
            if dry_ok && wet_ok {
                self.lpc_have = true;
            }
        }
        if !self.lpc_have {
            return (s_l, s_r);
        }
        let ka = self.lpc_k_alpha;
        for i in 0..LPC_P {
            let d = self.lpc_k_dry[i] as f64;
            self.lpc_k_dry[i] = (d + (self.lpc_k_dry_tgt[i] as f64 - d) * ka) as f32;
            let w = self.lpc_k_wet[i] as f64;
            self.lpc_k_wet[i] = (w + (self.lpc_k_wet_tgt[i] as f64 - w) * ka) as f32;
        }
        lpc_k_to_a(&self.lpc_k_dry, &mut self.lpc_a_dry, &mut self.lpc_at);
        lpc_k_to_a(&self.lpc_k_wet, &mut self.lpc_a_wet, &mut self.lpc_at);

        let pre_l = s_l - LPC_PRE * self.lpc_pre_xl;
        self.lpc_pre_xl = s_l;
        let mut y_l = lpc_shape(
            lpc_whiten(pre_l, &self.lpc_a_wet, &mut self.lpc_zx_l),
            &self.lpc_a_dry,
            &mut self.lpc_zy_l,
        ) + LPC_PRE * self.lpc_pre_yl;
        self.lpc_pre_yl = y_l;

        let pre_r = s_r - LPC_PRE * self.lpc_pre_xr;
        self.lpc_pre_xr = s_r;
        let mut y_r = lpc_shape(
            lpc_whiten(pre_r, &self.lpc_a_wet, &mut self.lpc_zx_r),
            &self.lpc_a_dry,
            &mut self.lpc_zy_r,
        ) + LPC_PRE * self.lpc_pre_yr;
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
        y_l *= g;
        y_r *= g;
        let a = if amt < 0.001 { 0.0 } else { amt };
        (s_l + (y_l - s_l) * a, s_r + (y_r - s_r) * a)
    }

    // ───────── note law ─────────

    fn soft_ratio_chase(&self) -> bool {
        self.eff_speed_ms >= 0.5
    }

    fn effective_speed(&self, speed_ms: f64, humanize: f64) -> f64 {
        let mut spd = js_max(0.0, speed_ms);
        let frac = if self.in_run {
            COMMIT_FAST_RUN_FRAC
        } else {
            COMMIT_FAST_ISOLATED_FRAC
        };
        let land_ms = js_max(COMMIT_FAST_SPEED_MS, spd * frac);
        if !self.cold_start && self.note_age_ms < COMMIT_FAST_MS && spd > land_ms {
            spd = land_ms;
        }
        let scooping = self.pitch_vel >= SCOOP_VEL_ST_S
            || self.signed_pitch_vel.abs() >= RETARGET_RAW_VEL_ST_S;
        if !scooping
            && self.stable_pitch_ms >= STABLE_PITCH_MS
            && self.note_age_ms >= CENTER_LOCK_AGE_MS
        {
            let err_c = (self.audible_want - self.committed_tgt).abs() * 100.0;
            let settle_c = (self.want_tgt - self.audible_want).abs() * 100.0;
            if (LOOSE_HOLD_LO_CENTS..=LOOSE_HOLD_HI_CENTS).contains(&err_c)
                && settle_c <= CENTER_LOCK_SETTLE_CENTS
                && spd > LOOSE_HOLD_SPEED_MS
            {
                spd = LOOSE_HOLD_SPEED_MS;
            }
        }
        let h = js_max(0.0, js_min(1.0, humanize));
        if h < 0.001 || self.note_age_ms <= HUMANIZE_SUSTAIN_MS {
            return spd;
        }
        if scooping {
            return spd;
        }
        let center_err_cents = (self.audible_want - self.committed_tgt).abs() * 100.0;
        if center_err_cents > HUMANIZE_OFF_CENTER_CENTS {
            return spd;
        }
        let sustain = js_min(
            1.0,
            (self.note_age_ms - HUMANIZE_SUSTAIN_MS) / HUMANIZE_RAMP_MS,
        );
        spd + h * sustain * HUMANIZE_EXTRA_MS
    }

    fn nearest_tgt(&self, det: f64, transpose: f64, ref_midi: Option<f64>) -> f64 {
        let mut tgt = if self.midi_follow && self.n_midi > 0 {
            nearest_midi_note(det, &self.midi_notes[..self.n_midi]) + transpose
        } else {
            nearest_scale_midi(det, self.key, self.scale_pcs()) + transpose
        };
        if let Some(r) = ref_midi {
            tgt = octave_lock(tgt, r);
        }
        tgt
    }

    fn commit_want(&mut self, det: f64, amount: f64, transpose: f64) {
        let tgt = self.nearest_tgt(det, transpose, None);
        let want = pull_toward(det, tgt, amount, self.flex_cents);
        self.committed_want = want;
        self.committed_tgt = tgt;
        self.tgt_midi = tgt;
        self.corr_midi = want;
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

    fn update_natural_vibrato(&mut self, det: f64, dt_ms: f64) {
        let mut resid = det - self.vib_center;
        if resid > VIB_RESID_MAX_SEMI {
            resid = VIB_RESID_MAX_SEMI;
        } else if resid < -VIB_RESID_MAX_SEMI {
            resid = -VIB_RESID_MAX_SEMI;
        }
        let slew_a = 1.0 - m::exp(-dt_ms / VIB_RESID_SLEW_MS);
        self.vib_semi_slew += (resid - self.vib_semi_slew) * slew_a;
        resid = self.vib_semi_slew;
        let span = js_max(1e-6, VIB_RESID_MAX_SEMI);
        let u = resid.abs() / span;
        let gate_tgt = if u <= VIB_GATE_FULL {
            1.0
        } else {
            js_max(0.0, 1.0 - (u - VIB_GATE_FULL) / (1.0 - VIB_GATE_FULL))
        };
        let gate_a = 1.0 - m::exp(-dt_ms / VIB_GATE_SLEW_MS);
        self.vib_gate_slew += (gate_tgt - self.vib_gate_slew) * gate_a;
        resid *= self.vib_gate_slew;
        let v = self.vibrato;
        let leave = VIB_LEAVE_SCALE;
        let scale = if v >= 0.0 {
            leave + v * (1.0 - leave)
        } else {
            leave * (1.0 + v)
        };
        self.vib_offset = resid * scale;
    }

    #[inline]
    fn sounding_want(&self) -> f64 {
        self.audible_want + self.vib_offset
    }

    fn guard_ratio(in_hz: f64, fact: f64, det: f64, want: f64, nat: f64) -> f64 {
        if !(in_hz > 1e-6) || !(fact > 1e-6) {
            return 1.0;
        }
        let mut out = hz_to_midi(in_hz * fact);
        let mut lo = js_min(det, want);
        let mut hi = js_max(det, want);
        if out < lo {
            out = lo;
        }
        if out > hi {
            out = hi;
        }
        let max_err = (det - nat).abs();
        if (out - nat).abs() > max_err + 1e-4 {
            lo = js_min(det, nat);
            hi = js_max(det, nat);
            if out < lo {
                out = lo;
            }
            if out > hi {
                out = hi;
            }
        }
        let mut f = midi_to_hz(out) / in_hz;
        if f < FACT_MIN {
            f = FACT_MIN;
        }
        if f > FACT_MAX {
            f = FACT_MAX;
        }
        f
    }

    fn set_unity_phases(&mut self, midi: f64) {
        let hz = midi_to_hz(midi);
        let inc = hz / self.sr;
        self.inphinc_tgt = inc;
        self.inphinc = inc;
        self.phincfact = 1.0;
        self.phinc_slew = 1.0;
    }

    fn seed_phases(&mut self, r_star: f64) {
        let r = js_max(FACT_MIN, js_min(FACT_MAX, r_star));
        self.r_star = r;
        self.phincfact = r;
        self.phinc_slew = r;
    }

    /// Returns `(det, tgt, out)` for the viz.
    fn apply_correction(&mut self, raw_midi: f64, amount: f64, transpose: f64) -> (f64, f64, f64) {
        let dt_ms = self.detect_dt * 1000.0;
        if !self.have_raw_vel {
            self.prev_raw_vel = raw_midi;
            self.have_raw_vel = true;
            self.pitch_vel = 0.0;
            self.signed_pitch_vel = 0.0;
            self.stable_pitch_ms = 0.0;
        } else {
            let d_st = (raw_midi - self.prev_raw_vel) / js_max(1e-4, self.detect_dt);
            self.signed_pitch_vel += (d_st - self.signed_pitch_vel) * 0.4;
            self.pitch_vel += (d_st.abs() - self.pitch_vel) * 0.4;
            self.prev_raw_vel = raw_midi;
            if self.pitch_vel < STABLE_VEL_ST_S {
                self.stable_pitch_ms += dt_ms;
            } else {
                self.stable_pitch_ms = 0.0;
            }
        }
        self.locked_det = raw_midi;
        let det = self.locked_det;
        self.det_midi = det;
        let vib_a = 1.0 - m::exp(-dt_ms / VIB_CENTER_MS);
        self.vib_center += (det - self.vib_center) * vib_a;

        let fresh = self.nearest_tgt(det, transpose, None);
        let tgt = if self.ever_locked {
            let t = self.sticky_retarget(det, transpose);
            if (t - self.committed_tgt).abs() >= 0.25 {
                self.in_run = self.note_age_ms < COMMIT_FAST_RUN_MS;
                self.note_age_ms = 0.0;
            }
            t
        } else {
            fresh
        };
        let mut want = pull_toward(det, tgt, amount, self.flex_cents);
        let v = self.vibrato;
        if v < -0.001 {
            want += (tgt - want) * -v;
        }
        self.update_natural_vibrato(det, dt_ms);
        self.committed_tgt = tgt;
        self.committed_want = want;
        self.tgt_midi = tgt;
        self.natural_tgt = fresh;
        self.want_tgt = want;
        self.note_age_ms += dt_ms;
        if !self.soft_ratio_chase() {
            self.audible_want = want;
        }
        let in_hz = if self.track_ok && self.period_samp > 1.0 {
            self.sr / self.period_samp
        } else {
            midi_to_hz(det)
        };
        let sounding = self.sounding_want();
        let out_hz = midi_to_hz(sounding);
        let mut r_star = out_hz / js_max(1e-12, in_hz);
        if r_star < FACT_MIN {
            r_star = FACT_MIN;
        }
        if r_star > FACT_MAX {
            r_star = FACT_MAX;
        }
        self.r_star = r_star;
        self.inphinc_tgt = in_hz / self.sr;
        self.inphinc = self.inphinc_tgt;
        let out_midi = hz_to_midi(in_hz * self.phincfact);
        self.out_midi = out_midi;
        self.corr_midi = sounding;
        (det, tgt, out_midi)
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

    fn low_rate(&mut self, amount: f64, tracking: f64, transpose: f64) {
        if self.warmup > 0 {
            self.warmup -= DETECT_EVERY as i64;
            self.phincfact = 1.0;
            self.phinc_slew = 1.0;
            return;
        }
        let tr = js_max(0.0, js_min(1.0, tracking));
        self.eh_eps = EH_EPS_LOOSE + (EH_EPS_TIGHT - EH_EPS_LOOSE) * tr;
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
        let out;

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
                    self.commit_want(midi, amount, transpose);
                    self.audible_want = midi;
                    self.want_tgt = midi;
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
                    self.corr_midi = midi;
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
                    self.commit_want(midi, amount, transpose);
                    self.set_unity_phases(midi);
                    self.seed_phases(1.0);
                    self.onset_unity = true;
                    self.onset_unity_ms = 0.0;
                    self.cold_start = true;
                    self.cold_start_ms = 0.0;
                    self.note_age_ms = 0.0;
                    self.in_run = false;
                    self.vib_center = midi;
                    self.vib_semi_slew = 0.0;
                    self.vib_gate_slew = 0.0;
                    self.vib_offset = 0.0;
                    self.audible_want = midi;
                    self.want_tgt = midi;
                    self.have_raw_vel = false;
                    self.pitch_vel = 0.0;
                    self.signed_pitch_vel = 0.0;
                    self.stable_pitch_ms = 0.0;
                }
            }
            self.voiced = true;
            self.unvoiced_n = 0;
            if self.armed {
                self.ever_locked = true;
                let c = self.apply_correction(midi, amount, transpose);
                det = c.0;
                tgt = c.1;
                out = c.2;
            } else {
                self.set_unity_phases(midi);
                det = midi;
                self.det_midi = midi;
                tgt = nearest_scale_midi(midi, self.key, self.scale_pcs()) + transpose;
                self.tgt_midi = tgt;
                out = midi;
            }
        } else if loud_enough && self.armed && self.have_pitch {
            self.voiced = false;
            self.unvoiced_n += 1;
            if self.unvoiced_n >= UNVOICED_DROP {
                self.reset_correction_state(false);
            }
            det = self.locked_det;
            tgt = self.committed_tgt;
            out = det;
        } else {
            self.voiced = false;
            self.unvoiced_n += 1;
            self.stable = if self.stable - 1 > 0 {
                self.stable - 1
            } else {
                0
            };
            self.phincfact = 1.0;
            self.phinc_slew = 1.0;
            self.r_star = 1.0;
            if self.unvoiced_n >= UNVOICED_DROP {
                self.reset_correction_state(false);
            } else if self.unvoiced_n > 6 && !self.detection_mode {
                self.eh_fail_to_detect();
            } else if self.unvoiced_n > 6 && self.track_ok {
                self.eh_drop_lock();
            }
            tgt = nearest_scale_midi(det, self.key, self.scale_pcs()) + transpose;
            self.tgt_midi = tgt;
            out = det;
        }

        self.viz_tick += 1;
        if self.viz_tick >= VIZ_EVERY {
            self.viz_tick = 0;
            let o = if self.armed && self.voiced { out } else { det };
            self.push_viz(det, tgt, o);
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
        self.flex_cents = p.flex as f64;
        self.humanize = p.humanize as f64;
        self.vibrato = p.vibrato as f64;
        self.eff_speed_ms = self.effective_speed(self.speed_ms, self.humanize);
        self.formant = p.formant as f64;

        let spd = self.eff_speed_ms;
        let mut ratio_alpha = 1.0;
        if spd >= 0.5 {
            let tau = js_max(1.0, (spd / 1000.0) * sr);
            ratio_alpha = 1.0 - m::exp(-1.0 / tau);
        }
        let slew_alpha = 1.0 - m::exp(-1.0 / js_max(1.0, 0.0005 * sr));
        let formant_alpha = 1.0 - m::exp(-1.0 / js_max(1.0, (FORMANT_XFADE_MS / 1000.0) * sr));
        let dt_ms = 1000.0 / sr;
        let vo_alpha = 1.0 - m::exp(-1.0 / js_max(1.0, (VOICE_GATE_MS / 1000.0) * sr));
        let soft = self.soft_ratio_chase();
        let want_alpha = if soft && spd >= 0.5 {
            1.0 - m::exp(-1.0 / js_max(1.0, (spd / 1000.0) * sr))
        } else {
            1.0
        };

        for i in 0..in_l.len() {
            let xl = ain_dsp_core::js_or_zero(in_l[i]);
            let xr = ain_dsp_core::js_or_zero(in_r[i]);
            self.cbi_l[self.cbiwr] = xl;
            self.cbi_r[self.cbiwr] = xr;
            if self.cbiwr.is_multiple_of(DETECT_EVERY) {
                self.low_rate(amount, tracking, transpose);
            }
            self.eh_on_sample();
            self.pe_ring[self.cbiwr] = if self.track_ok { self.period_samp } else { 0.0 };
            self.voicing_on_sample();

            let dry_idx = wrap_idx(self.cbiwr as i64 - N2 as i64, N);
            let dry_l = self.cbi_l[dry_idx] as f64;
            let dry_r = self.cbi_r[dry_idx] as f64;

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
                // Read-position alignment: the splice reads audio ~`splice_delay` samples old, so
                // the ratio's denominator is the period measured *there*, and the want is the one
                // decided `WANT_DELAY` samples ago — decisions keep a lookahead of
                // `splice_delay − WANT_DELAY` (~17 ms), about one Retune Speed, so glides land
                // on time. (The JS applied the newest input's period to 23 ms-old audio: every
                // transition swung the wrong way first.)
                let rd = wrap_idx(self.cbiwr as i64 - m::js_round(self.splice_delay) as i64, N);
                let in_hz_read = if self.pe_ring[rd] > 1.0 {
                    sr / self.pe_ring[rd]
                } else {
                    self.inphinc * sr
                };
                let det_read = hz_to_midi(in_hz_read);
                if soft && !self.onset_unity && self.track_ok {
                    self.audible_want += (self.want_tgt - self.audible_want) * want_alpha;
                }
                self.want_ring[self.cbiwr] = self.sounding_want();
                self.nat_ring[self.cbiwr] = self.natural_tgt;
                let wd = wrap_idx(self.cbiwr as i64 - WANT_DELAY as i64, N);
                let (want_read, nat_read) = (self.want_ring[wd], self.nat_ring[wd]);
                if !self.onset_unity && self.track_ok {
                    let mut ra = if (det_read + transpose - want_read).abs() > CORR_MAX_SEMI {
                        1.0
                    } else {
                        midi_to_hz(want_read) / js_max(1e-12, in_hz_read)
                    };
                    if ra < FACT_MIN {
                        ra = FACT_MIN;
                    }
                    if ra > FACT_MAX {
                        ra = FACT_MAX;
                    }
                    self.r_star = ra;
                    self.corr_midi = want_read;
                }
                if self.onset_unity {
                    self.phincfact = 1.0;
                    self.phinc_slew = 1.0;
                    self.onset_unity_ms += 1000.0 / sr;
                    let splice_ready = self.onset_unity_ms >= ONSET_SPLICE_MS;
                    let timed_out = self.onset_unity_ms >= ONSET_UNITY_MAX_MS;
                    if splice_ready || timed_out {
                        self.onset_unity = false;
                        let in_hz = midi_to_hz(self.locked_det);
                        let mut r = midi_to_hz(self.committed_want) / js_max(1e-12, in_hz);
                        if r < FACT_MIN {
                            r = FACT_MIN;
                        }
                        if r > FACT_MAX {
                            r = FACT_MAX;
                        }
                        self.r_star = r;
                        self.phincfact = r;
                        self.phinc_slew = r;
                    }
                } else if !self.track_ok {
                    if self.hop_land_active() && soft {
                        self.phincfact = self.r_star;
                        self.phinc_slew += (self.phincfact - self.phinc_slew) * slew_alpha;
                        self.phinc_slew = Self::guard_ratio(
                            in_hz_read,
                            self.phinc_slew,
                            det_read,
                            self.corr_midi,
                            nat_read,
                        );
                    }
                } else {
                    let cur = js_max(1e-6, self.phincfact);
                    if spd < 0.5 || soft {
                        self.phincfact = self.r_star;
                    } else {
                        let ratio_cents = (1200.0 * m::log(self.r_star / cur)) / LN_2;
                        if ratio_cents.abs() > WITHIN_NOTE_SOFT_CENTS {
                            self.phincfact = self.r_star;
                        } else {
                            self.phincfact += (self.r_star - self.phincfact) * ratio_alpha;
                        }
                    }
                    if (self.phincfact - self.r_star) * (cur - self.r_star) < 0.0 {
                        self.phincfact = self.r_star;
                    }
                    self.phincfact = Self::guard_ratio(
                        in_hz_read,
                        self.phincfact,
                        det_read,
                        self.corr_midi,
                        nat_read,
                    );
                    self.phinc_slew += (self.phincfact - self.phinc_slew) * slew_alpha;
                    self.phinc_slew = Self::guard_ratio(
                        in_hz_read,
                        self.phinc_slew,
                        det_read,
                        self.corr_midi,
                        nat_read,
                    );
                }
                if !(self.inphinc > 1e-6) || !(self.inphinc < 0.5) {
                    self.inphinc = AREF / sr;
                }
            } else {
                self.phinc_slew = 1.0;
                self.phincfact = 1.0;
                self.r_star = 1.0;
                self.reset_cycle_splice();
                self.note_age_ms = 0.0;
                self.in_run = false;
                self.cold_start = false;
                self.cold_start_ms = 0.0;
                self.have_raw_vel = false;
                self.pitch_vel = 0.0;
                self.signed_pitch_vel = 0.0;
                self.stable_pitch_ms = 0.0;
                self.edge_quiet = false;
                self.edge_quiet_ms = 0.0;
                self.onset_unity = false;
                self.onset_unity_ms = 0.0;
                self.armed = false;
                self.stable = 0;
                self.ever_locked = false;
            }

            let (out_ll, out_rr) = if self.on {
                let splice_rate =
                    if !self.armed || self.onset_unity || self.edge_quiet || !self.track_ok {
                        1.0
                    } else {
                        self.phinc_slew
                    };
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
                let settle_c = (self.want_tgt - self.audible_want).abs() * 100.0;
                let hard_close = self.onset_unity || self.edge_quiet || !self.armed;
                let live = self.track_ok && self.armed && !self.onset_unity && !self.edge_quiet;
                if hard_close {
                    self.formant_open = false;
                    self.formant_live_hold_ms = 0.0;
                } else if live
                    && settle_c < FORMANT_SETTLE_CENTS
                    && (self.formant_open || shift_cents >= FORMANT_SHIFT_MIN_CENTS)
                {
                    self.formant_open = true;
                    self.formant_live_hold_ms = FORMANT_LIVE_HOLD_MS;
                } else if self.formant_open && settle_c > FORMANT_SETTLE_HOLD_CENTS {
                    self.formant_open = false;
                    self.formant_live_hold_ms = 0.0;
                } else if self.formant_open && !live {
                    self.formant_live_hold_ms -= dt_ms;
                    if self.formant_live_hold_ms <= 0.0 {
                        self.formant_open = false;
                        self.formant_live_hold_ms = 0.0;
                    }
                }
                let tgt_amt = if self.formant_open { self.formant } else { 0.0 };
                self.formant_amt += (tgt_amt - self.formant_amt) * formant_alpha;
                if self.formant_amt < 1e-4 {
                    self.formant_amt = 0.0;
                }
                let f_amt = self.formant_amt * self.vo_gate;
                let (mut wet_l, mut wet_r) = self.formant_restore(s_l, s_r, f_amt);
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
    fn fft_roundtrip() {
        let mut re: Vec<f32> = (0..64).map(|i| (i as f32 * 0.3).sin()).collect();
        let orig = re.clone();
        let mut im = vec![0.0f32; 64];
        let tw = Twiddles::new(64);
        fft_radix2(&mut re, &mut im, false, &tw);
        fft_radix2(&mut re, &mut im, true, &tw);
        for (a, b) in re.iter().zip(&orig) {
            assert!((a - b).abs() < 1e-5);
        }
    }
}
