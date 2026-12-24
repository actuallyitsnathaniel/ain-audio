//! Shared, allocation-free DSP building blocks for the ain devices.
//!
//! `no_std`: everything here runs inside an AudioWorklet's WASM instance, where
//! there is no OS and the per-block path must never allocate (see
//! `.cursor/rules/audio-thread.mdc`).
//!
//! Math goes through [`m`] (pure-Rust `libm`) on every target, so native tests and the
//! wasm build execute the same `exp`/`tanh`/`pow` code paths.
#![no_std]

/// Math functions used by device ports. Thin re-exports so device code reads like
/// the JS it was ported from (`m::exp` ↔ `Math.exp`).
pub mod m {
    pub use libm::{ceil, cos, exp, floor, log, log10, pow, round, sin, sqrt, tan, tanh};

    /// `Math.round` for finite inputs: rounds half up (towards +∞), unlike
    /// `f64::round` which rounds half away from zero. Matters for exact ports.
    #[inline]
    pub fn js_round(x: f64) -> f64 {
        let f = floor(x);
        if x - f >= 0.5 { f + 1.0 } else { f }
    }

    /// V8's `Math.hypot(a, b)` (builtins/math.tq): scale by the larger magnitude, Kahan-sum the
    /// squares, `sqrt(sum)·max`. Not the same rounding as `libm::hypot`; exact ports need this.
    pub fn js_hypot(a: f64, b: f64) -> f64 {
        let (x, y) = (a.abs(), b.abs());
        if x.is_infinite() || y.is_infinite() {
            return f64::INFINITY;
        }
        if x.is_nan() || y.is_nan() {
            return f64::NAN;
        }
        let max = if x > y { x } else { y };
        if max == 0.0 {
            return 0.0;
        }
        let (mut sum, mut comp) = (0.0f64, 0.0f64);
        for v in [x, y] {
            let n = v / max;
            let summand = n * n - comp;
            let prelim = sum + summand;
            comp = (prelim - sum) - summand;
            sum = prelim;
        }
        sqrt(sum) * max
    }

    /// `Math.max(a, b)` for non-NaN `a`. (A NaN `b` is returned, like JS; a NaN `a` is not.)
    #[inline]
    pub fn max(a: f64, b: f64) -> f64 {
        if a > b { a } else { b }
    }

    /// `Math.min(a, b)` for non-NaN `a`. (A NaN `b` is returned, like JS; a NaN `a` is not.)
    #[inline]
    pub fn min(a: f64, b: f64) -> f64 {
        if a < b { a } else { b }
    }
}

pub mod fir;
pub mod stft;

/// Values smaller than this in a recursive path are flushed to zero.
///
/// WASM has no FTZ/DAZ mode, so a decaying filter state eventually goes subnormal and
/// every operation on it gets 10–100× slower (a CPU spike when the input goes silent).
/// 1e-30 is ~−600 dBFS: far below anything audible or measurable in an f32 output.
pub const DENORMAL_FLOOR: f64 = 1e-30;

/// Flush a recursive-path state value to exactly zero once it's inaudibly small.
/// Call it on every IIR / envelope / feedback state after updating it.
#[inline]
pub fn flush_denormal(x: f64) -> f64 {
    if x > -DENORMAL_FLOOR && x < DENORMAL_FLOOR {
        0.0
    } else {
        x
    }
}

/// JS `x || d` on a number: NaN and ±0 are falsy and give `d`.
#[inline]
pub fn js_or(x: f64, d: f64) -> f64 {
    if x.is_nan() || x == 0.0 { d } else { x }
}

/// JS `x || 0` on an audio sample: NaN and ±0 become +0, everything else passes.
/// Worklet processors use it to sanitize input; ports keep it for identical output.
#[inline]
pub fn js_or_zero(x: f32) -> f32 {
    if x.is_nan() || x == 0.0 { 0.0 } else { x }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn js_round_matches_math_round() {
        // Math.round: half rounds up, including for negatives
        assert_eq!(m::js_round(2.5), 3.0);
        assert_eq!(m::js_round(2.4999), 2.0);
        assert_eq!(m::js_round(-2.5), -2.0);
        assert_eq!(m::js_round(-2.6), -3.0);
        assert_eq!(m::js_round(0.0), 0.0);
    }

    /// `AIN_V8_MATH=/path` (from a node dump: a b hypot x exp y log m pow cos sin per line)
    /// checks the replicas bit-for-bit against V8. Skipped without the file.
    #[test]
    fn math_matches_v8_dump() {
        extern crate std;
        let Some(path) = std::env::var_os("AIN_V8_MATH") else {
            return;
        };
        let txt = std::fs::read_to_string(path).unwrap();
        let mut bad = [0usize; 6];
        for line in txt.lines() {
            let v: std::vec::Vec<f64> = line.split(' ').map(|t| t.parse().unwrap()).collect();
            let checks = [
                (m::js_hypot(v[0], v[1]), v[2]),
                (m::exp(v[3]), v[4]),
                (m::log(v[5]), v[6]),
                (m::pow(2.0, v[7] / 12.0), v[8]),
                (m::cos(v[3]), v[9]),
                (m::sin(v[3]), v[10]),
            ];
            for (i, (got, want)) in checks.iter().enumerate() {
                if got.to_bits() != want.to_bits() {
                    bad[i] += 1;
                }
            }
        }
        std::println!("mismatches hypot/exp/log/pow/cos/sin: {bad:?}");
        assert_eq!(bad, [0; 6]);
    }

    #[test]
    fn flush_denormal_zeroes_tiny_and_keeps_audible() {
        assert_eq!(flush_denormal(1e-31), 0.0);
        assert_eq!(flush_denormal(-1e-31), 0.0);
        assert_eq!(flush_denormal(f64::MIN_POSITIVE / 2.0), 0.0); // subnormal
        assert_eq!(flush_denormal(1e-6), 1e-6);
        assert_eq!(flush_denormal(-0.5), -0.5);
    }

    #[test]
    fn js_or_zero_sanitizes() {
        assert_eq!(js_or_zero(f32::NAN), 0.0);
        assert!(js_or_zero(-0.0).is_sign_positive());
        assert_eq!(js_or_zero(0.25), 0.25);
    }
}
