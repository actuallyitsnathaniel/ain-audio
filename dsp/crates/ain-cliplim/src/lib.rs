//! Cliplim: true-peak lookahead limiter + anti-aliased soft clipper + detail preserve.
//!
//! The reference implementation (ADR-0003). Rebuilt from the bit-exact port of
//! `cliplim-processor.js` (retired in plan 2.6).
//!
//! Signal flow (stereo-linked):
//! 1. **True-peak lookahead gain** (`lookahead > 0`): peaks are detected on a 4× interpolated
//!    signal ([`TP_TAPS`]-tap polyphase FIR), so inter-sample overshoot counts. The per-sample
//!    target gain `min(1, ceiling / peak)` goes through a sliding **minimum** over the lookahead
//!    window (O(1) monotonic deque), an exponential **release**, and a **box average** over the
//!    same window: the gain ramps linearly into every peak and reaches its target exactly when
//!    the peak arrives — never late, no gain steps (the JS jumped instantly).
//! 2. **Soft clip at the ceiling, 4× oversampled + first-order ADAA** ([`OS_TAPS`]-tap polyphase
//!    FIRs, Kaiser; the clip curve averaged between samples via its closed-form antiderivative).
//!    Only the clipped-off *delta* is computed at 4× and filtered back down, then subtracted
//!    from the delayed signal: below the ceiling the output is **bit-identical** to the input,
//!    and above it the clipper's harmonics no longer fold back as aliases.
//! 3. **Preserve**: the difference between the (delayed) input and the limited/clipped signal,
//!    high-passed at 2.8 kHz, is mixed back by `preserve` (Au5-style detail restore of what
//!    *both* stages removed).
//! 4. **The ceiling holds after the restore**: the restored signal goes through the same
//!    true-peak lookahead limiter again (stereo-linked), so detail comes back as emphasis
//!    *inside* the ceiling. (It used to be allowed over "by design": +5 dB on drums limited
//!    hard — audit B7.) A hard clip can't do it: band-limiting a clipped multi-dB over
//!    overshoots again by ~2 dB, which is why stage 1 is gain-based too. With lookahead off
//!    there's nothing to look ahead with, so stage 4 is the 4× hard clip — best effort.
//!    Always in the path, so latency doesn't move with `preserve`.
//! 4. **Dry/wet** against a dry delay equal to the whole latency, so blends don't comb.
//!
//! Latency (`latency_samples`): `OS_DELAY` (36) always, plus `TP_DELAY` + `HOLD_GUARD` +
//! lookahead samples when the lookahead stage is on. Integer by construction (FIR lengths with
//! `(N − 1) / 8` integral).
#![no_std]

extern crate alloc;

use ain_dsp_core::{fir, flush_denormal, js_or_zero, m};
use alloc::vec;
use alloc::vec::Vec;

pub const MAX_LOOK_MS: f64 = 20.0;
/// Length of each scrolling viz history (input / output peak).
pub const VIZ_BINS: usize = 64;
/// Samples per viz history step.
pub const VIZ_STEP: u32 = 32;

/// Oversampling factor for the clipper and the true-peak detector.
pub const OS: usize = 4;
/// Clipper interpolator FIR length (hi-rate taps), Kaiser β 8, cutoff at the base Nyquist:
/// 72 hi-rate samples of delay.
pub const OS_TAPS: usize = 145;
/// Clipper decimator length: one tap shorter (71.5 samples of delay) to absorb the half-sample
/// delay of first-order ADAA, so the round trip stays exactly `OS_DELAY` base samples.
pub const DEC_TAPS: usize = OS_TAPS - 1;
/// True-peak detector interpolator length (hi-rate taps). Measured: 49 taps (BS.1770-class)
/// let full-band noise overshoot the ceiling by 1.9 dB, 97 by 0.9 dB, 145 holds it for content
/// up to 20 kHz.
pub const TP_TAPS: usize = 145;
/// Base-rate delay of the clipper's up + down round trip.
pub const OS_DELAY: usize = (OS_TAPS - 1) / OS; // 36
/// Base-rate delay of the true-peak interpolator.
pub const TP_DELAY: usize = (TP_TAPS - 1) / (2 * OS);
/// Samples on each side of a detected peak over which the gain is held at (or under) that
/// peak's target: an inter-sample value is interpolated from its neighbours, so the gain must
/// be down across them, not only at the peak sample.
pub const HOLD_GUARD: usize = 4;

