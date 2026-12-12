//! Speccomp: spectral compressor (log bands, magnitude gains, phase untouched).
//!
//! A line-for-line port of `src/daw/worklets/speccomp-processor.js`, which stays the reference:
//! `npm run dsp:null` requires peak |JS − WASM| ≤ −120 dBFS. Exactness rules (as cliplim):
//! `f64` arithmetic (JS numbers), `f32` wherever JS stores into a `Float32Array` (FIFOs, FFT
//! buffers, envelopes, gains: rounded at each store), `u16` band edges (`Uint16Array`), JS
//! evaluation order, `Math.round` and `x || d` semantics from `ain_dsp_core`.
//!
//! Signal path per channel (SPECTRAL.md §5): Hann STFT (2048/512 low, 4096/1024 high) →
//! per-band RMS (Parseval-calibrated, so `threshold` is dBFS) → attack/release envelope →
//! soft-knee gain, pulled toward the user's "dynamic nodes" (bell-weighted curves) and capped
//! by their range → gains on the bins → ISTFT / OLA (`hop/Σw²`). Dry/wet against a dry delay
//! of `fftSize` samples (the device latency), so blends don't comb.
//!
//! Recursive state: the band envelopes are `f32`, so they flush on their own (an `f32` store of
//! a value below ~1e-45 is 0) and never sit in the `f64` subnormal range; no extra flush is
//! needed — and adding one would break bit-exactness against the JS.
#![no_std]

extern crate alloc;

use ain_dsp_core::stft::{fft_tw, fft_twiddles, make_hann, ola_gain, sum_sq};
use ain_dsp_core::{js_or, js_or_zero, m};
use alloc::vec;
use alloc::vec::Vec;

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
    in_fifo: Vec<f32>,
    out_fifo: Vec<f32>,
    out_queue: Vec<f32>,
    dry_delay: Vec<f32>,
    fill: usize,
    out_read: usize,
    out_avail: usize,
    dry_idx: usize,
    re: Vec<f32>,
    im: Vec<f32>,
    env: [f32; MAX_BANDS],
    band_gain: [f32; MAX_BANDS],
    gr_db: [f32; MAX_BANDS],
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
            re: vec![0.0; fft_size],
            im: vec![0.0; fft_size],
            env: [0.0; MAX_BANDS],
            band_gain: [0.0; MAX_BANDS],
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
    window: Vec<f32>,
    ola_gain: f64,
    /// Precomputed FFT twiddles (bit-identical to the JS recurrence; see `fft_tw`).
    tw_re: Vec<f64>,
    tw_im: Vec<f64>,
    n_bands: usize,
    edges: [u16; MAX_BANDS + 1],
    curves: [Curve; MAX_CURVES],
    n_curves: usize,
}

pub struct Speccomp {
    s: Shared,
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
    viz_n: usize,
    viz_seq: u32,
}

