//! Cliplim: lookahead clip-limiter with Au5-style detail preserve.
//!
//! A line-for-line port of `src/daw/worklets/cliplim-processor.js`. The JS is the
//! reference: the golden null test (`npm run dsp:null`) renders both through the same
//! `OfflineAudioContext` and requires peak |JS − WASM| ≤ −120 dBFS. To make that hold:
//! - state and intermediates are `f64` (JS numbers); the delay lines are `f32`
//!   (JS `Float32Array`); outputs are rounded to `f32` exactly where JS stores them;
//! - expressions keep the JS evaluation order (no reassociation, no FMA);
//! - `Math.round` / `x || 0` semantics come from `ain_dsp_core`.
//!
//! The one deliberate difference: the detail high-pass state is flushed to zero below
//! 1e-30 (WASM has no FTZ; see `ain_dsp_core::flush_denormal`). That moves the output
//! by < 1e-30, i.e. never measurably.
//!
//! Signal flow, per sample:
//! ceiling clip (soft knee) after an optional lookahead gain stage; the transient / HF
//! detail lost to clipping (`delta = delayed − clipped`, high-passed at 2.8 kHz) is
//! mixed back by `preserve`. Constant latency = lookahead samples, kept when bypassed;
//! dry/wet mix against the same delay so blends don't comb.
#![no_std]

extern crate alloc;

use ain_dsp_core::{flush_denormal, js_or_zero, m};
use alloc::vec;
use alloc::vec::Vec;

pub const MAX_LOOK_MS: f64 = 20.0;
/// Length of each scrolling viz history (input / output peak).
pub const VIZ_BINS: usize = 64;
/// Samples per viz history step.
pub const VIZ_STEP: u32 = 32;

/// Parameter block, in the order the worklet shim writes it. Values are `f32`
/// because they arrive from `AudioParam` arrays (`Float32Array`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Params {
    /// dBFS, −24..0
    pub ceiling: f32,
    /// soft-knee amount, 0..1
    pub soft: f32,
    /// detail restore, 0..1
    pub preserve: f32,
    /// ms, 0..20
    pub lookahead: f32,
    /// ms, 5..500
    pub release: f32,
    /// dry/wet, 0..1
    pub mix: f32,
}

impl Params {
    pub const COUNT: usize = 6;

