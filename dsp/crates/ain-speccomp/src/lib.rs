//! Speccomp: spectral compressor (log bands, magnitude gains, phase untouched).
//!
//! The reference implementation (ADR-0003). Ported from `speccomp-processor.js`, then moved to
//! an `f64` pipeline on an `f64` real-input FFT (`ain-spectral`): ~10× faster transforms, and
//! the JS's per-stage `f32` rounding (≈ −120 dB error floor) is gone. Audio is quantized to
//! `f32` only at the output. Correctness is pinned by precision tests against the math
//! (`tests/precision.rs`), not by parity with the JS.
//!
//! Signal path per channel (SPECTRAL.md §5): Hann STFT (2048/512 low, 4096/1024 high) →
//! per-band RMS over **overlapping** detection windows (Parseval-calibrated, so `threshold` is
//! dBFS for a tone anywhere in the spectrum) → attack/release envelope → soft-knee gain, pulled
//! toward the user's "dynamic nodes" (bell-weighted curves) and capped by their range → gains
//! **interpolated per bin** in dB between band centres → ISTFT / OLA (`hop/Σw²`). Dry/wet
//! against a dry delay of `fftSize` samples (the device latency), so blends don't comb.
//!
//! ## Smooth bands (audit A9)
//! Hard band partitions split a tone on a band edge between two bands; each read ~3 dB low and
//! the tone was under-compressed by up to 3.1 dB. Now, in log-frequency between adjacent band
//! centres `c_b … c_{b+1}` (position `s ∈ [0,1]`):
//! - **detection**: band `b` sees the bin with weight `taper(s)` and band `b+1` with
//!   `taper(1−s)`, where `taper` is 1 up to `s = DETECT_FLAT` (0.75) and a raised cosine to 0 at
//!   the neighbour's centre. A tone between two centres is seen fully by whichever band governs
//!   it; a tone *on* a neighbour's centre isn't seen at all (no coupling there, as before).
//! - **gain**: `g_dB = (1 − a)·g_b + a·g_{b+1}` with `a = smoothstep(s)`, applied per bin — no
//!   gain steps at band edges, and the bands that might under-read a tone carry ~no weight where
//!   they would.
//!
//! Measured (`tests/precision.rs`): static-curve error ≤ 0.2 dB at every position, band centre
//! exact, transparency bit-perfect.
use ain_dsp_core::stft::{make_hann, ola_gain, sum_sq};
use ain_dsp_core::{flush_denormal, js_or, js_or_zero, m};
use ain_spectral::{Complex64, RealFft};

/// Most bands the focus control can ask for (and the size of the per-band arrays).
pub const MAX_BANDS: usize = 48;
/// Dynamic nodes ("curves") kept. The UI has no hard limit; more than this are ignored.
pub const MAX_CURVES: usize = 32;
/// f64 fields per curve in the flat staging layout: `[on, freq, q, threshold, range, ratio]`.
pub const CURVE_FIELDS: usize = 6;
/// Frames between viz updates (JS `_vizCountdown = 3`).
const VIZ_EVERY_FRAMES: i32 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Quality {
    /// fftSize 2048, hop 512
    Low,
    /// fftSize 4096, hop 1024
    High,
}

/// k-rate parameters in the shim's order. `f32`: they come from `AudioParam` arrays.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Params {
    pub threshold: f32,
    pub ratio: f32,
    pub attack: f32,
    pub release: f32,
    pub knee: f32,
    pub makeup: f32,
    pub mix: f32,
    pub tilt: f32,
    pub focus: f32,
}

impl Params {
    pub const COUNT: usize = 9;
    pub fn from_slice(p: &[f32]) -> Self {
        Self {
            threshold: p[0],
            ratio: p[1],
            attack: p[2],
            release: p[3],
            knee: p[4],
            makeup: p[5],
            mix: p[6],
            tilt: p[7],
            focus: p[8],
        }
    }
}

