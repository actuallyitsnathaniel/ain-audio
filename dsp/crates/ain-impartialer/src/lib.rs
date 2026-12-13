//! Impartialer: real-time polyphonic spectral pitch mapper (SPECTRAL.md §4).
//!
//! The reference implementation (ADR-0003), designed for precision rather than ported. It
//! keeps the JS device's controls and musical rules (out-of-key pitched energy always locks
//! onto the scale, in-key colour stays in `snap`, `remap` pulls in-key by lo/mid/hi × hits,
//! `residual` is non-pitched texture only, a clean key-locked sub below 100 Hz), and replaces
//! the machinery.
//!
//! ## Signal path
//! Hann STFT (2048/512 low, 4096/1024 high), `f64` throughout. Both channels are transformed;
//! **every decision is made once on the mid spectrum** `(L+R)/2` (linear, no extra FFT) and
//! applied identically to both channels, so a moved note keeps its stereo image exactly.
//!
//! 1. **Peaks.** Local maxima above `floor × frame peak` (plus sub-band candidates). Each peak
//!    owns a *region of influence* (Laroche & Dolson 1999): the bins down to the magnitude
//!    minimum toward each neighbouring peak, at most [`REGION_CAP`] bins away — the window's
//!    main lobe and near sidelobes. Bins in no region are *residual*.
//! 2. **Frequency.** Each peak's true frequency from the phase-vocoder instantaneous frequency
//!    (heterodyned phase advance over one hop; exact for a stationary sinusoid), falling back
//!    to quadratic interpolation of log magnitude on the first frame.
//! 3. **Fundamentals.** Up to [`MAX_TRACKS`] F0s by a harmonic sieve over the precise peak list
//!    (candidates `f/h`, score = matched amplitude × matched/expected harmonics, so octave-down
//!    candidates lose), each refined by a weighted least-squares fit `F0 = Σ n·fₙ·w / Σ n²·w`.
//!    A track owns its harmonics (±[`HARM_CENTS`]) above the sub band, and its whole harmonic
//!    group moves by one ratio β.
//! 4. **Decision.** Per track / per untracked peak / for the sub: the pitch's nearest scale
//!    degree, with hysteresis (sticky rounding and sticky target, carried across frames by peak
//!    and track continuity), so a note between two degrees doesn't flip frame to frame.
//!    β lands the pitch *exactly* on the degree (equal temperament, A4 = 440 Hz), times
//!    `transpose`.
//! 5. **Shift.** Each region moves by `Δk = round(Δf / binHz)` bins and is rotated by one phase
//!    term shared by all its bins (rigid phase locking): `e^{j(Θ + π·Δf·N/sr + π·Δk)}`, where
//!    `Θ`, the output−input phase difference at the frame start, accumulates `2π·Δf·hop/sr` per
//!    hop (trapezoidal across Δf changes). The fractional part of the shift is carried by the
//!    phase, so the output frequency is exact on average, and the modulation is anchored at the
//!    frame centre where the window concentrates. A region that doesn't move is copied
//!    untouched, so in-key material is **bit-transparent** through the wet path.
//! 6. **Sub (< 100 Hz).** The lowest strong sub peak is the bass F0: key-locked, its integer
//!    harmonics in the band move with it, everything else in the band (non-harmonic peaks,
//!    residual) is dropped. If the 2nd harmonic isn't credible only the fundamental is kept.
//!    The mix takes this band from the wet path at any `strength`.
//!
//! Dry/wet runs against a dry delay of `fftSize` samples (the device latency); bypass keeps the
//! delay. Pinned by `tests/precision.rs`.
//!
//! Not a demixer: overlapping partials of different notes inside one region move together.

use ain_dsp_core::stft::{make_hann, ola_gain};
use ain_dsp_core::{flush_denormal, m};
use ain_spectral::{Complex64, ComplexIfft, RealFft};
use core::f64::consts::{PI, TAU};

/// Columns in the log-frequency viz.
pub const VIZ_BINS: usize = 96;
/// Most fundamentals tracked per frame.
pub const MAX_TRACKS: usize = 4;
/// Ceiling of the bass-lock band and the always-wet mix split.
pub const SUB_HZ: f64 = 100.0;
/// Every region spans at least the window's main lobe (±2 bins for Hann).
pub const REGION_CORE: usize = 2;
/// Without phase history (first frame) a region spans this many bins around its peak.
pub const REGION_CAP: usize = 4;
/// A region grows past its core over bins whose phase advance matches the peak's frequency
/// (that bin is the peak's leakage, not texture), at most this far from the peak.
pub const REGION_MAX: usize = 16;
/// A region that stops moving glides its phase back to the input's at most this fast (cents of
/// pitch deviation while it does).
pub const UNWIND_CENTS: f64 = 10.0;
/// Phase-advance tolerance for that growth (rad over one hop).
const PHASE_TOL: f64 = PI / 8.0;
/// A peak belongs to harmonic `n` of an F0 when within this many cents of `n·F0`.
pub const HARM_CENTS: f64 = 45.0;
/// F0 search range (Hz).
pub const F0_MIN: f64 = 55.0;
pub const F0_MAX: f64 = 800.0;
/// Harmonics considered up to this frequency when scoring/grouping a track.
pub const HARM_MAX_HZ: f64 = 6000.0;
/// Accepted F0s must be at least this far apart (cents).
pub const F0_SEP_CENTS: f64 = 70.0;
/// A pitch keeps its rounded note until it is this far past the half-semitone (semitones).
pub const HYST_ROUND: f64 = 0.15;
/// A pitch keeps its target degree unless another is closer by this much (semitones). An
/// out-of-key note's two neighbouring degrees are equally valid targets, so this is wide: a
/// note sung with vibrato around the midpoint stays on the degree it locked to.
pub const HYST_TARGET: f64 = 1.0;
/// Sub-band candidates: local maxima at least this fraction of the band's peak.
const SUB_REL: f64 = 0.12;
/// 2nd-harmonic magnitude vs fundamental below which the sub collapses to the fundamental.
const SUB_MIN_N2_RATIO: f64 = 0.08;
/// The sub keeps its note decision this long without a detected bass F0 (s).
const SUB_HOLD_SEC: f64 = 0.15;
/// Onset envelope decay time constant (s); the JS decayed ×0.82 per 512-hop at 48 kHz.
const ONSET_TAU_SEC: f64 = 0.0537;
/// Track candidates come from this many strongest peaks.
const CAND_PEAKS: usize = 8;
/// Divisors tried per candidate peak (`f/1 … f/4`).
const CAND_DIV: usize = 4;
/// Later tracks need at least this fraction of the first track's score.
const TRACK_REL_SCORE: f64 = 0.1;
/// Magnitude below which a bin is treated as empty: −160 dBFS for a full-scale sine.
const ABS_FLOOR_REL: f64 = 1e-8;

/// Shift fractions are applied exactly to the nearest `1/FRAC` bin (max error `1/(2·FRAC)`).
pub const FRAC: usize = 8;