const OS_PHASE_TAPS: usize = OS_TAPS.div_ceil(OS); // 37
const TP_PHASE_TAPS: usize = TP_TAPS.div_ceil(OS); // 13

/// Parameter block, in the order the worklet shim writes it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Params {
    /// dBFS, −24..0 (true-peak ceiling)
    pub ceiling: f32,
    /// soft-knee amount, 0..1
    pub soft: f32,
    /// detail restore, 0..1
    pub preserve: f32,
    /// ms, 0..20 (0 = clipper only)
    pub lookahead: f32,
    /// ms, 5..500
    pub release: f32,
    /// dry/wet, 0..1
    pub mix: f32,
}

impl Params {
    pub const COUNT: usize = 6;

    /// From the shim's flat block `[ceiling, soft, preserve, lookahead, release, mix]`.
    pub fn from_slice(p: &[f32]) -> Self {
        Self {
            ceiling: p[0],
            soft: p[1],
            preserve: p[2],
            lookahead: p[3],
            release: p[4],
            mix: p[5],
        }
    }
}

impl Default for Params {
    /// The processor's `parameterDescriptors` defaults.
    fn default() -> Self {
        Self {
            ceiling: -0.5,
            soft: 0.35,
            preserve: 0.55,
            lookahead: 2.0,
            release: 80.0,
            mix: 1.0,
        }
    }
}

// ───────────────────────────── FIR design ─────────────────────────────

/// Kaiser-windowed-sinc lowpass at the hi rate, cutoff `fc_base` (fraction of the *base*
/// sample rate), normalized to unit DC gain (shared design: `ain_dsp_core::fir`).
fn design_lowpass(taps: usize, fc_base: f64, beta: f64) -> Vec<f64> {
    let mut h = vec![0.0; taps];
    fir::design_lowpass_into(&mut h, fc_base, beta, OS);
    h
}

/// Split a hi-rate lowpass into `OS` interpolation phases with `×OS` gain (zero-stuffing),
/// each stored **reversed** (oldest-first, to match [`History::window`]):
/// `phases[p][K − 1 − k] = OS·h[OS·k + p]` (zero past the end).
fn polyphase<const K: usize>(h: &[f64]) -> [[f64; K]; OS] {
    let mut ph = [[0.0; K]; OS];
    for (j, &v) in h.iter().enumerate() {
        ph[j % OS][K - 1 - j / OS] = v * OS as f64;
    }
    ph
}

// ───────────────────────────── building blocks ─────────────────────────────

use fir::dot;

/// Mirrored ring buffer: every sample is written twice, so the last `K` samples are always one
/// contiguous slice (oldest → newest) — no wrap-around inside the FIR loops.
struct History<const K: usize> {
    buf: Vec<f64>,
    /// next write position (also the oldest sample of the window)
    w: usize,
}

impl<const K: usize> History<K> {
    fn new() -> Self {
        Self {
            buf: vec![0.0; 2 * K],
            w: 0,
        }
    }
    #[inline]
    fn push(&mut self, x: f64) {
        self.buf[self.w] = x;
        self.buf[self.w + K] = x;
        self.w = if self.w + 1 == K { 0 } else { self.w + 1 };
    }
    /// The last `K` samples, oldest first.
    #[inline]
    fn window(&self) -> &[f64] {
        &self.buf[self.w..self.w + K]
    }
    /// `Σ_k phase[k]·x[n − k]` with `phase_rev` stored oldest-first (reversed).
    #[inline]
    fn dot(&self, phase_rev: &[f64; K]) -> f64 {
        dot(phase_rev, self.window())
    }
}

/// Delay line with a variable read offset (≤ capacity − 1).
struct Delay {
    buf: Vec<f64>,
    w: usize,
}