impl Default for Params {
    /// The processor's `parameterDescriptors` defaults.
    fn default() -> Self {
        Self {
            threshold: -24.0,
            ratio: 4.0,
            attack: 0.01,
            release: 0.12,
            knee: 6.0,
            makeup: 0.0,
            mix: 1.0,
            tilt: 0.0,
            focus: 0.35,
        }
    }
}

/// One dynamic node, with JS semantics preserved: `NaN` stands for `undefined`, and `q` /
/// `ratio` / `range` fall back like JS `||` (NaN or 0 → default).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Curve {
    /// false ↔ JS `c.on === false` (or a missing entry): skipped.
    pub on: bool,
    pub freq: f64,
    pub q: f64,
    pub threshold: f64,
    pub range: f64,
    pub ratio: f64,
}

impl Curve {
    const OFF: Curve = Curve {
        on: false,
        freq: 0.0,
        q: 0.0,
        threshold: 0.0,
        range: 0.0,
        ratio: 0.0,
    };

    /// From the flat staging layout `[on, freq, q, threshold, range, ratio]`.
    pub fn from_fields(f: &[f64]) -> Self {
        Self {
            on: f[0] != 0.0,
            freq: f[1],
            q: f[2],
            threshold: f[3],
            range: f[4],
            ratio: f[5],
        }
    }
}

struct Channel {
    level_scale: f64,
    in_fifo: Vec<f64>,
    out_fifo: Vec<f64>,
    out_queue: Vec<f64>,
    /// Input samples are exactly `f32`, so the dry path stays `f32` (lossless).
    dry_delay: Vec<f32>,
    fill: usize,
    out_read: usize,
    out_avail: usize,
    dry_idx: usize,
    /// FFT time-domain work buffer (windowed frame in, resynthesized frame out).
    time: Vec<f64>,
    /// `fft_size/2 + 1` bins.
    spec: Vec<Complex64>,
    env: [f64; MAX_BANDS],
    /// Detected power per band this frame (scratch).
    power: [f64; MAX_BANDS],
    /// Gain reduction per band in dB (positive = reduction).
    gr_db: [f64; MAX_BANDS],
}

impl Channel {
    fn new(fft_size: usize, hop: usize, level_scale: f64) -> Self {
        Self {
            level_scale,
            in_fifo: vec![0.0; fft_size],
            out_fifo: vec![0.0; fft_size],
            out_queue: vec![0.0; hop],
            dry_delay: vec![0.0; fft_size],
            fill: 0,
            out_read: 0,
            out_avail: 0,
            dry_idx: 0,
            time: vec![0.0; fft_size],
            spec: vec![Complex64::default(); fft_size / 2 + 1],
            env: [0.0; MAX_BANDS],
            power: [0.0; MAX_BANDS],
            gr_db: [0.0; MAX_BANDS],
        }
    }
}

/// Per-block constants shared by both channels (JS `frameParams`).
struct Frame {
    threshold: f64,
    ratio: f64,
    attack: f64,
    release: f64,
    knee: f64,
    makeup: f64,
    tilt: f64,
    hop_sec: f64,
}

/// Everything a frame reads but doesn't own (split from the channels for the borrow checker).
struct Shared {
    sr: f64,
    fft_size: usize,
    hop: usize,
    /// Hann, held in `f64` (computed in `f64`, not rounded through `f32`).
    window: Vec<f64>,
    ola_gain: f64,
    /// Bands laid out (≤ requested; see `build_band_map`).
    n_bands: usize,
    /// Bands `focus` asked for.
    n_req: usize,
    tuning: Tuning,
    edges: [u16; MAX_BANDS + 1],
    /// Per-bin band map (`fft_size/2 + 1` entries), rebuilt when the band count changes.
    map: BandMap,
    curves: [Curve; MAX_CURVES],
    n_curves: usize,
}