const SPLIT_LO_HZ: f64 = 250.0;
const SPLIT_HI_HZ: f64 = 2500.0;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Quality {
    /// fftSize 2048, hop 512
    Low,
    /// fftSize 4096, hop 1024
    High,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Scale {
    Major,
    Minor,
    Dorian,
    Chromatic,
}

impl Scale {
    /// Pitch classes relative to the key, as a 12-bit mask.
    fn mask(self) -> u16 {
        let pcs: &[u8] = match self {
            Scale::Major => &[0, 2, 4, 5, 7, 9, 11],
            Scale::Minor => &[0, 2, 3, 5, 7, 8, 10],
            Scale::Dorian => &[0, 2, 3, 5, 7, 9, 10],
            Scale::Chromatic => &[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
        };
        pcs.iter().fold(0, |m, &p| m | (1 << p))
    }
    /// ABI index: 0 major, 1 minor, 2 dorian, 3 chromatic (else major, like the JS).
    pub fn from_index(i: u32) -> Self {
        match i {
            1 => Scale::Minor,
            2 => Scale::Dorian,
            3 => Scale::Chromatic,
            _ => Scale::Major,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    Off,
    Snap,
    Remap,
}

impl Mode {
    /// ABI index: 0 off, 1 snap, 2 remap.
    pub fn from_index(i: u32) -> Self {
        match i {
            1 => Mode::Snap,
            2 => Mode::Remap,
            _ => Mode::Off,
        }
    }
}

/// AudioParams, in the JS processor's descriptor order.
#[derive(Clone, Copy, Debug)]
pub struct Params {
    pub strength: f32,
    pub transpose: f32,
    /// Kept for the descriptor list; ignored (out-of-key always locks, as in the JS).
    pub max_shift: f32,
    pub residual: f32,
    pub floor: f32,
    pub band_lo: f32,
    pub band_mid: f32,
    pub band_hi: f32,
    pub hits: f32,
}

impl Params {
    pub const COUNT: usize = 9;
    pub fn from_slice(p: &[f32]) -> Self {
        Self {
            strength: p[0],
            transpose: p[1],
            max_shift: p[2],
            residual: p[3],
            floor: p[4],
            band_lo: p[5],
            band_mid: p[6],
            band_hi: p[7],
            hits: p[8],
        }
    }
}

impl Default for Params {
    fn default() -> Self {
        Self {
            strength: 0.7,
            transpose: 0.0,
            max_shift: 1.0,
            residual: 1.0,
            floor: 0.08,
            band_lo: 1.0,
            band_mid: 1.0,
            band_hi: 0.4,
            hits: 0.75,
        }
    }
}

/// A pitch decision carried across frames for hysteresis.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Note {
    /// Nearest chromatic MIDI note (sticky).
    round: i32,
    /// Nearest scale degree, MIDI (sticky).
    target: i32,
}

#[derive(Clone, Copy, Debug)]
struct Peak {
    k: usize,
    lo: usize,
    hi: usize,
    mag: f64,
    hz: f64,
    /// Above the floor gate (pitched).
    gated: bool,
    /// Passed the sinusoidality vote (stationary partial, not a noise or transient maximum).
    sinus: bool,
    /// Owning track, if any.
    track: Option<u8>,
    /// Peak frequency below `SUB_HZ` (governed by the sub law).
    sub: bool,
    /// Silenced this frame (sub law).
    drop: bool,
    /// Frequency ratio applied to this region.
    beta: f64,
    /// Δf = (β−1)·hz, Hz.
    df: f64,
    /// Output−input phase difference at the frame start.
    theta: f64,
    /// Own note decision (untracked peaks).
    note: Option<Note>,
}

impl Peak {
    const EMPTY: Peak = Peak {
        k: 0,
        lo: 0,
        hi: 0,
        mag: 0.0,
        hz: 0.0,
        gated: false,
        sinus: false,
        track: None,
        sub: false,
        drop: false,
        beta: 1.0,
        df: 0.0,
        theta: 0.0,
        note: None,
    };
}

#[derive(Clone, Copy, Debug)]
struct Track {
    f0: f64,
    note: Option<Note>,
    beta: f64,
}

impl Track {
    const EMPTY: Track = Track {
        f0: 0.0,
        note: None,
        beta: 1.0,
    };
}

struct Channel {
    in_fifo: Vec<f64>,
    out_fifo: Vec<f64>,
    out_queue: Vec<f64>,
    /// Input samples are exactly `f32`, so the dry path stays `f32` (lossless).
    dry_delay: Vec<f32>,
    out_read: usize,
    out_avail: usize,
    dry_idx: usize,
    time: Vec<f64>,
    spec: Vec<Complex64>,
    out: Vec<Complex64>,
    /// One-sided spectra of regions whose shift has fraction `q/FRAC` (q = 1…FRAC−1).
    frac: Vec<Vec<Complex64>>,
}

impl Channel {
    fn new(n: usize, hop: usize) -> Self {
        Self {
            in_fifo: vec![0.0; n],
            out_fifo: vec![0.0; n],
            out_queue: vec![0.0; hop],
            dry_delay: vec![0.0; n],
            out_read: 0,
            out_avail: 0,
            dry_idx: 0,
            time: vec![0.0; n],
            spec: vec![Complex64::default(); n / 2 + 1],
            out: vec![Complex64::default(); n / 2 + 1],
            frac: (1..FRAC)
                .map(|_| vec![Complex64::default(); n / 2 + 1])
                .collect(),
        }
    }

    fn reset_synth(&mut self) {
        self.out_fifo.fill(0.0);
        self.out_queue.fill(0.0);
        self.out_avail = 0;
        self.out_read = 0;
        for f in self.frac.iter_mut() {
            f.fill(Complex64::default());
        }
    }
}

/// Per-frame controls.
#[derive(Clone, Copy)]
struct FrameCtl {
    pitch_ratio: f64,
    residual: f64,
    floor: f64,
    lo: f64,
    mid: f64,
    hi: f64,
    hits: f64,
}

pub struct Impartialer {
    sr: f64,
    n: usize,
    hop: usize,
    bins: usize,
    bin_hz: f64,
    window: Vec<f64>,
    ola_gain: f64,
    fft: RealFft,
    ifft: ComplexIfft,
    /// `e^{j2π(q/FRAC)(n − N/2)/N}` for q = 1…FRAC−1, `N` each.
    modtab: Vec<Complex64>,
    cbuf: Vec<Complex64>,
    l: Channel,
    r: Channel,
    fill: usize,

    // mid analysis
    mag: Vec<f64>,
    phase: Vec<f64>,
    prev_phase: Vec<f64>,
    last_mag: Vec<f64>,
    has_prev: bool,
    onset_env: f64,

    peaks: Vec<Peak>,
    prev_peaks: Vec<Peak>,
    /// Region owner per bin (index into `peaks`), `u32::MAX` = residual.
    owner: Vec<u32>,
    prev_owner: Vec<u32>,
    /// Peak indices sorted by magnitude (scratch for candidate selection).
    order: Vec<u32>,
    tracks: [Track; MAX_TRACKS],
    n_tracks: usize,
    prev_tracks: [Track; MAX_TRACKS],
    n_prev_tracks: usize,
    sub_note: Option<Note>,
    sub_quiet_sec: f64,
    /// A bass F0 governs the sub band this frame (its residual is dropped).
    bass_locked: bool,
    /// Residual phase difference per source bin (used while transposing).
    res_theta: Vec<f64>,
    res_df: Vec<f64>,

    // config (port messages)
    pub on: bool,
    pub viz: bool,
    key: i32,
    scale_mask: u16,
    mode: Mode,

    // viz
    viz_dry: [f32; VIZ_BINS],
    viz_wet: [f32; VIZ_BINS],
    viz_dry_pos: [f32; VIZ_BINS],
    viz_wet_pos: [f32; VIZ_BINS],
    viz_f0: [f32; MAX_TRACKS],
    viz_seq: u32,
    viz_scratch: Vec<f64>,
}

// ───────────────────────────── pitch helpers ─────────────────────────────

#[inline]
fn hz_to_midi(hz: f64) -> f64 {
    69.0 + 12.0 * m::log(hz / 440.0) / core::f64::consts::LN_2
}

#[inline]
fn cents(a: f64, b: f64) -> f64 {
    1200.0 * m::log(a / b) / core::f64::consts::LN_2
}

#[inline]
fn semis_to_ratio(s: f64) -> f64 {
    m::exp(s * core::f64::consts::LN_2 / 12.0)
}

#[inline]
fn in_scale(note: i32, key: i32, mask: u16) -> bool {
    mask & (1 << (note - key).rem_euclid(12)) != 0
}

/// Note decision with hysteresis. `midi` is the measured (fractional) pitch.
fn decide(midi: f64, prev: Option<Note>, key: i32, mask: u16) -> Note {
    let midi = if midi.is_finite() {
        midi.clamp(-60.0, 200.0)
    } else {
        0.0
    };
    let mut round = m::floor(midi + 0.5) as i32;
    if let Some(p) = prev
        && (midi - p.round as f64).abs() < 0.5 + HYST_ROUND
    {
        round = p.round;
    }
    // nearest scale degree to the fractional pitch (degrees are ≤ 2 semitones apart in the
    // supported scales, so ±3 around the rounded note always contains it)
    let mut best = round;
    let mut best_d = f64::INFINITY;
    for c in round - 3..=round + 3 {
        if in_scale(c, key, mask) {
            let d = (midi - c as f64).abs();
            if d < best_d {
                best_d = d;
                best = c;
            }
        }
    }
    if let Some(p) = prev {
        let dp = (midi - p.target as f64).abs();
        if in_scale(p.target, key, mask) && dp < 1.5 && dp <= best_d + HYST_TARGET {
            best = p.target;
        }
    }
    Note {
        round,
        target: best,
    }
}

/// Frequency ratio for a pitch: out-of-key always lands exactly on its target degree; in-key
/// stays in `snap` and is pulled by `amt` in `remap`. Times the global transpose.
fn ratio_for(midi: f64, note: Note, key: i32, mask: u16, mode: Mode, amt: f64, pr: f64) -> f64 {
    let shift = match mode {
        Mode::Off => 0.0,
        _ if !in_scale(note.round, key, mask) => note.target as f64 - midi,
        Mode::Snap => 0.0,
        Mode::Remap => (note.target as f64 - midi) * amt.clamp(0.0, 1.0),
    };
    if shift == 0.0 {
        pr
    } else {
        pr * semis_to_ratio(shift)
    }
}

fn band_amt(hz: f64, c: &FrameCtl, duck: f64) -> f64 {
    let a = if hz < SPLIT_LO_HZ {
        c.lo
    } else if hz < SPLIT_HI_HZ {
        c.mid
    } else {
        c.hi
    };
    a.clamp(0.0, 1.0) * (1.0 - duck)
}

/// Split a shift in bins into an integer part and a fraction index `q` (fraction `q/FRAC`).
#[inline]
fn split_shift(kf: f64) -> (i64, usize) {
    if !kf.is_finite() || kf.abs() > 1e6 {
        return (0, 0);
    }
    let dk = m::floor(kf);
    let q = m::floor((kf - dk) * FRAC as f64 + 0.5) as usize;
    if q >= FRAC {
        (dk as i64 + 1, 0)
    } else {
        (dk as i64, q)
    }
}

/// Wrap to (−π, π].
#[inline]
fn wrap(x: f64) -> f64 {
    x - TAU * m::floor((x + PI) / TAU)
}

impl Impartialer {
    /// All memory is allocated here; `process` never allocates.
    pub fn new(sample_rate: f64, quality: Quality) -> Self {
        let (n, hop) = match quality {
            Quality::Low => (2048, 512),
            Quality::High => (4096, 1024),
        };
        let bins = n / 2 + 1;
        let mut window = vec![0.0f64; n];
        make_hann(&mut window);
        let max_peaks = bins / 2 + 2;
        Self {
            sr: sample_rate,
            n,
            hop,
            bins,
            bin_hz: sample_rate / n as f64,
            ola_gain: ola_gain(&window, hop),
            window,
            fft: RealFft::new(n),
            ifft: ComplexIfft::new(n),
            modtab: (1..FRAC)
                .flat_map(|q| {
                    (0..n).map(move |i| {
                        let a =
                            TAU * (q as f64 / FRAC as f64) * (i as f64 - (n / 2) as f64) / n as f64;
                        Complex64::new(m::cos(a), m::sin(a))
                    })
                })
                .collect(),
            cbuf: vec![Complex64::default(); n],
            l: Channel::new(n, hop),
            r: Channel::new(n, hop),
            fill: 0,
            mag: vec![0.0; bins],
            phase: vec![0.0; bins],
            prev_phase: vec![0.0; bins],
            last_mag: vec![0.0; bins],
            has_prev: false,
            onset_env: 0.0,
            peaks: Vec::with_capacity(max_peaks),
            prev_peaks: Vec::with_capacity(max_peaks),
            owner: vec![u32::MAX; bins],
            prev_owner: vec![u32::MAX; bins],
            order: Vec::with_capacity(max_peaks),
            tracks: [Track::EMPTY; MAX_TRACKS],
            n_tracks: 0,
            prev_tracks: [Track::EMPTY; MAX_TRACKS],
            n_prev_tracks: 0,
            sub_note: None,
            sub_quiet_sec: f64::INFINITY,
            bass_locked: false,
            res_theta: vec![0.0; bins],
            res_df: vec![0.0; bins],
            on: true,
            viz: false,
            key: 0,
            scale_mask: Scale::Major.mask(),
            mode: Mode::Snap,
            viz_dry: [0.0; VIZ_BINS],
            viz_wet: [0.0; VIZ_BINS],
            viz_dry_pos: [0.0; VIZ_BINS],
            viz_wet_pos: [0.0; VIZ_BINS],
            viz_f0: [-1.0; MAX_TRACKS],
            viz_seq: 0,
            viz_scratch: vec![0.0; bins],
        }
    }

    /// Latency in samples (one FFT frame).
    pub fn latency_samples(&self) -> usize {
        self.n
    }

    pub fn fft_size(&self) -> usize {
        self.n
    }

    /// Switch processing on/off (JS `config.on`). Toggling restarts the synthesis state.
    pub fn set_on(&mut self, on: bool) {
        if on != self.on {
            self.on = on;
            self.reset_synth();
        }
    }

    /// Key 0–11 (C = 0). Mapping changes take effect at the next frame without a reset:
    /// phases stay continuous, so a key change doesn't click.
    pub fn set_key(&mut self, key: i32) {
        self.key = key.rem_euclid(12);
    }

    pub fn set_scale(&mut self, s: Scale) {
        self.scale_mask = s.mask();
    }

    pub fn set_mode(&mut self, mode: Mode) {
        self.mode = mode;
    }

    fn reset_synth(&mut self) {
        self.l.reset_synth();
        self.r.reset_synth();
        self.has_prev = false;
        self.onset_env = 0.0;
        self.last_mag.fill(0.0);
        self.peaks.clear();
        self.prev_peaks.clear();
        self.owner.fill(u32::MAX);
        self.prev_owner.fill(u32::MAX);
        self.n_tracks = 0;
        self.n_prev_tracks = 0;
        self.sub_note = None;
        self.sub_quiet_sec = f64::INFINITY;
        self.res_theta.fill(0.0);
        self.res_df.fill(0.0);
    }

    /// One block. `in_r` may alias `in_l`; `out_r == None` is a mono output (only the left
    /// channel is analysed and synthesized).
    pub fn process(
        &mut self,
        in_l: &[f32],
        in_r: &[f32],
        out_l: &mut [f32],
        mut out_r: Option<&mut [f32]>,
        p: &Params,
    ) {
        let stereo = out_r.is_some();
        let strength = if self.on {
            (p.strength as f64).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let ctl = FrameCtl {
            pitch_ratio: semis_to_ratio(p.transpose as f64),
            residual: (p.residual as f64).clamp(0.0, 1.0),
            floor: (p.floor as f64).clamp(0.0, 1.0),
            lo: p.band_lo as f64,
            mid: p.band_mid as f64,
            hi: p.band_hi as f64,
            hits: (p.hits as f64).clamp(0.0, 1.0),
        };
        let (n, hop) = (self.n, self.hop);

        for i in 0..in_l.len() {
            let xl = finite(in_l[i]);
            let xr = finite(in_r[i]);
            let (dl, wl) = io(&mut self.l, xl, self.fill, n, self.ola_gain);
            let (dr, wr) = io(&mut self.r, xr, self.fill, n, self.ola_gain);
            self.fill += 1;
            if self.fill >= n {
                if self.on {
                    self.frame(stereo, &ctl, strength);
                } else {
                    self.idle_frame();
                }
                for ch in [&mut self.l, &mut self.r] {
                    ch.out_queue[..hop].copy_from_slice(&ch.out_fifo[..hop]);
                    ch.out_read = 0;
                    ch.out_avail = hop;
                    ch.in_fifo.copy_within(hop.., 0);
                    ch.out_fifo.copy_within(hop.., 0);
                    ch.out_fifo[n - hop..].fill(0.0);
                }
                self.fill = n - hop;
            }
            // bypassed: the dry delay (same latency); on: the STFT output, which carries the
            // strength blend itself
            out_l[i] = if self.on { wl } else { dl } as f32;
            if let Some(o) = out_r.as_deref_mut() {
                o[i] = if self.on { wr } else { dr } as f32;
            }
        }
    }

    // ───────────────────────────── frames ─────────────────────────────

    /// Bypassed: windowed identity OLA (keeps the latency) and a dry-only viz.
    fn idle_frame(&mut self) {
        for ch in [&mut self.l, &mut self.r] {
            for (i, &w) in self.window.iter().enumerate() {
                ch.out_fifo[i] += ch.in_fifo[i] * w * w;
            }
        }
        if self.viz {
            for (t, (x, w)) in self
                .l
                .time
                .iter_mut()
                .zip(self.l.in_fifo.iter().zip(&self.window))
            {
                *t = x * w;
            }
            self.fft.forward(&mut self.l.time, &mut self.l.spec);
            for (mg, c) in self.mag.iter_mut().zip(&self.l.spec) {
                *mg = c.norm();
            }
            self.viz_scratch.copy_from_slice(&self.mag);
            self.n_tracks = 0;
            self.emit_viz(0.0);
        }
    }

    fn frame(&mut self, stereo: bool, c: &FrameCtl, strength: f64) {
        let (n, bins) = (self.n, self.bins);
        // 1. transforms
        for (ch, active) in [(&mut self.l, true), (&mut self.r, stereo)] {
            if !active {
                continue;
            }
            for (t, (x, w)) in ch.time.iter_mut().zip(ch.in_fifo.iter().zip(&self.window)) {
                *t = x * w;
            }
            self.fft.forward(&mut ch.time, &mut ch.spec);
        }
        // 2. mid analysis (decisions are shared by both channels)
        let mut peak_mag = 0.0f64;
        let (mut energy, mut flux) = (0.0, 0.0);
        for k in 0..bins {
            let z = if stereo {
                (self.l.spec[k] + self.r.spec[k]) * 0.5
            } else {
                self.l.spec[k]
            };
            let mg = z.norm();
            self.mag[k] = mg;
            self.phase[k] = z.im.atan2(z.re);
            peak_mag = peak_mag.max(mg);
            energy += mg;
            let d = mg - self.last_mag[k];
            if d > 0.0 {
                flux += d;
            }
            self.last_mag[k] = mg;
        }
        let hop_sec = self.hop as f64 / self.sr;
        let onset = if energy > 0.0 { flux / energy } else { 0.0 };
        let decay = m::exp(-hop_sec / ONSET_TAU_SEC);
        self.onset_env = flush_denormal(if onset > self.onset_env {
            onset
        } else {
            self.onset_env * decay
        });
        let duck = c.hits * m::min(1.0, self.onset_env * 2.2);

        // 3. peaks + regions
        self.find_peaks(peak_mag, c.floor);
        // 5. fundamentals
        self.find_tracks();
        // 6. decisions
        self.decide_all(c, duck, hop_sec);
        // 7. phase terms
        let half_frame = PI * n as f64 / self.sr; // 2π·(N/2)/sr
        let dt = TAU * self.hop as f64 / self.sr;
        for i in 0..self.peaks.len() {
            let pk = self.peaks[i];
            let prev = self.prev_owner[pk.k];
            if prev == u32::MAX {
                self.peaks[i].theta = 0.0;
                continue;
            }
            let q = self.prev_peaks[prev as usize];
            if pk.df != 0.0 || q.theta == 0.0 {
                self.peaks[i].theta = wrap(q.theta + dt * 0.5 * (q.df + pk.df));
                continue;
            }
            // Unmoved now, but its phase still differs from the input's (it was moved): glide
            // the phase back to the input's at ≤ UNWIND_CENTS of pitch, so the dry share of
            // `strength` doesn't comb against it and the region becomes an exact copy again.
            let lim = pk.hz.abs() * (semis_to_ratio(UNWIND_CENTS / 100.0) - 1.0);
            // max/min, not clamp: never panics (a trap would silence the device)
            let df = (-q.theta / dt).max(-lim).min(lim);
            let theta = q.theta + dt * df;
            self.peaks[i].df = if theta.abs() < 1e-9 { 0.0 } else { df };
            self.peaks[i].theta = if theta.abs() < 1e-9 { 0.0 } else { theta };
        }
        let transposing = (c.pitch_ratio - 1.0).abs() > 1e-9;

        // 8. synthesis (both channels, same map). Sources above the sub band are weighted by
        // `strength` and joined by `(1 − strength)` of the input spectrum there; sub-band sources
        // are always wet. The dry share is exact: an untouched STFT frame reconstructs the input.
        let sub_k = m::ceil(SUB_HZ / self.bin_hz) as usize;
        let s = strength;
        let viz = self.viz;
        if viz {
            self.viz_scratch.fill(0.0);
        }
        let mut used = [false; FRAC];
        for (ch, active) in [(&mut self.l, true), (&mut self.r, stereo)] {
            if active {
                ch.out.fill(Complex64::default());
            }
        }
        for pk in self.peaks.iter() {
            let w = if pk.sub { 1.0 } else { s };
            if pk.drop || w == 0.0 {
                continue;
            }
            let moved = pk.df != 0.0 || pk.theta != 0.0;
            if !moved {
                for (ch, active) in [(&mut self.l, true), (&mut self.r, stereo)] {
                    if active {
                        for k in pk.lo..=pk.hi {
                            ch.out[k] += ch.spec[k] * w;
                        }
                    }
                }
                if viz {
                    for k in pk.lo..=pk.hi {
                        self.viz_scratch[k] += self.mag[k] * w;
                    }
                }
                continue;
            }
            let (dk, q) = split_shift(pk.df / self.bin_hz);
            used[q] = true;
            let ang = pk.theta + half_frame * pk.df + PI * dk as f64;
            let rot = Complex64::new(m::cos(ang), m::sin(ang)) * w;
            for (ch, active) in [(&mut self.l, true), (&mut self.r, stereo)] {
                if !active {
                    continue;
                }
                let dst = if q == 0 {
                    &mut ch.out
                } else {
                    &mut ch.frac[q - 1]
                };
                for k in pk.lo..=pk.hi {
                    let d = k as i64 + dk;
                    if d > 0 && (d as usize) < bins - 1 {
                        dst[d as usize] += ch.spec[k] * rot;
                    }
                }
            }
            if viz {
                for k in pk.lo..=pk.hi {
                    let d = k as i64 + dk;
                    if d > 0 && (d as usize) < bins - 1 {
                        self.viz_scratch[d as usize] += self.mag[k] * w;
                    }
                }
            }
        }
        // residual: non-pitched texture × residual (above the sub band; dropped below it),
        // shifted per bin (phase vocoder, continuity by source bin) while transposing; plus the
        // dry share of every source bin above the sub band
        let res_w_hi = s * c.residual;
        let res_w_sub = if self.bass_locked { 0.0 } else { c.residual };
        for k in 0..bins {
            let own = self.owner[k];
            let hi_domain = if own == u32::MAX {
                k >= sub_k
            } else {
                !self.peaks[own as usize].sub
            };
            if hi_domain && s < 1.0 {
                for (ch, active) in [(&mut self.l, true), (&mut self.r, stereo)] {
                    if active {
                        ch.out[k] += ch.spec[k] * (1.0 - s);
                    }
                }
            }
            if own != u32::MAX {
                continue;
            }
            let res_w = if hi_domain { res_w_hi } else { res_w_sub };
            if res_w == 0.0 || !transposing {
                self.res_theta[k] = 0.0;
                self.res_df[k] = 0.0;
                if res_w != 0.0 {
                    for (ch, active) in [(&mut self.l, true), (&mut self.r, stereo)] {
                        if active {
                            ch.out[k] += ch.spec[k] * res_w;
                        }
                    }
                    if viz {
                        self.viz_scratch[k] += self.mag[k] * res_w;
                    }
                }
                continue;
            }
            let hz = self.inst_hz(k).unwrap_or(k as f64 * self.bin_hz);
            let df = (c.pitch_ratio - 1.0) * hz;
            let theta = wrap(self.res_theta[k] + dt * 0.5 * (self.res_df[k] + df));
            self.res_theta[k] = theta;
            self.res_df[k] = df;
            let (dk, q) = split_shift(df / self.bin_hz);
            let d = k as i64 + dk;
            if d <= 0 || d as usize >= bins - 1 {
                continue;
            }
            used[q] = true;
            let ang = theta + half_frame * df + PI * dk as f64;
            let rot = Complex64::new(m::cos(ang), m::sin(ang)) * res_w;
            for (ch, active) in [(&mut self.l, true), (&mut self.r, stereo)] {
                if active {
                    let dst = if q == 0 {
                        &mut ch.out
                    } else {
                        &mut ch.frac[q - 1]
                    };
                    dst[d as usize] += ch.spec[k] * rot;
                }
            }
            if viz {
                self.viz_scratch[d as usize] += self.mag[k] * res_w;
            }
        }

        // 9. inverse + fractional-shift groups (analytic frames, modulated by the exact
        // fraction about the frame centre) + OLA
        let half = n / 2;
        for (ch, active) in [(&mut self.l, true), (&mut self.r, stereo)] {
            if !active {
                continue;
            }
            self.fft.inverse(&mut ch.out, &mut ch.time);
            for (q, _) in used.iter().enumerate().skip(1).filter(|(_, u)| **u) {
                let z = &mut ch.frac[q - 1];
                let cb = &mut self.cbuf;
                cb.fill(Complex64::default());
                cb[0] = z[0];
                for k in 1..half {
                    cb[k] = z[k] * 2.0;
                }
                cb[half] = z[half];
                z.fill(Complex64::default());
                self.ifft.inverse(cb);
                let md = &self.modtab[(q - 1) * n..q * n];
                for ((t, c), mm) in ch.time.iter_mut().zip(cb.iter()).zip(md) {
                    *t += c.re * mm.re - c.im * mm.im;
                }
            }
            for (o, (t, w)) in ch.out_fifo.iter_mut().zip(ch.time.iter().zip(&self.window)) {
                *o += t * w;
            }
        }

        // 10. state for the next frame
        self.prev_phase.copy_from_slice(&self.phase);
        self.has_prev = true;
        core::mem::swap(&mut self.peaks, &mut self.prev_peaks);
        core::mem::swap(&mut self.owner, &mut self.prev_owner);
        self.prev_tracks = self.tracks;
        self.n_prev_tracks = self.n_tracks;

        if self.viz {
            self.emit_viz(strength);
        }
    }

    /// Instantaneous frequency of bin `k` from the mid phase advance over one hop, if it lands
    /// within ±1.5 bins of the bin (a sinusoid dominates the bin).
    fn inst_hz(&self, k: usize) -> Option<f64> {
        if !self.has_prev {
            return None;
        }
        let expect = TAU * k as f64 * self.hop as f64 / self.n as f64;
        let d = wrap(self.phase[k] - self.prev_phase[k] - expect);
        let dev = d * self.n as f64 / (TAU * self.hop as f64);
        if dev.abs() <= 1.5 {
            Some((k as f64 + dev) * self.bin_hz)
        } else {
            None
        }
    }

    /// True frequency of the peak at bin `k`, kept within (0, Nyquist): near DC the phase
    /// advance can read a negative frequency, which no partial has.
    fn peak_hz(&self, k: usize) -> f64 {
        self.peak_hz_raw(k)
            .clamp(0.5 * self.bin_hz, 0.5 * self.sr - 0.5 * self.bin_hz)
    }

    fn peak_hz_raw(&self, k: usize) -> f64 {
        if let Some(hz) = self.inst_hz(k) {
            return hz;
        }
        // first frame: quadratic interpolation of log magnitude
        let (a, b, c) = (
            m::log(self.mag[k - 1].max(1e-300)),
            m::log(self.mag[k].max(1e-300)),
            m::log(self.mag[k + 1].max(1e-300)),
        );
        let den = a - 2.0 * b + c;
        let d = if den < 0.0 {
            (0.5 * (a - c) / den).clamp(-0.5, 0.5)
        } else {
            0.0
        };
        (k as f64 + d) * self.bin_hz
    }

    /// Significant peaks (gated, or sub-band candidates) and their regions.
    fn find_peaks(&mut self, peak_mag: f64, floor: f64) {
        let bins = self.bins;
        self.peaks.clear();
        self.owner.fill(u32::MAX);
        let abs_floor = ABS_FLOOR_REL * self.n as f64 * 0.25;
        if peak_mag <= abs_floor {
            return;
        }
        let gate = m::max(abs_floor, peak_mag * floor);
        let sub_kmax = m::ceil(SUB_HZ / self.bin_hz) as usize + 1;
        let mut sub_max = 0.0f64;
        for k in 1..sub_kmax.min(bins - 1) {
            sub_max = sub_max.max(self.mag[k]);
        }
        // a bass candidate must be strong within the band and not buried in the frame (12 dB
        // more lenient than the floor), so band noise under a mix doesn't become a "bass F0"
        let sub_gate = m::max(m::max(abs_floor, sub_max * SUB_REL), gate * 0.25);
        for k in 1..bins - 1 {
            let mg = self.mag[k];
            if !(mg > self.mag[k - 1] && mg >= self.mag[k + 1]) {
                continue;
            }
            let gated = mg >= gate;
            let sub_cand = k < sub_kmax && mg >= sub_gate;
            if !gated && !sub_cand {
                continue;
            }
            let mut pk = Peak::EMPTY;
            pk.k = k;
            pk.mag = mg;
            pk.gated = gated;
            self.peaks.push(pk);
        }
        // frequencies
        for i in 0..self.peaks.len() {
            let hz = self.peak_hz(self.peaks[i].k);
            self.peaks[i].hz = hz;
            self.peaks[i].sub = hz < SUB_HZ;
        }
        // Pitched means sinusoidal, not just loud: at least two of (both main-lobe neighbours
        // advance at the peak's frequency; it continues a previous peak within ¼ bin). A noise
        // maximum (snare, breath, hash) passes with a few % probability, so noise stays texture
        // instead of being "snapped" frame by frame (which smears it and loses ~3 dB in OLA).
        if self.has_prev {
            let quarter = 0.25 * self.bin_hz;
            for i in 0..self.peaks.len() {
                let pk = self.peaks[i];
                if !pk.gated && !pk.sub {
                    continue;
                }
                let adv = TAU * pk.hz * self.hop as f64 / self.sr;
                let coh = |j: usize| {
                    (wrap(self.phase[j] - self.prev_phase[j] - adv).abs() < PHASE_TOL) as u8
                };
                let cont = match self.prev_owner[pk.k] {
                    u32::MAX => 0,
                    q => ((self.prev_peaks[q as usize].hz - pk.hz).abs() < quarter) as u8,
                };
                let sinus = coh(pk.k - 1) + coh(pk.k + 1) + cont >= 2;
                self.peaks[i].sinus = sinus;
                if !sinus {
                    self.peaks[i].gated = false;
                }
            }
            self.peaks
                .retain(|p| p.gated || (p.k < sub_kmax && p.mag >= sub_gate));
        }
        let np = self.peaks.len();
        // regions: toward a neighbouring peak within 2·REGION_MAX bins, up to the magnitude
        // minimum between them (the spectrum between close peaks is tiled: those bins hold both
        // peaks' leakage, and leaving them as residual would pass it at the original pitch);
        // toward open spectrum, the main lobe grown over phase-coherent leakage
        for i in 0..np {
            let k = self.peaks[i].k;
            let lo_lim = if i > 0 {
                let kp = self.peaks[i - 1].k;
                // first bin after the minimum between the two peaks
                let mut mn = kp + 1;
                for j in kp + 1..k {
                    if self.mag[j] < self.mag[mn] {
                        mn = j;
                    }
                }
                mn + 1
            } else {
                0
            };
            let hi_lim = if i + 1 < np {
                let kn = self.peaks[i + 1].k;
                let mut mn = k + 1;
                for j in k + 1..kn {
                    if self.mag[j] < self.mag[mn] {
                        mn = j;
                    }
                }
                mn
            } else {
                bins - 1
            };
            // tile only within a domain: a sub peak's region never reaches into the band above
            let sub = self.peaks[i].sub;
            let tile_lo =
                i > 0 && self.peaks[i - 1].sub == sub && k - self.peaks[i - 1].k <= 2 * REGION_MAX;
            let tile_hi = i + 1 < np
                && self.peaks[i + 1].sub == sub
                && self.peaks[i + 1].k - k <= 2 * REGION_MAX;
            let adv = TAU * self.peaks[i].hz * self.hop as f64 / self.sr;
            let coherent =
                |j: usize| wrap(self.phase[j] - self.prev_phase[j] - adv).abs() < PHASE_TOL;
            let lo = if tile_lo {
                lo_lim.min(k)
            } else if self.has_prev {
                let mut lo = lo_lim.max(k.saturating_sub(REGION_CORE)).min(k);
                let lo_end = lo_lim.max(k.saturating_sub(REGION_MAX));
                while lo > lo_end && coherent(lo - 1) {
                    lo -= 1;
                }
                lo
            } else {
                lo_lim.max(k.saturating_sub(REGION_CAP)).min(k)
            };
            let hi = if tile_hi {
                hi_lim.max(k)
            } else if self.has_prev {
                let mut hi = hi_lim.min(k + REGION_CORE).max(k);
                let hi_end = hi_lim.min(k + REGION_MAX);
                while hi < hi_end && coherent(hi + 1) {
                    hi += 1;
                }
                hi
            } else {
                hi_lim.min(k + REGION_CAP).max(k)
            };
            self.peaks[i].lo = lo;
            self.peaks[i].hi = hi;
            for o in &mut self.owner[lo..=hi] {
                *o = i as u32;
            }
        }
    }

    /// Harmonic sieve over the gated peaks → up to `MAX_TRACKS` refined F0s; assigns owned
    /// peaks (above the sub band) to tracks.
    fn find_tracks(&mut self) {
        self.n_tracks = 0;
        let np = self.peaks.len();
        if np == 0 {
            return;
        }
        let nyq = self.sr * 0.5;
        // strongest gated peaks → candidate list
        self.order.clear();
        for (i, pk) in self.peaks.iter().enumerate() {
            if pk.gated && pk.hz > 20.0 {
                self.order.push(i as u32);
            }
        }
        let peaks = &self.peaks;
        self.order
            .sort_unstable_by(|&a, &b| peaks[b as usize].mag.total_cmp(&peaks[a as usize].mag));
        let n_cand = self.order.len().min(CAND_PEAKS);
        // harmonics are expected only up to the highest pitched peak (content may stop early)
        let top = self
            .peaks
            .iter()
            .filter(|p| p.gated)
            .fold(0.0f64, |a, p| a.max(p.hz));
        let hmax = m::min(m::min(HARM_MAX_HZ, nyq * 0.95), top * 1.03);
        let mut first_score = 0.0;

        for t in 0..MAX_TRACKS {
            let mut best_c = 0.0;
            let mut best_s = 0.0;
            for oi in 0..n_cand {
                let pk = &self.peaks[self.order[oi] as usize];
                if pk.track.is_some() {
                    continue;
                }
                for h in 1..=CAND_DIV {
                    let c = pk.hz / h as f64;
                    if !(F0_MIN..=F0_MAX).contains(&c) {
                        continue;
                    }
                    if self.tracks[..t]
                        .iter()
                        .any(|tr| cents(c, tr.f0).abs() < F0_SEP_CENTS)
                    {
                        continue;
                    }
                    let (s, _, _) = self.score(c, hmax);
                    if s > best_s {
                        best_s = s;
                        best_c = c;
                    }
                }
            }
            if best_s <= 0.0 || (t > 0 && best_s < TRACK_REL_SCORE * first_score) {
                break;
            }
            // refine by least squares over the matched harmonics, then claim them
            let (_, num, den) = self.score(best_c, hmax);
            let f0 = if den > 0.0 { num / den } else { best_c };
            if !(F0_MIN * 0.97..=F0_MAX * 1.03).contains(&f0)
                || self.tracks[..t]
                    .iter()
                    .any(|tr| cents(f0, tr.f0).abs() < F0_SEP_CENTS)
            {
                break;
            }
            if t == 0 {
                first_score = best_s;
            }
            self.tracks[t] = Track {
                f0,
                note: None,
                beta: 1.0,
            };
            self.n_tracks = t + 1;
            self.claim(t, f0, hmax);
        }
        // The search claims greedily (an earlier track can take a later note's partial that
        // happens to sit inside its gate). Now that all F0s are known: give every pitched peak to
        // the track whose harmonic it fits best, refit each F0 by least squares over what it
        // owns, and assign again. Peaks that also fit another track's harmonic (unresolved
        // coincident partials, whose frequency is neither note's) stay out of the fit.
        for _ in 0..2 {
            self.assign_best_fit(hmax);
            for t in 0..self.n_tracks {
                let f0 = self.tracks[t].f0;
                let (mut num, mut den) = (0.0, 0.0);
                for pk in self.peaks.iter().filter(|p| p.track == Some(t as u8)) {
                    let shared = self.tracks[..self.n_tracks]
                        .iter()
                        .enumerate()
                        .any(|(u, tr)| {
                            let h = m::floor(pk.hz / tr.f0 + 0.5);
                            u != t && h >= 1.0 && cents(pk.hz, h * tr.f0).abs() <= HARM_CENTS
                        });
                    if shared {
                        continue;
                    }
                    let h = m::floor(pk.hz / f0 + 0.5);
                    num += h * pk.hz * pk.mag;
                    den += h * h * pk.mag;
                }
                if den > 0.0 {
                    self.tracks[t].f0 = num / den;
                }
            }
        }
        self.assign_best_fit(hmax);
    }

    /// Each gated peak above the sub band → the track with the smallest |cents| to one of its
    /// harmonics, if within `HARM_CENTS`.
    fn assign_best_fit(&mut self, hmax: f64) {
        for pk in self.peaks.iter_mut() {
            pk.track = None;
            if !pk.gated || pk.sub || pk.hz > hmax * 1.03 {
                continue;
            }
            let mut best = HARM_CENTS;
            for (t, tr) in self.tracks[..self.n_tracks].iter().enumerate() {
                let h = m::floor(pk.hz / tr.f0 + 0.5);
                if h < 1.0 {
                    continue;
                }
                let d = cents(pk.hz, h * tr.f0).abs();
                if d <= best {
                    best = d;
                    pk.track = Some(t as u8);
                }
            }
        }
    }

    /// Harmonic-sieve score of candidate `c` over unowned gated peaks: matched amplitude ×
    /// (Σ 1/n over matched harmonics) / (Σ 1/n over expected ones). The 1/n weighting makes a
    /// missing low harmonic expensive, so common subharmonics of two notes (and octave-down
    /// errors) lose to the notes themselves, while a missing fundamental alone still scores.
    /// Also returns the least-squares sums `Σ n·f·w`, `Σ n²·w`. Fewer than two matched
    /// harmonics scores 0 (a lone sinusoid is handled as an untracked peak).
    fn score(&self, c: f64, hmax: f64) -> (f64, f64, f64) {
        let (mut amp, mut matched, mut w_hit, mut w_all) = (0.0, 0u32, 0.0, 0.0);
        let (mut num, mut den) = (0.0, 0.0);
        let mut h = 1;
        while c * h as f64 <= hmax {
            let target = c * h as f64;
            w_all += 1.0 / h as f64;
            if let Some(i) = self.nearest_peak(target)
                && self.peaks[i].track.is_none()
                && self.peaks[i].gated
            {
                let pk = &self.peaks[i];
                if cents(pk.hz, target).abs() <= HARM_CENTS {
                    amp += pk.mag;
                    matched += 1;
                    w_hit += 1.0 / h as f64;
                    let w = pk.mag;
                    num += h as f64 * pk.hz * w;
                    den += (h * h) as f64 * w;
                }
            }
            h += 1;
        }
        if matched < 2 || w_all == 0.0 {
            return (0.0, num, den);
        }
        (amp * w_hit / w_all, num, den)
    }

    /// Mark the harmonics of `f0` as owned by track `t` (peaks above the sub band only; the
    /// sub law governs below it).
    fn claim(&mut self, t: usize, f0: f64, hmax: f64) {
        let mut h = 1;
        while f0 * h as f64 <= hmax {
            let target = f0 * h as f64;
            if let Some(i) = self.nearest_peak(target) {
                let pk = &mut self.peaks[i];
                if pk.track.is_none()
                    && pk.gated
                    && !pk.sub
                    && cents(pk.hz, target).abs() <= HARM_CENTS
                {
                    pk.track = Some(t as u8);
                }
            }
            h += 1;
        }
    }

    /// Peak with the frequency nearest `hz` (peaks are sorted by bin, so by frequency up to
    /// estimation jitter): binary search by bin, then check neighbours.
    fn nearest_peak(&self, hz: f64) -> Option<usize> {
        let np = self.peaks.len();
        if np == 0 {
            return None;
        }
        let kf = hz / self.bin_hz;
        let idx = self.peaks.partition_point(|p| (p.k as f64) < kf);
        let mut best = None;
        let mut best_d = f64::INFINITY;
        for i in idx.saturating_sub(2)..(idx + 2).min(np) {
            let d = (self.peaks[i].hz - hz).abs();
            if d < best_d {
                best_d = d;
                best = Some(i);
            }
        }
        best
    }

    /// Ratios for tracks, untracked peaks and the sub; carries note decisions across frames.
    fn decide_all(&mut self, c: &FrameCtl, duck: f64, hop_sec: f64) {
        let (key, mask, mode) = (self.key, self.scale_mask, self.mode);
        let pr = c.pitch_ratio;

        // tracks: inherit the previous decision from the nearest previous track
        for t in 0..self.n_tracks {
            let f0 = self.tracks[t].f0;
            let mut prev = None;
            let mut best = F0_SEP_CENTS;
            for q in &self.prev_tracks[..self.n_prev_tracks] {
                let d = cents(f0, q.f0).abs();
                if d < best {
                    best = d;
                    prev = q.note;
                }
            }
            let midi = hz_to_midi(f0);
            let note = decide(midi, prev, key, mask);
            let amt = band_amt(f0, c, duck);
            self.tracks[t].note = Some(note);
            self.tracks[t].beta = ratio_for(midi, note, key, mask, mode, amt, pr);
        }

        // sub: the lowest strong *sinusoidal* sub peak is the bass F0. Without one (a kick, an
        // 808 sweep, rumble) nothing in the band is locked or dropped: it passes unmoved.
        let mut bass: Option<usize> = None;
        for (i, pk) in self.peaks.iter().enumerate() {
            if pk.sub && pk.sinus && pk.hz > 20.0 {
                bass = Some(i);
                break;
            }
        }
        let mut sub_beta = pr;
        let mut sub_f0 = 0.0;
        let mut series = false;
        if let Some(b) = bass {
            sub_f0 = self.peaks[b].hz;
            let prev = if self.sub_quiet_sec <= SUB_HOLD_SEC {
                self.sub_note
            } else {
                None
            };
            let midi = hz_to_midi(sub_f0);
            let note = decide(midi, prev, key, mask);
            self.sub_note = Some(note);
            self.sub_quiet_sec = 0.0;
            sub_beta = ratio_for(midi, note, key, mask, mode, 1.0, pr);
            // series viable: n=2 out of band, or present at ≥ SUB_MIN_N2_RATIO of the fundamental
            let n2 = 2.0 * sub_f0;
            series = n2 >= SUB_HZ * 0.98
                || self.peaks.iter().any(|q| {
                    q.sub
                        && cents(q.hz, n2).abs() <= HARM_CENTS
                        && q.mag >= SUB_MIN_N2_RATIO * self.peaks[b].mag
                });
        } else {
            self.sub_quiet_sec += hop_sec;
        }
        self.bass_locked = bass.is_some();

        for i in 0..self.peaks.len() {
            let pk = self.peaks[i];
            let (beta, note, drop) = if pk.sub {
                match bass {
                    Some(b) if i == b => (sub_beta, None, false),
                    Some(_) if series => {
                        let nh = m::floor(pk.hz / sub_f0 + 0.5);
                        let ok = nh >= 1.0 && cents(pk.hz, nh * sub_f0).abs() <= HARM_CENTS;
                        (sub_beta, None, !ok)
                    }
                    Some(_) => (sub_beta, None, true),
                    None => (pr, None, false),
                }
            } else if let Some(t) = pk.track {
                (self.tracks[t as usize].beta, None, false)
            } else if pk.gated && mode != Mode::Off {
                // untracked pitched peak: own decision, continuity through the region map
                let prev = match self.prev_owner[pk.k] {
                    u32::MAX => None,
                    q => self.prev_peaks[q as usize].note,
                };
                let midi = hz_to_midi(pk.hz.max(1.0));
                let note = decide(midi, prev, key, mask);
                let amt = band_amt(pk.hz, c, duck);
                (
                    ratio_for(midi, note, key, mask, mode, amt, pr),
                    Some(note),
                    false,
                )
            } else {
                (pr, None, false)
            };
            let p = &mut self.peaks[i];
            p.beta = beta;
            p.note = note;
            p.drop = drop;
            p.df = if (beta - 1.0).abs() > 1e-12 {
                (beta - 1.0) * pk.hz
            } else {
                0.0
            };
        }
    }

    // ───────────────────────────── viz ─────────────────────────────

    /// Dry mid magnitude (`self.mag`) and wet magnitude (`self.viz_scratch`) → log columns.
    fn emit_viz(&mut self, strength: f64) {
        let half = self.n / 2;
        fill_viz_log(&self.mag, half, &mut self.viz_dry, &mut self.viz_dry_pos);
        fill_viz_log(
            &self.viz_scratch,
            half,
            &mut self.viz_wet,
            &mut self.viz_wet_pos,
        );
        soft_norm(&mut self.viz_dry);
        soft_norm(&mut self.viz_wet);
        let s = strength.clamp(0.0, 1.0) as f32;
        for v in self.viz_wet.iter_mut() {
            *v *= s;
        }
        let log_half = m::log(half as f64);
        for t in 0..MAX_TRACKS {
            self.viz_f0[t] = if t < self.n_tracks {
                let k = m::max(1.0, self.tracks[t].f0 / self.bin_hz);
                (m::log(k) / log_half) as f32
            } else {
                -1.0
            };
        }
        self.viz_seq = self.viz_seq.wrapping_add(1);
    }

    /// Dry spectrum per column (0..1).
    pub fn viz_dry(&self) -> &[f32; VIZ_BINS] {
        &self.viz_dry
    }
    /// Wet spectrum × strength per column (0..1).
    pub fn viz_wet(&self) -> &[f32; VIZ_BINS] {
        &self.viz_wet
    }
    /// Log-frequency position (0..1) of the strongest bin in each dry column.
    pub fn viz_dry_pos(&self) -> &[f32; VIZ_BINS] {
        &self.viz_dry_pos
    }
    /// Log-frequency position (0..1) of the strongest bin in each wet column.
    pub fn viz_wet_pos(&self) -> &[f32; VIZ_BINS] {
        &self.viz_wet_pos
    }
    /// F0 markers, log-frequency 0..1; unused = −1.
    pub fn viz_f0(&self) -> &[f32; MAX_TRACKS] {
        &self.viz_f0
    }
    pub fn viz_seq(&self) -> u32 {
        self.viz_seq
    }

    /// Last frame's peaks as `(hz, bin, region lo, region hi, track, beta, dropped)` (tuning).
    #[doc(hidden)]
    pub fn debug_peaks(
        &self,
    ) -> impl Iterator<Item = (f64, usize, usize, usize, Option<u8>, f64, bool)> + '_ {
        self.prev_peaks
            .iter()
            .map(|p| (p.hz, p.k, p.lo, p.hi, p.track, p.beta, p.drop))
    }

    /// Fundamentals tracked in the last frame, Hz (tests / tuning).
    pub fn tracks_hz(&self, out: &mut [f64; MAX_TRACKS]) -> usize {
        for (o, t) in out.iter_mut().zip(&self.prev_tracks) {
            *o = t.f0;
        }
        self.n_prev_tracks
    }
}

/// Non-finite input samples (NaN, ±∞) → 0.
#[inline]
fn finite(x: f32) -> f32 {
    if x.is_finite() { x } else { 0.0 }
}

/// Dry delay + OLA queue + input FIFO for one sample of one channel → (dry, wet).
#[inline]
fn io(ch: &mut Channel, x: f32, fill: usize, n: usize, ola_gain: f64) -> (f64, f64) {
    let dry = ch.dry_delay[ch.dry_idx] as f64;
    ch.dry_delay[ch.dry_idx] = x;
    ch.dry_idx += 1;
    if ch.dry_idx >= n {
        ch.dry_idx = 0;
    }
    let mut wet = 0.0;
    if ch.out_avail > 0 {
        wet = ch.out_queue[ch.out_read] * ola_gain;
        ch.out_read += 1;
        ch.out_avail -= 1;
    }
    ch.in_fifo[fill] = x as f64;
    (dry, wet)
}

/// Max-pool bins into log columns; `pos` = log-frequency 0..1 of each column's argmax.
fn fill_viz_log(src: &[f64], half: usize, mag: &mut [f32; VIZ_BINS], pos: &mut [f32; VIZ_BINS]) {
    let hf = half as f64;
    let log_half = m::log(hf);
    for i in 0..VIZ_BINS {
        let t0 = i as f64 / VIZ_BINS as f64;
        let t1 = (i + 1) as f64 / VIZ_BINS as f64;
        let k0 = (m::floor(m::pow(hf, t0)) as usize).max(1);
        let k1 = (m::floor(m::pow(hf, t1)) as usize).min(half).max(k0 + 1);
        let (mut mx, mut best) = (0.0f64, k0);
        for (k, &v) in src.iter().enumerate().take(k1).skip(k0) {
            if v > mx {
                mx = v;
                best = k;
            }
        }
        mag[i] = mx as f32;
        pos[i] = (m::log(best.max(1) as f64) / log_half) as f32;
    }
}

/// Soft-log normalize against the buffer's own peak → 0..1.
fn soft_norm(buf: &mut [f32; VIZ_BINS]) {
    let peak = buf.iter().fold(1e-12f32, |a, &b| a.max(b)) as f64;
    let den = m::log10(1.0 + peak * 8.0);
    for v in buf.iter_mut() {
        *v = if den > 0.0 {
            (m::log10(1.0 + *v as f64 * 8.0) / den) as f32
        } else {
            0.0
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const C_MAJOR: u16 = 0b1010_1011_0101;

    #[test]
    fn scale_masks() {
        assert_eq!(Scale::Major.mask(), C_MAJOR);
        assert_eq!(Scale::Chromatic.mask(), 0xFFF);
    }

    #[test]
    fn decide_has_hysteresis() {
        // C#4 (61) is out of C major; nearest degrees C (60) and D (62) are tied
        let n = decide(61.1, None, 0, C_MAJOR);
        assert_eq!((n.round, n.target), (61, 62));
        // while it is still C#, drifting flat keeps D (wide target hysteresis: vibrato around
        // the midpoint can't flip it); once it rounds to C (in key) it is C
        assert_eq!(decide(60.9, Some(n), 0, C_MAJOR).target, 62);
        assert_eq!(decide(60.6, Some(n), 0, C_MAJOR).target, 62);
        let c = decide(60.3, Some(n), 0, C_MAJOR);
        assert_eq!((c.round, c.target), (60, 60));
        // rounding is sticky past the half-semitone
        let e = decide(64.0, None, 0, C_MAJOR);
        assert_eq!(decide(64.6, Some(e), 0, C_MAJOR).round, 64);
        assert_eq!(decide(64.7, Some(e), 0, C_MAJOR).round, 65);
    }

    #[test]
    fn ratios_land_exactly_on_degrees() {
        let midi = 61.3;
        let note = decide(midi, None, 0, C_MAJOR);
        let r = ratio_for(midi, note, 0, C_MAJOR, Mode::Snap, 0.0, 1.0);
        let out = 440.0 * semis_to_ratio(midi - 69.0) * r;
        assert!((hz_to_midi(out) - 62.0).abs() < 1e-12);
        // in-key stays in snap, is pulled in remap
        let e = decide(64.2, None, 0, C_MAJOR);
        assert_eq!(ratio_for(64.2, e, 0, C_MAJOR, Mode::Snap, 1.0, 1.0), 1.0);
        let r = ratio_for(64.2, e, 0, C_MAJOR, Mode::Remap, 0.5, 1.0);
        assert!((12.0 * r.log2() + 0.1).abs() < 1e-12);
    }

    #[test]
    fn wrap_range() {
        for x in [-10.0, -PI, -1.0, 0.0, 1.0, PI, 10.0] {
            let w = wrap(x);
            assert!(w > -PI - 1e-12 && w <= PI + 1e-12);
            assert!(((x - w) / TAU - m::floor((x - w) / TAU + 0.5)).abs() < 1e-12);
        }
    }
}