impl Delay {
    fn new(cap: usize) -> Self {
        Self {
            buf: vec![0.0; cap.max(1)],
            w: 0,
        }
    }
    /// Write `x`, return the sample written `d` samples ago (`d = 0` → `x`).
    #[inline]
    fn tick(&mut self, x: f64, d: usize) -> f64 {
        let n = self.buf.len();
        self.buf[self.w] = x;
        let r = (self.w + n - d) % n;
        self.w = if self.w + 1 == n { 0 } else { self.w + 1 };
        self.buf[r]
    }
    /// The sample written `d` samples before the last `tick`'s (`d = 0` → that sample).
    #[inline]
    fn at(&self, d: usize) -> f64 {
        let n = self.buf.len();
        self.buf[(self.w + 2 * n - 1 - d) % n]
    }
}

/// Sliding-window minimum over a variable window: O(1) amortized, fixed capacity.
struct SlidingMin {
    idx: Vec<u64>,
    val: Vec<f64>,
    head: usize,
    len: usize,
}

impl SlidingMin {
    fn new(cap: usize) -> Self {
        Self {
            idx: vec![0; cap],
            val: vec![0.0; cap],
            head: 0,
            len: 0,
        }
    }
    /// Push sample `n` (strictly increasing) with value `v`; return min over `(n − window, n]`.
    #[inline]
    fn push(&mut self, n: u64, v: f64, window: usize) -> f64 {
        let cap = self.idx.len();
        while self.len > 0 {
            let back = (self.head + self.len - 1) % cap;
            if self.val[back] >= v {
                self.len -= 1; // can never be the minimum again
            } else {
                break;
            }
        }
        let slot = (self.head + self.len) % cap;
        self.idx[slot] = n;
        self.val[slot] = v;
        self.len += 1;
        while n - self.idx[self.head] >= window as u64 {
            self.head = (self.head + 1) % cap;
            self.len -= 1;
        }
        self.val[self.head]
    }
}

/// Running box average over the last `w` values; exactly `1.0` while every value is `1.0`.
struct BoxAvg {
    buf: Vec<f64>,
    pos: usize,
    w: usize,
    sum: f64,
    ones: usize,
}

impl BoxAvg {
    fn new(cap: usize) -> Self {
        Self {
            buf: vec![1.0; cap],
            pos: 0,
            w: 1,
            sum: 1.0,
            ones: usize::MAX / 2,
        }
    }
    /// Change the window (only when lookahead changes): recompute the sum exactly.
    fn set_window(&mut self, w: usize) {
        if w == self.w {
            return;
        }
        self.w = w;
        let cap = self.buf.len();
        self.sum = (0..w).map(|k| self.buf[(self.pos + cap - k) % cap]).sum();
    }
    #[inline]
    fn push(&mut self, v: f64) -> f64 {
        let cap = self.buf.len();
        self.pos = if self.pos + 1 == cap { 0 } else { self.pos + 1 };
        let old = self.buf[(self.pos + cap - self.w) % cap];
        self.buf[self.pos] = v;
        self.sum += v - old;
        self.ones = if v == 1.0 {
            self.ones.saturating_add(1)
        } else {
            0
        };
        if self.ones >= self.w {
            self.sum = self.w as f64; // re-anchor: no drift, exactly unity when idle
            return 1.0;
        }
        self.sum / self.w as f64
    }
}

/// Peak picker over a 4× interpolated stream that also catches the maximum *between* grid
/// points: at each local maximum of |u| it fits a parabola through the three samples. (On a 4×
/// grid a 20 kHz peak can sit 20° of phase off-grid → read up to 0.56 dB low.)
#[derive(Clone, Copy, Default)]
struct PeakPick {
    a: f64,
    b: f64,
}

impl PeakPick {
    /// Feed the next interpolated sample; returns the peak estimate it confirms (≥ |c|).
    #[inline]
    fn push(&mut self, c: f64) -> f64 {
        let (a, b) = (self.a, self.b);
        self.a = b;
        self.b = c;
        let (fa, fb, fc) = (a.abs(), b.abs(), c.abs());
        let mut p = fc;
        // local max of |u| at b with all three on the same side of zero: parabolic vertex
        if fb >= fa && fb >= fc && a * b > 0.0 && b * c > 0.0 {
            let den = fa - 2.0 * fb + fc;
            if den < 0.0 {
                p = p.max(fb - (fa - fc) * (fa - fc) / (8.0 * den));
            }
        }
        p
    }
}