/// Where each bin sits between two band centres: the lower band, how much each of the two
/// bands *detects* it, and how much of the upper band's gain it *gets*.
struct BandMap {
    /// log2(k) for every bin (k = 0 unused), computed once.
    log2k: Vec<f64>,
    lo: Vec<u16>,
    det_lo: Vec<f64>,
    det_hi: Vec<f64>,
    gain_hi: Vec<f64>,
    /// Band centres in Hz (geometric centre of the band's bins).
    centre_hz: [f64; MAX_BANDS],
}

/// Band-layout / weighting constants (see the module docs). `Tuning::default()` is what ships;
/// the fields are public for the tuning sweep in `examples/tune.rs`.
///
/// The detection/gain shapes are derived **per pair of adjacent bands from their spacing in
/// bins**, because the window's main lobe (~±2 bins) is a fixed size in bins while band widths
/// range from a dozen bins to hundreds.
#[derive(Clone, Copy, Debug)]
pub struct Tuning {
    /// Narrowest band, in FFT bins (of whichever frame size is running).
    pub min_width_bins: f64,
    /// A band's detection reaches 0 this many bins before a neighbour's centre, so a loud tone
    /// sitting on that centre (main lobe ±2 bins) isn't seen at all.
    pub guard_bins: f64,
    /// Length of the detection taper (raised cosine), in bins.
    pub taper_bins: f64,
}

impl Default for Tuning {
    fn default() -> Self {
        Self {
            min_width_bins: 10.0,
            guard_bins: 2.5,
            taper_bins: 2.0,
        }
    }
}

/// Shape for one pair of adjacent bands, in `s ∈ [0,1]` from the lower centre to the upper one.
#[derive(Clone, Copy, Debug, Default)]
struct PairShape {
    /// Detection weight is 1 up to `flat`, raised cosine to 0 at `end` (mirrored for the
    /// upper band).
    flat: f64,
    end: f64,
    /// The gain crossfade (smoothstep) spans `[0.5 − w/2, 0.5 + w/2]`: only where *both* bands
    /// still detect at full weight, a main lobe's width (`guard`) clear of the taper.
    w: f64,
}

impl PairShape {
    fn new(t: &Tuning, spacing_bins: f64) -> Self {
        let sp = spacing_bins.max(1.0);
        let end = (1.0 - t.guard_bins / sp).clamp(0.5, 1.0);
        let flat = (end - t.taper_bins / sp).clamp(0.5, end);
        let w = (2.0 * (flat - t.guard_bins / sp - 0.5)).clamp(0.0, 1.0);
        Self { flat, end, w }
    }

    #[inline]
    fn detect(&self, x: f64) -> f64 {
        if x <= self.flat {
            1.0
        } else if x >= self.end {
            0.0
        } else {
            0.5 * (1.0 + m::cos(core::f64::consts::PI * (x - self.flat) / (self.end - self.flat)))
        }
    }

    #[inline]
    fn gain_hi(&self, s: f64) -> f64 {
        if self.w <= 0.0 {
            return if s < 0.5 {
                0.0
            } else if s > 0.5 {
                1.0
            } else {
                0.5
            };
        }
        let x = ((s - 0.5) / self.w + 0.5).clamp(0.0, 1.0);
        x * x * (3.0 - 2.0 * x)
    }
}

impl BandMap {
    fn new(bins: usize) -> Self {
        let log2k = (0..bins)
            .map(|k| {
                if k == 0 {
                    0.0
                } else {
                    m::log(k as f64) / core::f64::consts::LN_2
                }
            })
            .collect();
        Self {
            log2k,
            lo: vec![0; bins],
            det_lo: vec![0.0; bins],
            det_hi: vec![0.0; bins],
            gain_hi: vec![0.0; bins],
            centre_hz: [0.0; MAX_BANDS],
        }
    }