#[inline]
fn db2lin(db: f64) -> f64 {
    m::pow(10.0, db / 20.0)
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

/// Log-spaced band edges in bin indices `[1 .. fft_size/2]` (JS `buildBandMap`).
fn build_band_map(edges: &mut [u16; MAX_BANDS + 1], fft_size: usize, sr: f64, n_bands: usize) {
    let half = (fft_size / 2) as f64;
    let f_min = 40.0;
    let f_max = sr * 0.45;
    edges[0] = 1;
    for b in 1..=n_bands {
        let t = b as f64 / n_bands as f64;
        let hz = f_min * m::pow(f_max / f_min, t);
        let e = m::min(
            half,
            m::max(
                edges[b - 1] as f64 + 1.0,
                m::js_round((hz * fft_size as f64) / sr),
            ),
        );
        edges[b] = e as u16;
    }
    edges[n_bands] = half as u16;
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

/// Windowed forward FFT of the input FIFO into `re`/`im`.
#[inline]
fn analyse(ch: &mut Channel, s: &Shared) {
    for (i, &w) in s.window.iter().enumerate() {
        ch.re[i] = (ch.in_fifo[i] as f64 * w as f64) as f32;
        ch.im[i] = 0.0;
    }
    fft_tw(&mut ch.re, &mut ch.im, false, &s.tw_re, &s.tw_im);
}

/// Band RMS (Parseval) → envelope, for band `b`. Returns nothing; updates `env[b]`.
#[inline]
fn track_band(ch: &mut Channel, i0: usize, i1: usize, b: usize, atk: f64, rel: f64) {
    let mut sum = 0.0f64;
    for k in i0..i1 {
        let mr = ch.re[k] as f64;
        let mi = ch.im[k] as f64;
        sum += mr * mr + mi * mi;
    }
    let rms = m::sqrt(sum * ch.level_scale);
    let env = ch.env[b] as f64;
    let coef = if rms > env { atk } else { rel };
    ch.env[b] = (coef * env + (1.0 - coef) * rms) as f32;
}

fn process_frame(ch: &mut Channel, s: &Shared, f: &Frame) {
    let n = s.fft_size;
    let nb = s.n_bands;
    analyse(ch, s);

    let atk = m::exp(-f.hop_sec / m::max(0.001, f.attack));
    let rel = m::exp(-f.hop_sec / m::max(0.001, f.release));
    let makeup_lin = db2lin(f.makeup);

    for b in 0..nb {
        let i0 = s.edges[b] as usize;
        let i1 = s.edges[b + 1] as usize;
        track_band(ch, i0, i1, b, atk, rel);

        let band_t = if nb <= 1 {
            0.0
        } else {
            (b as f64 / (nb - 1) as f64) * 2.0 - 1.0
        };
        let mid_bin = (i0 + i1) as f64 * 0.5;
        let freq_hz = (mid_bin * s.sr) / n as f64;
        let (thr, ratio, range_cap) = curve_at(s, freq_hz, f.threshold, f.tilt, band_t, f.ratio);
        let mut g_db = comp_gain_db(lin2db(ch.env[b] as f64), thr, ratio, f.knee);
        if range_cap > 0.0 && g_db < -range_cap {
            g_db = -range_cap;
        }
        ch.gr_db[b] = (-g_db) as f32;
        ch.band_gain[b] = (db2lin(g_db) * makeup_lin) as f32;
    }

    for b in 0..nb {
        let g = ch.band_gain[b] as f64;
        for k in s.edges[b] as usize..s.edges[b + 1] as usize {
            ch.re[k] = (ch.re[k] as f64 * g) as f32;
            ch.im[k] = (ch.im[k] as f64 * g) as f32;
        }
    }
    // DC + Nyquist lightly follow first/last band
    ch.re[0] = (ch.re[0] as f64 * ch.band_gain[0] as f64) as f32;
    ch.im[0] = 0.0;
    let last_g = ch.band_gain[nb - 1] as f64;
    ch.re[n / 2] = (ch.re[n / 2] as f64 * last_g) as f32;
    ch.im[n / 2] = 0.0;
    for k in 1..n / 2 {
        ch.re[n - k] = ch.re[k];
        ch.im[n - k] = -ch.im[k];
    }

    fft_tw(&mut ch.re, &mut ch.im, true, &s.tw_re, &s.tw_im);

    for i in 0..n {
        ch.out_fifo[i] = (ch.out_fifo[i] as f64 + ch.re[i] as f64 * s.window[i] as f64) as f32;
    }
}

fn identity_frame(ch: &mut Channel, window: &[f32]) {
    for (i, &w) in window.iter().enumerate() {
        let w = w as f64;
        ch.out_fifo[i] = (ch.out_fifo[i] as f64 + ch.in_fifo[i] as f64 * w * w) as f32;
    }
}

/// Envelopes for the viz while bypassed (no GR applied to audio).
fn measure_env_only(ch: &mut Channel, s: &Shared, f: &Frame) {
    analyse(ch, s);
    let atk = m::exp(-f.hop_sec / m::max(0.001, f.attack));
    let rel = m::exp(-f.hop_sec / m::max(0.001, f.release));
    for b in 0..s.n_bands {
        track_band(
            ch,
            s.edges[b] as usize,
            s.edges[b + 1] as usize,
            b,
            atk,
            rel,
        );
        ch.gr_db[b] = 0.0;
    }
}

impl Speccomp {
    /// All memory is allocated here; `process` never allocates.
    pub fn new(sample_rate: f64, quality: Quality) -> Self {
        let (fft_size, hop) = match quality {
            Quality::Low => (2048, 512),
            Quality::High => (4096, 1024),
        };
        let mut window = vec![0.0f32; fft_size];
        make_hann(&mut window);
        let level_scale = 2.0 / (fft_size as f64 * sum_sq(&window));
        let (mut tw_re, mut tw_im) = (vec![0.0f64; fft_size], vec![0.0f64; fft_size]);
        fft_twiddles(fft_size, &mut tw_re, &mut tw_im);
        let mut s = Shared {
            sr: sample_rate,
            fft_size,
            hop,
            ola_gain: ola_gain(&window, hop),
            window,
            tw_re,
            tw_im,
            n_bands: 24,
            edges: [0; MAX_BANDS + 1],
            curves: [Curve::OFF; MAX_CURVES],
            n_curves: 0,
        };
        build_band_map(&mut s.edges, fft_size, sample_rate, s.n_bands);
        Self {
            l: Channel::new(fft_size, hop, level_scale),
            r: Channel::new(fft_size, hop, level_scale),
            s,
            on: true,
            viz: false,
            viz_countdown: 0,
            viz_env: [0.0; MAX_BANDS],
            viz_gr: [0.0; MAX_BANDS],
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
        if n == self.s.n_bands {
            return;
        }
        self.s.n_bands = n;
        build_band_map(&mut self.s.edges, self.s.fft_size, self.s.sr, n);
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
            wet = ch.out_queue[ch.out_read] as f64 * s.ola_gain;
            ch.out_read += 1;
            ch.out_avail -= 1;
        }

        ch.in_fifo[ch.fill] = x;
        ch.fill += 1;

        if ch.fill >= n {
            if active {
                process_frame(ch, s, f);
            } else {
                identity_frame(ch, &s.window);
                // still measure input so the viz works with the device switched off
                if left && self.viz {
                    measure_env_only(ch, s, f);
                }
            }

            if left && self.viz {
                self.viz_countdown -= 1;
                if self.viz_countdown <= 0 {
                    self.viz_countdown = VIZ_EVERY_FRAMES;
                    let nb = s.n_bands;
                    for b in 0..nb {
                        let t = (lin2db(ch.env[b] as f64) - -60.0) / 60.0;
                        // same as JS `t < 0 ? 0 : t > 1 ? 1 : t`, NaN included
                        self.viz_env[b] = t.clamp(0.0, 1.0) as f32;
                        let gr = ch.gr_db[b] as f64;
                        self.viz_gr[b] =
                            m::min(1.0, if gr.is_nan() || gr == 0.0 { 0.0 } else { gr } / 24.0)
                                as f32;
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
}