/// Per-channel state of one true-peak lookahead limiter.
struct LimChannel {
    /// gain-path delay (true-peak detector alignment + lookahead)
    pre: Delay,
    tp_hist: History<TP_PHASE_TAPS>,
    tp_pick: PeakPick,
}

/// Stereo-linked true-peak lookahead limiter (stage 1, and stage 4 after the restore).
struct TpLimiter {
    l: LimChannel,
    r: LimChannel,
    /// base samples since either input exceeded the detector's no-peak bound
    tp_cool: usize,
    min: SlidingMin,
    avg: BoxAvg,
    /// released gain (pre box filter)
    rel_state: f64,
    n: u64,
}

/// One block's limiter settings.
struct LimCfg {
    ceiling: f64,
    tp_bound: f64,
    hold: usize,
    rel: f64,
    pre_d: usize,
}

impl TpLimiter {
    fn new(max_total: usize, max_look: usize) -> Self {
        Self {
            l: LimChannel {
                pre: Delay::new(max_total + 1),
                tp_hist: History::new(),
                tp_pick: PeakPick::default(),
            },
            r: LimChannel {
                pre: Delay::new(max_total + 1),
                tp_hist: History::new(),
                tp_pick: PeakPick::default(),
            },
            tp_cool: usize::MAX / 2,
            min: SlidingMin::new(max_look + 2 * HOLD_GUARD + 2),
            avg: BoxAvg::new(max_look + 2),
            rel_state: 1.0,
            n: 0,
        }
    }

    /// One stereo sample: the inputs `pre_d` samples ago times the lookahead gain.
    #[inline]
    fn step(
        &mut self,
        xl: f64,
        xr: f64,
        c: &LimCfg,
        tp_up: &[[f64; TP_PHASE_TAPS]; OS],
    ) -> (f64, f64) {
        self.n += 1;
        self.l.tp_hist.push(xl);
        self.r.tp_hist.push(xr);
        self.tp_cool = if m::max(xl.abs(), xr.abs()) > c.tp_bound {
            0
        } else {
            self.tp_cool.saturating_add(1)
        };
        let mut peak = 0.0f64;
        if self.tp_cool < TP_PHASE_TAPS {
            for ph in tp_up {
                let pl = self.l.tp_pick.push(self.l.tp_hist.dot(ph));
                let pr = self.r.tp_pick.push(self.r.tp_hist.dot(ph));
                peak = m::max(peak, m::max(pl, pr));
            }
        } else {
            // every sample in the detector's span is under ceiling / Σ|h|: no interpolated
            // value can reach the ceiling (exact), so skip the FIR
            self.l.tp_pick = PeakPick::default();
            self.r.tp_pick = PeakPick::default();
        }
        let target = if peak > c.ceiling {
            c.ceiling / peak
        } else {
            1.0
        };
        let held = self.min.push(self.n, target, c.hold);
        // release toward 1, never above what the window demands
        let mut r = self.rel_state + (1.0 - self.rel_state) * c.rel;
        if r > 1.0 - 1e-12 {
            r = 1.0;
        }
        self.rel_state = if held < r { held } else { r };
        let g = self.avg.push(self.rel_state);
        (
            self.l.pre.tick(xl, c.pre_d) * g,
            self.r.pre.tick(xr, c.pre_d) * g,
        )
    }
}

/// Per-channel state.
struct Channel {
    /// stage 2: the soft clip at the ceiling
    clip: Clipper,
    /// stage 4 with lookahead off: the hard ceiling clip after the detail restore
    ceil: Clipper,
    /// dry delayed by the whole latency
    dry: Delay,
    /// preserve high-pass state
    lp: f64,
}

/// One 4× oversampled ADAA clipper (delta method: exact passthrough below the ceiling).
struct Clipper {
    os_hist: History<OS_PHASE_TAPS>,
    /// previous interpolated sample (ADAA)
    prev_u: f64,
    /// hi-rate clipped-off deltas for the decimator, mirrored (see [`History`]); next write at
    /// `dec_pos`
    dec: Vec<f64>,
    dec_pos: usize,
    /// hi-rate samples since the last non-zero delta (decimator skipped when idle)
    dec_idle: usize,
    /// base samples since the input last exceeded the no-clip bound
    cool: usize,
    /// input delayed by `OS_DELAY` (aligns with the decimated delta)
    post: Delay,
}