    /// Rebuild from band edges (bins). No allocation.
    fn build(
        &mut self,
        t: &Tuning,
        edges: &[u16; MAX_BANDS + 1],
        n_bands: usize,
        sr: f64,
        fft_size: usize,
    ) {
        let mut c = [0.0f64; MAX_BANDS];
        for (b, cb) in c.iter_mut().enumerate().take(n_bands) {
            let (e0, e1) = (edges[b] as usize, edges[b + 1] as usize);
            *cb = 0.5 * (self.log2k[e0] + self.log2k[e1]);
            self.centre_hz[b] = m::pow(2.0, *cb) * sr / fft_size as f64;
        }
        // per adjacent pair: spacing between centres in bins → detection/gain shape
        let mut shape = [PairShape::default(); MAX_BANDS];
        for b in 0..n_bands.saturating_sub(1) {
            shape[b] = PairShape::new(t, m::pow(2.0, c[b + 1]) - m::pow(2.0, c[b]));
        }
        let half = self.lo.len() - 1;
        let mut b = 0usize;
        for k in 0..=half {
            let u = self.log2k[k];
            let (lo, dl, dh, gh) = if k == 0 || k == half {
                // DC / Nyquist: follow the end bands, don't drive detection
                (if k == 0 { 0 } else { n_bands - 1 }, 0.0, 0.0, 0.0)
            } else if u <= c[0] {
                (0, 1.0, 0.0, 0.0)
            } else if u >= c[n_bands - 1] {
                (n_bands - 1, 1.0, 0.0, 0.0)
            } else {
                while u >= c[b + 1] {
                    b += 1;
                }
                let s = (u - c[b]) / (c[b + 1] - c[b]);
                let sh = &shape[b];
                (b, sh.detect(s), sh.detect(1.0 - s), sh.gain_hi(s))
            };
            self.lo[k] = lo as u16;
            self.det_lo[k] = dl;
            self.det_hi[k] = dh;
            self.gain_hi[k] = gh;
        }
    }
}

pub struct Speccomp {
    s: Shared,
    fft: RealFft,
    l: Channel,
    r: Channel,
    /// `config.on`: false → mix 0 and the identity path (latency kept).
    pub on: bool,
    /// `config.viz`: band envelopes/GR for the UI. Note: with the device off, viz also keeps
    /// the envelopes tracking the input (JS `measureEnvOnly`), which affects the audio after
    /// it's switched back on — part of the reference behaviour.
    pub viz: bool,
    viz_countdown: i32,
    viz_env: [f32; MAX_BANDS],
    viz_gr: [f32; MAX_BANDS],
    /// Band edges in Hz for the last viz update (`viz_n + 1` valid): the UI draws each band
    /// over its true span instead of assuming even spacing.
    viz_edges: [f32; MAX_BANDS + 1],
    viz_n: usize,
    viz_seq: u32,
}

#[inline]
fn lin2db(x: f64) -> f64 {
    20.0 * m::log10(m::max(1e-12, x))
}

/// Soft-knee downward compressor gain in dB for one band level.
#[inline]
fn comp_gain_db(level_db: f64, thresh_db: f64, ratio: f64, knee_db: f64) -> f64 {
    let over = level_db - thresh_db;
    if knee_db <= 0.01 {
        return if over <= 0.0 {
            0.0
        } else {
            -over * (1.0 - 1.0 / ratio)
        };
    }
    let half = knee_db * 0.5;
    if over < -half {
        return 0.0;
    }
    if over > half {
        return -over * (1.0 - 1.0 / ratio);
    }
    let x = over + half;
    ((1.0 / ratio - 1.0) * x * x) / (2.0 * knee_db)
}