    /// Read from the shim's flat parameter block (`[ceiling, soft, preserve, lookahead, release, mix]`).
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
    /// Matches the processor's `parameterDescriptors` defaults.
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

/// Per-block constants, computed once per `process` call (k-rate params).
struct Block {
    ceiling_lin: f64,
    soft: f64,
    preserve: f64,
    look: usize,
    rel_coeff: f64,
    mix: f64,
}

pub struct Cliplim {
    sr: f64,
    max_look: usize,
    buf_l: Vec<f32>,
    buf_r: Vec<f32>,
    w: usize,
    gr: f64,
    lp_l: f64,
    lp_r: f64,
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
        let max_look = m::ceil((sample_rate * MAX_LOOK_MS) / 1000.0) as usize + 8;
        Self {
            sr: sample_rate,
            max_look,
            buf_l: vec![0.0; max_look],
            buf_r: vec![0.0; max_look],
            w: 0,
            gr: 1.0,
            lp_l: 0.0,
            lp_r: 0.0,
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

    /// Latency in samples for the given lookahead (same formula as `process`).
    pub fn latency_samples(&self, lookahead_ms: f32) -> usize {
        self.look_samples(lookahead_ms as f64)
    }

    fn look_samples(&self, look_ms: f64) -> usize {
        let l = m::js_round((self.sr * look_ms) / 1000.0);
        m::max(0.0, m::min((self.max_look - 1) as f64, l)) as usize
    }

    /// Process one block. `in_r` may alias `in_l` (mono input). `out_r == None` means a
    /// mono output (the JS `outR === outL` case): the right channel isn't computed, but
    /// `in_r` still feeds the stereo-linked peak detector.
    ///
    /// Panics (debug) if slices are shorter than `in_l.len()`.
    pub fn process(
        &mut self,
        in_l: &[f32],
        in_r: &[f32],
        out_l: &mut [f32],
        mut out_r: Option<&mut [f32]>,
        p: &Params,
    ) {
        let n = in_l.len();
        let b = self.block(p);
        let nn = self.max_look;
        let stereo = out_r.is_some();

        for i in 0..n {
            let xl = js_or_zero(in_l[i]);
            let xr = js_or_zero(in_r[i]);
            let w = self.w;
            self.buf_l[w] = xl;
            self.buf_r[w] = xr;
            let r = (w + nn - b.look) % nn;
            let d_l = self.buf_l[r] as f64;
            let d_r = self.buf_r[r] as f64;

            // stereo-linked peak in the lookahead window
            if b.look > 0 {
                let mut peak = 0.0f64;
                for k in 0..=b.look {
                    let idx = (w + nn - k) % nn;
                    let a = m::max(
                        (self.buf_l[idx] as f64).abs(),
                        (self.buf_r[idx] as f64).abs(),
                    );
                    if a > peak {
                        peak = a;
                    }
                }
                let target_gr = if peak > b.ceiling_lin {
                    b.ceiling_lin / peak
                } else {
                    1.0
                };
                if target_gr < self.gr {
                    self.gr = target_gr;
                } else {
                    self.gr += (1.0 - self.gr) * b.rel_coeff;
                }
            } else {
                self.gr = 1.0;
            }

            let (yl, lp_l) = self.apply(d_l, self.lp_l, &b);
            self.lp_l = lp_l;
            let yl = yl as f32;
            out_l[i] = yl;
            let mut yr = 0.0f32;
            if let Some(o) = out_r.as_deref_mut() {
                let (y, lp_r) = self.apply(d_r, self.lp_r, &b);
                self.lp_r = lp_r;
                yr = y as f32;
                o[i] = yr;
            }

            self.w = (w + 1) % nn;

            if self.viz {
                self.viz_acc_in = m::max(
                    m::max(self.viz_acc_in, (xl as f64).abs()),
                    (xr as f64).abs(),
                );
                let out_r_abs = if stereo { (yr as f64).abs() } else { 0.0 };
                self.viz_acc_out = m::max(m::max(self.viz_acc_out, (yl as f64).abs()), out_r_abs);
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

    #[inline]
    fn block(&self, p: &Params) -> Block {
        let ceiling = m::max(-48.0, m::min(0.0, p.ceiling as f64));
        let release_ms = p.release as f64;
        Block {
            ceiling_lin: m::pow(10.0, ceiling / 20.0),
            soft: p.soft as f64,
            preserve: p.preserve as f64,
            look: self.look_samples(p.lookahead as f64),
            rel_coeff: 1.0 - m::exp(-1.0 / m::max(1.0, (release_ms / 1000.0) * self.sr)),
            mix: if self.on { p.mix as f64 } else { 0.0 },
        }
    }

    /// One channel: returns (output, new high-pass state).
    #[inline]
    fn apply(&self, delayed: f64, lp_state: f64, b: &Block) -> (f64, f64) {
        let pre = delayed * self.gr;
        let clipped = soft_clip(pre, b.ceiling_lin, b.soft);
        let delta = delayed - clipped;
        let lp = flush_denormal(lp_state + self.hp_coeff * (delta - lp_state));
        let hp = delta - lp;
        let wet = clipped + hp * b.preserve;
        if b.mix < 0.0001 {
            return (delayed, lp);
        }
        (delayed * (1.0 - b.mix) + wet * b.mix, lp)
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

    /// High-pass states, for the denormal tests.
    #[doc(hidden)]
    pub fn hp_states(&self) -> (f64, f64) {
        (self.lp_l, self.lp_r)
    }
}