impl Channel {
    fn new(max_total: usize) -> Self {
        Self {
            clip: Clipper::new(),
            ceil: Clipper::new(),
            dry: Delay::new(max_total + 1),
            lp: 0.0,
        }
    }
}

impl Clipper {
    fn new() -> Self {
        Self {
            os_hist: History::new(),
            prev_u: 0.0,
            dec: vec![0.0; 2 * DEC_TAPS],
            dec_pos: 0,
            dec_idle: usize::MAX / 2,
            cool: usize::MAX / 2,
            post: Delay::new(OS_DELAY + 1),
        }
    }

    /// `x` through the clipper: the input `OS_DELAY` samples ago minus its clipped-off delta.
    #[inline]
    fn run(
        &mut self,
        x: f64,
        up: &[[f64; OS_PHASE_TAPS]; OS],
        down: &[f64],
        ceiling: f64,
        soft: f64,
        bound: f64,
    ) -> f64 {
        let d = self.clip_delta(x, up, down, ceiling, soft, bound);
        self.post.tick(x, OS_DELAY) - d
    }

    /// Push one base sample through the 4× clipper; return the decimated clipped-off delta,
    /// aligned with the input `OS_DELAY` samples ago.
    #[inline]
    fn clip_delta(
        &mut self,
        x: f64,
        up: &[[f64; OS_PHASE_TAPS]; OS],
        down: &[f64],
        ceiling: f64,
        soft: f64,
        bound: f64,
    ) -> f64 {
        self.os_hist.push(x);
        self.cool = if x.abs() > bound {
            0
        } else {
            self.cool.saturating_add(1)
        };
        // While the whole history is under `bound` (= ceiling / max Σ|h|), no interpolated
        // sample can reach the ceiling: the delta is exactly 0 and the FIR is skipped.
        let hot = self.cool < OS_PHASE_TAPS;
        for ph in up {
            let d = if hot {
                let u = self.os_hist.dot(ph);
                let p = self.prev_u;
                self.prev_u = u;
                if u.abs() <= ceiling && p.abs() <= ceiling {
                    0.0 // linear region: ADAA output is exactly the midpoint
                } else {
                    // clipped-off delta vs the half-sample-late midpoint, anti-aliased (ADAA)
                    0.5 * (p + u) - soft_clip_adaa(p, u, ceiling, soft)
                }
            } else {
                // under the bound no sample is near the ceiling; the next hot segment starts
                // in the linear region, so a stale `prev_u` can't produce a delta
                self.prev_u = 0.0;
                0.0
            };
            self.dec[self.dec_pos] = d;
            self.dec[self.dec_pos + DEC_TAPS] = d;
            self.dec_pos = if self.dec_pos + 1 == DEC_TAPS {
                0
            } else {
                self.dec_pos + 1
            };
            self.dec_idle = if d != 0.0 {
                0
            } else {
                self.dec_idle.saturating_add(1)
            };
        }
        if self.dec_idle >= DEC_TAPS + OS {
            return 0.0;
        }
        // decimate at phase 0 of this base sample (newest hi index − (OS − 1)): 72 (up) +
        // 0.5 (ADAA) + 71.5 (down) = 144 hi = OS_DELAY base samples exactly
        // window ending at that hi index starts at ring position `dec_pos − (OS − 1)`; the
        // filter is symmetric, so no reversal is needed
        let start = (self.dec_pos + DEC_TAPS - (OS - 1)) % DEC_TAPS;
        dot(down, &self.dec[start..start + DEC_TAPS])
    }
}

// ───────────────────────────── the device ─────────────────────────────

pub struct Cliplim {
    sr: f64,
    max_look: usize,
    os_up: [[f64; OS_PHASE_TAPS]; OS],
    os_down: Vec<f64>,
    tp_up: [[f64; TP_PHASE_TAPS]; OS],
    /// 1 / (largest Σ|h| over the clipper's phases)
    no_clip_ratio: f64,
    /// 1 / (largest Σ|h| over the true-peak detector's phases)
    no_peak_ratio: f64,
    l: Channel,
    r: Channel,
    /// stage 1: the true-peak lookahead limiter
    lim: TpLimiter,
    /// stage 4: the same limiter after the detail restore
    lim2: TpLimiter,
    hp_coeff: f64,
    /// `config.on`: false forces mix 0 (delayed dry; latency kept).
    pub on: bool,
    /// `config.viz`: accumulate the scrolling peak histories.
    pub viz: bool,
    viz_in: [f32; VIZ_BINS],
    viz_out: [f32; VIZ_BINS],
    viz_acc_in: f64,
    viz_acc_out: f64,
    viz_count: u32,
    viz_seq: u32,
}