/// Log-spaced band edges in bin indices `[1 .. fft_size/2]`, `n_req` bands requested, none
/// narrower than `min_w` bins. Returns the band count actually laid out (≤ `n_req`: bands the
/// FFT can't resolve at the low end merge instead of pretending).
fn build_band_map(
    edges: &mut [u16; MAX_BANDS + 1],
    fft_size: usize,
    sr: f64,
    n_req: usize,
    min_w: usize,
) -> usize {
    let half = fft_size / 2;
    let f_min = 40.0;
    let f_max = sr * 0.45;
    edges[0] = 1;
    let mut b = 0usize;
    for i in 1..=n_req {
        let t = i as f64 / n_req as f64;
        let hz = f_min * m::pow(f_max / f_min, t);
        let target = m::js_round((hz * fft_size as f64) / sr) as usize;
        let e = (edges[b] as usize + min_w).max(target);
        b += 1;
        if e + min_w / 2 >= half || i == n_req {
            edges[b] = half as u16;
            break;
        }
        edges[b] = e as u16;
    }
    b
}

/// Where a frequency sits for `tilt`: −1 at 20 Hz … +1 at 20 kHz, log-spaced — the same axis the
/// editor draws the threshold line on, so the line *is* the threshold applied. (The JS used the
/// band index, which only matched while bands were evenly log-spaced from 40 Hz.)
#[inline]
pub fn tilt_position(hz: f64) -> f64 {
    const LN_SPAN: f64 = 6.907_755_278_982_137; // ln(20 000 / 20)
    (2.0 * m::log(hz / 20.0) / LN_SPAN - 1.0).clamp(-1.0, 1.0)
}

#[inline]
fn bell_weight(freq_hz: f64, center_hz: f64, q: f64) -> f64 {
    // JS: if (!(freqHz > 0) || !(centerHz > 0)) return 0 — NaN-safe
    #[allow(clippy::neg_cmp_op_on_partial_ord)]
    if !(freq_hz > 0.0) || !(center_hz > 0.0) {
        return 0.0;
    }
    let oct = m::log(freq_hz / center_hz) / core::f64::consts::LN_2;
    let w = m::max(0.15, q);
    let a = oct * w * 1.8;
    m::exp(-(a * a))
}

/// (threshold, ratio, range cap) for one band: global threshold/ratio + tilt, pulled toward
/// the dynamic nodes by bell weight (JS `_curveAt`).
#[inline]
fn curve_at(
    s: &Shared,
    freq_hz: f64,
    global_thresh: f64,
    tilt: f64,
    band_t: f64,
    global_ratio: f64,
) -> (f64, f64, f64) {
    let mut thr = global_thresh + tilt * band_t * 12.0;
    let mut ratio = global_ratio;
    let mut range_cap = 48.0;
    let mut w_sum = 0.0;
    let mut ratio_acc = 0.0;
    let mut range_acc = 0.0;
    for c in &s.curves[..s.n_curves] {
        if !c.on {
            continue;
        }
        let w = bell_weight(freq_hz, c.freq, js_or(c.q, 1.0));
        if w < 0.02 {
            continue;
        }
        thr = thr + w * (c.threshold - thr);
        ratio_acc += w * js_or(c.ratio, global_ratio);
        range_acc += w * js_or(c.range, 12.0);
        w_sum += w;
    }
    if w_sum > 0.05 {
        ratio = ratio_acc / w_sum;
        range_cap = range_acc / w_sum;
    }
    (thr, m::max(1.01, ratio), range_cap)
}

/// Windowed forward FFT of the input FIFO into `spec`.
#[inline]
fn analyse(ch: &mut Channel, s: &Shared, fft: &mut RealFft) {
    for (i, &w) in s.window.iter().enumerate() {
        ch.time[i] = ch.in_fifo[i] * w;
    }
    fft.forward(&mut ch.time, &mut ch.spec);
}

/// Band powers over the overlapping detection windows → envelopes.
#[inline]
fn detect(ch: &mut Channel, s: &Shared, atk: f64, rel: f64) {
    let nb = s.n_bands;
    let mp = &s.map;
    ch.power[..nb].fill(0.0);
    for (k, c) in ch.spec.iter().enumerate() {
        let p = c.norm_sqr();
        let lo = mp.lo[k] as usize;
        ch.power[lo] += mp.det_lo[k] * p;
        let dh = mp.det_hi[k];
        if dh > 0.0 {
            ch.power[lo + 1] += dh * p;
        }
    }
    for b in 0..nb {
        let rms = m::sqrt(ch.power[b] * ch.level_scale);
        let env = ch.env[b];
        let coef = if rms > env { atk } else { rel };
        ch.env[b] = flush_denormal(coef * env + (1.0 - coef) * rms);
    }
}

fn process_frame(ch: &mut Channel, s: &Shared, fft: &mut RealFft, f: &Frame) {
    let nb = s.n_bands;
    analyse(ch, s, fft);

    let atk = m::exp(-f.hop_sec / m::max(0.001, f.attack));
    let rel = m::exp(-f.hop_sec / m::max(0.001, f.release));
    detect(ch, s, atk, rel);

    for b in 0..nb {
        let fc = s.map.centre_hz[b];
        let (thr, ratio, range_cap) =
            curve_at(s, fc, f.threshold, f.tilt, tilt_position(fc), f.ratio);
        let mut g_db = comp_gain_db(lin2db(ch.env[b]), thr, ratio, f.knee);
        if range_cap > 0.0 && g_db < -range_cap {
            g_db = -range_cap;
        }
        ch.gr_db[b] = -g_db;
    }

    // per-bin gain: dB-interpolated between band centres (+ makeup), no steps at band edges.
    // Most bins sit wholly in one band (a = 0 or 1): reuse that band's linear gain and only
    // evaluate exp() inside the crossfades.
    const DB_TO_LN: f64 = core::f64::consts::LN_10 / 20.0;
    for b in 0..nb {
        ch.power[b] = m::exp((f.makeup - ch.gr_db[b]) * DB_TO_LN); // reuse scratch: linear gain
    }
    let mp = &s.map;
    for (k, c) in ch.spec.iter_mut().enumerate() {
        let lo = mp.lo[k] as usize;
        let a = mp.gain_hi[k];
        let g = if a <= 0.0 {
            ch.power[lo]
        } else if a >= 1.0 {
            ch.power[lo + 1]
        } else {
            let g_db = -ch.gr_db[lo] + a * (ch.gr_db[lo] - ch.gr_db[lo + 1]);
            m::exp((g_db + f.makeup) * DB_TO_LN)
        };
        *c *= g;
    }

    fft.inverse(&mut ch.spec, &mut ch.time);

    for (o, (t, w)) in ch.out_fifo.iter_mut().zip(ch.time.iter().zip(&s.window)) {
        *o += t * w;
    }
}

fn identity_frame(ch: &mut Channel, window: &[f64]) {
    for (i, &w) in window.iter().enumerate() {
        ch.out_fifo[i] += ch.in_fifo[i] * w * w;
    }
}

/// Envelopes for the viz while bypassed (no GR applied to audio).
fn measure_env_only(ch: &mut Channel, s: &Shared, fft: &mut RealFft, f: &Frame) {
    analyse(ch, s, fft);
    let atk = m::exp(-f.hop_sec / m::max(0.001, f.attack));
    let rel = m::exp(-f.hop_sec / m::max(0.001, f.release));
    detect(ch, s, atk, rel);
    ch.gr_db[..s.n_bands].fill(0.0);
}

impl Shared {
    /// Lay out bands for `n_req` and rebuild the per-bin map. No allocation.
    fn relayout(&mut self) {
        // in bins of *this* frame: the window's main lobe is ~4 bins wide at any frame size, so
        // high quality (4096) resolves bands half as wide in Hz
        let min_w = m::js_round(self.tuning.min_width_bins).max(1.0) as usize;
        self.n_bands = build_band_map(&mut self.edges, self.fft_size, self.sr, self.n_req, min_w);
        self.map.build(
            &self.tuning,
            &self.edges,
            self.n_bands,
            self.sr,
            self.fft_size,
        );
    }
}