/// ln cosh(z), overflow-safe.
#[inline]
fn ln_cosh(z: f64) -> f64 {
    let a = z.abs();
    a + m::log(1.0 + m::exp(-2.0 * a)) - core::f64::consts::LN_2
}

/// Antiderivative of [`soft_clip`] (even, `F(0) = 0`), in closed form: `x²/2` below the
/// threshold, then `t²/2 + t(a − t) + s(1 − t)(d/k)·ln cosh(k(a − t)/d)`.
#[inline]
fn soft_clip_antideriv(x: f64, thresh: f64, soft: f64) -> f64 {
    let a = x.abs();
    if a <= thresh {
        return 0.5 * x * x;
    }
    let base = 0.5 * thresh * thresh + thresh * (a - thresh);
    if soft < 0.001 {
        return base;
    }
    let d = m::max(1e-6, 1.0 - thresh);
    let k = 1.0 + soft * 3.0;
    base + soft * (1.0 - thresh) * (d / k) * ln_cosh(k * (a - thresh) / d)
}

/// First-order antiderivative anti-aliasing of [`soft_clip`] between consecutive samples `p` →
/// `c`: the clip curve's mean over the segment. Output sits half a sample late.
#[inline]
fn soft_clip_adaa(p: f64, c: f64, thresh: f64, soft: f64) -> f64 {
    let dx = c - p;
    if dx.abs() < 1e-9 {
        return soft_clip(0.5 * (p + c), thresh, soft);
    }
    (soft_clip_antideriv(c, thresh, soft) - soft_clip_antideriv(p, thresh, soft)) / dx
}

/// Soft clip at `thresh`: identity below it, then a tanh knee blended by `soft`.
#[inline]
fn soft_clip(x: f64, thresh: f64, soft: f64) -> f64 {
    let a = x.abs();
    if a <= thresh {
        return x;
    }
    let sign = if x < 0.0 { -1.0 } else { 1.0 };
    if soft < 0.001 {
        return sign * thresh;
    }
    let over = (a - thresh) / m::max(1e-6, 1.0 - thresh);
    let soft_ceil = thresh + (1.0 - thresh) * m::tanh(over * (1.0 + soft * 3.0));
    sign * (thresh * (1.0 - soft) + soft_ceil * soft)
}

impl Cliplim {
    /// All memory is allocated here; `process` never allocates.
    pub fn new(sample_rate: f64) -> Self {
        let max_look = m::ceil((sample_rate * MAX_LOOK_MS) / 1000.0) as usize;
        let max_total = 2 * (TP_DELAY + HOLD_GUARD + max_look) + 2 * OS_DELAY + 1;
        let os_h = design_lowpass(OS_TAPS, 0.5, 8.0);
        let tp_h = design_lowpass(TP_TAPS, 0.5, 8.0);
        let os_up = polyphase::<OS_PHASE_TAPS>(&os_h);
        let tp_up = polyphase::<TP_PHASE_TAPS>(&tp_h);
        let l1 = os_up
            .iter()
            .map(|ph| ph.iter().map(|c| c.abs()).sum::<f64>())
            .fold(0.0, m::max);
        Self {
            sr: sample_rate,
            max_look,
            os_up,
            os_down: design_lowpass(DEC_TAPS, 0.5, 8.0),
            no_peak_ratio: 1.0
                / tp_up
                    .iter()
                    .map(|ph| ph.iter().map(|c| c.abs()).sum::<f64>())
                    .fold(0.0, m::max),
            tp_up,
            no_clip_ratio: 1.0 / l1,
            l: Channel::new(max_total),
            r: Channel::new(max_total),
            lim: TpLimiter::new(max_total, max_look),
            lim2: TpLimiter::new(max_total, max_look),
            hp_coeff: 1.0 - m::exp((-2.0 * core::f64::consts::PI * 2800.0) / sample_rate),
            on: true,
            viz: true,
            viz_in: [0.0; VIZ_BINS],
            viz_out: [0.0; VIZ_BINS],
            viz_acc_in: 0.0,
            viz_acc_out: 0.0,
            viz_count: 0,
            viz_seq: 0,
        }
    }

    fn look_samples(&self, look_ms: f64) -> usize {
        let l = m::js_round((self.sr * look_ms) / 1000.0);
        m::max(0.0, m::min(self.max_look as f64, l)) as usize
    }

    /// Total latency in samples for a lookahead in ms (what the host must compensate).
    pub fn latency_samples(&self, lookahead_ms: f32) -> usize {
        let look = self.look_samples(lookahead_ms as f64);
        // stage 1 limiter + soft clip + stage 4 (the limiter again, or the hard clip when
        // there's no lookahead)
        OS_DELAY
            + if look > 0 {
                2 * (TP_DELAY + HOLD_GUARD + look)
            } else {
                OS_DELAY
            }
    }

    /// One block. `in_r` may alias `in_l`; `out_r == None` is a mono output.
    pub fn process(
        &mut self,
        in_l: &[f32],
        in_r: &[f32],
        out_l: &mut [f32],
        mut out_r: Option<&mut [f32]>,
        p: &Params,
    ) {
        let ceiling = m::pow(10.0, m::max(-48.0, m::min(0.0, p.ceiling as f64)) / 20.0);
        let soft = p.soft as f64;
        let preserve = p.preserve as f64;
        let look = self.look_samples(p.lookahead as f64);
        let limiting = look > 0;
        let window = look + 1;
        // min-hold spans the ramp window plus the guard on both sides of the peak
        let hold = window + 2 * HOLD_GUARD;
        let rel = 1.0 - m::exp(-1.0 / m::max(1.0, (p.release as f64 / 1000.0) * self.sr));
        let mix = if self.on { p.mix as f64 } else { 0.0 };
        let pre_d = if limiting {
            TP_DELAY + HOLD_GUARD + look
        } else {
            0
        };
        // stage 4 delay: the limiter again, or the hard clip without lookahead
        let s4 = if limiting { pre_d } else { OS_DELAY };
        let total = pre_d + OS_DELAY + s4;
        let stereo = out_r.is_some();
        self.lim.avg.set_window(window);
        self.lim2.avg.set_window(window);
        let bound = ceiling * self.no_clip_ratio;
        let tp_bound = ceiling * self.no_peak_ratio;
        let cfg = LimCfg {
            ceiling,
            tp_bound,
            hold,
            rel,
            pre_d,
        };

        for i in 0..in_l.len() {
            let xl = js_or_zero(in_l[i]) as f64;
            let xr = js_or_zero(in_r[i]) as f64;

            // 1 · true-peak lookahead gain (stereo-linked)
            let (gl, gr) = if limiting {
                self.lim.step(xl, xr, &cfg, &self.tp_up)
            } else {
                (xl, xr)
            };

            // 2 · 4× oversampled soft clip, delta method (exact passthrough below the ceiling)
            let yl = self
                .l
                .clip
                .run(gl, &self.os_up, &self.os_down, ceiling, soft, bound);
            let yr = if stereo {
                self.r
                    .clip
                    .run(gr, &self.os_up, &self.os_down, ceiling, soft, bound)
            } else {
                0.0
            };

            // 3 · preserve: HP of (input − processed), aligned past stages 1–2
            let rl = self.restore(true, xl, yl, preserve, pre_d + OS_DELAY);
            let rr = if stereo {
                self.restore(false, xr, yr, preserve, pre_d + OS_DELAY)
            } else {
                0.0
            };

            // 4 · the ceiling holds after the restore
            let (wl, wr) = if limiting {
                self.lim2.step(rl, rr, &cfg, &self.tp_up)
            } else {
                let (up, down) = (&self.os_up, &self.os_down);
                let wl = self.l.ceil.run(rl, up, down, ceiling, 0.0, bound);
                let wr = if stereo {
                    self.r.ceil.run(rr, up, down, ceiling, 0.0, bound)
                } else {
                    0.0
                };
                (wl, wr)
            };

            // 5 · dry / wet at the full latency
            let ol = Self::mix_out(self.l.dry.at(total), wl, mix);
            out_l[i] = ol;
            let mut or = 0.0f32;
            if let Some(o) = out_r.as_deref_mut() {
                or = Self::mix_out(self.r.dry.at(total), wr, mix);
                o[i] = or;
            }

            if self.viz {
                self.viz_acc_in = m::max(self.viz_acc_in, m::max(xl.abs(), xr.abs()));
                let out_r_abs = if stereo { (or as f64).abs() } else { 0.0 };
                self.viz_acc_out = m::max(self.viz_acc_out, m::max((ol as f64).abs(), out_r_abs));
                self.viz_count += 1;
                if self.viz_count >= VIZ_STEP {
                    self.viz_in.copy_within(1.., 0);
                    self.viz_out.copy_within(1.., 0);
                    self.viz_in[VIZ_BINS - 1] = m::min(1.0, self.viz_acc_in) as f32;
                    self.viz_out[VIZ_BINS - 1] = m::min(1.0, self.viz_acc_out) as f32;
                    self.viz_acc_in = 0.0;
                    self.viz_acc_out = 0.0;
                    self.viz_count = 0;
                    self.viz_seq = self.viz_seq.wrapping_add(1);
                }
            }
        }
    }