impl Speccomp {
    /// All memory is allocated here; `process` never allocates.
    pub fn new(sample_rate: f64, quality: Quality) -> Self {
        let (fft_size, hop) = match quality {
            Quality::Low => (2048, 512),
            Quality::High => (4096, 1024),
        };
        let mut window = vec![0.0f64; fft_size];
        make_hann(&mut window);
        let level_scale = 2.0 / (fft_size as f64 * sum_sq(&window));
        let mut s = Shared {
            sr: sample_rate,
            fft_size,
            hop,
            ola_gain: ola_gain(&window, hop),
            window,
            n_bands: 24,
            n_req: 24,
            tuning: Tuning::default(),
            edges: [0; MAX_BANDS + 1],
            map: BandMap::new(fft_size / 2 + 1),
            curves: [Curve::OFF; MAX_CURVES],
            n_curves: 0,
        };
        s.relayout();
        Self {
            fft: RealFft::new(fft_size),
            l: Channel::new(fft_size, hop, level_scale),
            r: Channel::new(fft_size, hop, level_scale),
            s,
            on: true,
            viz: false,
            viz_countdown: 0,
            viz_env: [0.0; MAX_BANDS],
            viz_gr: [0.0; MAX_BANDS],
            viz_edges: [0.0; MAX_BANDS + 1],
            viz_n: 0,
            viz_seq: 0,
        }
    }

    /// Latency in samples (the dry delay = one FFT frame).
    pub fn latency_samples(&self) -> usize {
        self.s.fft_size
    }

    /// Replace the dynamic nodes (JS `config.curves`). Extra entries past `MAX_CURVES` are
    /// dropped. Call between blocks.
    pub fn set_curves(&mut self, curves: &[Curve]) {
        let n = curves.len().min(MAX_CURVES);
        self.s.curves[..n].copy_from_slice(&curves[..n]);
        self.s.n_curves = n;
    }

    fn ensure_bands(&mut self, focus: f64) {
        let n = m::max(12.0, m::min(48.0, 12.0 + m::js_round(focus * 36.0))) as usize;
        if n == self.s.n_req {
            return;
        }
        self.s.n_req = n;
        self.s.relayout();
    }

    /// Replace the layout/weighting constants (tuning sweeps and tests). Allocation-free.
    #[doc(hidden)]
    pub fn set_tuning(&mut self, t: Tuning) {
        self.s.tuning = t;
        self.s.relayout();
    }

    /// One block. `in_r` may alias `in_l`; `out_r == None` is a mono output (right channel
    /// not computed). Panics (debug) if slices are shorter than `in_l.len()`.
    pub fn process(
        &mut self,
        in_l: &[f32],
        in_r: &[f32],
        out_l: &mut [f32],
        mut out_r: Option<&mut [f32]>,
        p: &Params,
    ) {
        self.ensure_bands(p.focus as f64);
        let f = Frame {
            threshold: p.threshold as f64,
            ratio: m::max(1.01, p.ratio as f64),
            attack: p.attack as f64,
            release: p.release as f64,
            knee: p.knee as f64,
            makeup: p.makeup as f64,
            tilt: p.tilt as f64,
            hop_sec: self.s.hop as f64 / self.s.sr,
        };
        let mix = if self.on { p.mix as f64 } else { 0.0 };
        let active = self.on && mix > 0.001;

        for i in 0..in_l.len() {
            out_l[i] = self.step(true, js_or_zero(in_l[i]), mix, active, &f) as f32;
            if let Some(o) = out_r.as_deref_mut() {
                o[i] = self.step(false, js_or_zero(in_r[i]), mix, active, &f) as f32;
            }
        }
    }