    /// Stage 3 for one channel: writes the dry history (read back by [`Self::mix_out`]) and
    /// returns `processed` + `preserve` × the high-passed part of what stages 1–2 removed.
    #[inline]
    fn restore(&mut self, left: bool, x: f64, processed: f64, preserve: f64, d: usize) -> f64 {
        let hp_coeff = self.hp_coeff;
        let ch = if left { &mut self.l } else { &mut self.r };
        let dry_p = ch.dry.tick(x, d);
        let removed = dry_p - processed; // what limiting + clipping took away
        ch.lp = flush_denormal(ch.lp + hp_coeff * (removed - ch.lp));
        processed + (removed - ch.lp) * preserve
    }

    #[inline]
    fn mix_out(dry: f64, wet: f64, mix: f64) -> f32 {
        let y = if mix < 0.0001 {
            dry
        } else if mix >= 1.0 {
            wet
        } else {
            dry * (1.0 - mix) + wet * mix
        };
        y as f32
    }

    /// Scrolling input / output peak histories (0..1), oldest first.
    pub fn viz_in(&self) -> &[f32; VIZ_BINS] {
        &self.viz_in
    }
    pub fn viz_out(&self) -> &[f32; VIZ_BINS] {
        &self.viz_out
    }
    /// Increments every time the histories scroll; the shim posts when it changed.
    pub fn viz_seq(&self) -> u32 {
        self.viz_seq
    }

    /// Preserve high-pass states, for the denormal tests.
    #[doc(hidden)]
    pub fn hp_states(&self) -> (f64, f64) {
        (self.l.lp, self.r.lp)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sliding_min_matches_brute_force_with_changing_windows() {
        let mut sm = SlidingMin::new(64);
        let mut seq = alloc::vec::Vec::new();
        let mut s = 7u32;
        for n in 1..=5000u64 {
            s = s.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            let v = (s >> 8) as f64 / (1u64 << 24) as f64;
            seq.push(v);
            let w = 1 + ((n / 300) % 40) as usize; // window changes over time
            let got = sm.push(n, v, w);
            let lo = seq.len().saturating_sub(w);
            let want = seq[lo..].iter().cloned().fold(f64::INFINITY, f64::min);
            assert_eq!(got, want, "n={n} w={w}");
        }
    }

    #[test]
    fn filters_have_unit_dc_and_integer_delays() {
        let h = design_lowpass(OS_TAPS, 0.5, 8.0);
        assert!((h.iter().sum::<f64>() - 1.0).abs() < 1e-14);
        assert_eq!((OS_TAPS - 1) % (2 * OS), 0);
        assert_eq!((TP_TAPS - 1) % (2 * OS), 0);
        let ph = polyphase::<OS_PHASE_TAPS>(&h);
        for p in &ph {
            // each interpolation phase passes DC at unity
            assert!(
                (p.iter().sum::<f64>() - 1.0).abs() < 1e-3,
                "{}",
                p.iter().sum::<f64>()
            );
        }
    }
}