    #[inline]
    fn step(&mut self, left: bool, x: f32, mix: f64, active: bool, f: &Frame) -> f64 {
        let s = &self.s;
        let fft = &mut self.fft;
        let ch = if left { &mut self.l } else { &mut self.r };
        let (n, hop) = (s.fft_size, s.hop);

        let dry = ch.dry_delay[ch.dry_idx];
        ch.dry_delay[ch.dry_idx] = x;
        ch.dry_idx += 1;
        if ch.dry_idx >= n {
            ch.dry_idx = 0;
        }

        let mut wet = 0.0f64;
        if ch.out_avail > 0 {
            wet = ch.out_queue[ch.out_read] * s.ola_gain;
            ch.out_read += 1;
            ch.out_avail -= 1;
        }

        ch.in_fifo[ch.fill] = x as f64;
        ch.fill += 1;

        if ch.fill >= n {
            if active {
                process_frame(ch, s, fft, f);
            } else {
                identity_frame(ch, &s.window);
                // still measure input so the viz works with the device switched off
                if left && self.viz {
                    measure_env_only(ch, s, fft, f);
                }
            }

            if left && self.viz {
                self.viz_countdown -= 1;
                if self.viz_countdown <= 0 {
                    self.viz_countdown = VIZ_EVERY_FRAMES;
                    let nb = s.n_bands;
                    for b in 0..nb {
                        let t = (lin2db(ch.env[b]) + 60.0) / 60.0;
                        // same as JS `t < 0 ? 0 : t > 1 ? 1 : t`, NaN included
                        self.viz_env[b] = t.clamp(0.0, 1.0) as f32;
                        let gr = ch.gr_db[b];
                        self.viz_gr[b] =
                            m::min(1.0, if gr.is_nan() || gr == 0.0 { 0.0 } else { gr } / 24.0)
                                as f32;
                    }
                    let bin_hz = s.sr / s.fft_size as f64;
                    for (e, &k) in self.viz_edges.iter_mut().zip(&s.edges).take(nb + 1) {
                        *e = (k as f64 * bin_hz) as f32;
                    }
                    self.viz_n = nb;
                    self.viz_seq = self.viz_seq.wrapping_add(1);
                }
            }

            ch.out_queue[..hop].copy_from_slice(&ch.out_fifo[..hop]);
            ch.out_read = 0;
            ch.out_avail = hop;
            ch.in_fifo.copy_within(hop.., 0);
            ch.out_fifo.copy_within(hop.., 0);
            ch.out_fifo[n - hop..].fill(0.0);
            ch.fill = n - hop;
        }

        if mix < 0.0001 {
            return dry as f64;
        }
        dry as f64 * (1.0 - mix) + wet * mix
    }

    /// Band envelopes, 0..1 over −60..0 dBFS (first `viz_len()` valid).
    pub fn viz_env(&self) -> &[f32; MAX_BANDS] {
        &self.viz_env
    }
    /// Band gain reduction, 0..1 over 0..24 dB (first `viz_len()` valid).
    pub fn viz_gr(&self) -> &[f32; MAX_BANDS] {
        &self.viz_gr
    }
    /// Band edges in Hz (first `viz_len() + 1` valid).
    pub fn viz_edges(&self) -> &[f32; MAX_BANDS + 1] {
        &self.viz_edges
    }
    /// Bands in the last viz update.
    pub fn viz_len(&self) -> usize {
        self.viz_n
    }
    pub fn viz_seq(&self) -> u32 {
        self.viz_seq
    }
    pub fn n_bands(&self) -> usize {
        self.s.n_bands
    }

    /// Lower edge of band `b` in Hz (`b == n_bands()` gives the top edge).
    pub fn band_edge_hz(&self, b: usize) -> f64 {
        self.s.edges[b] as f64 * self.s.sr / self.s.fft_size as f64
    }

    /// Centre of band `b` in Hz: the geometric centre of its bins, where it alone sets the gain
    /// (and the frequency its dynamic-node weighting uses).
    pub fn band_center_hz(&self, b: usize) -> f64 {
        self.s.map.centre_hz[b]
    }
}
