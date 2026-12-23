//! FIR design and the dot product the oversamplers share (cliplim's clipper and true-peak
//! detector, `ain-export`'s true-peak meter). Allocation-free: design writes into a slice.

use crate::m;

/// Modified Bessel function I0 (series), for the Kaiser window.
pub fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0;
    let mut term = 1.0;
    let q = x * x / 4.0;
    for k in 1..64 {
        term *= q / (k * k) as f64;
        sum += term;
        if term < sum * 1e-17 {
            break;
        }
    }
    sum
}

/// Kaiser-windowed-sinc lowpass at the hi rate (`os` × the base rate) into `h`, cutoff
/// `fc_base` (fraction of the *base* sample rate), normalized to unit DC gain.
pub fn design_lowpass_into(h: &mut [f64], fc_base: f64, beta: f64, os: usize) {
    let taps = h.len();
    let mid = (taps - 1) as f64 / 2.0;
    let fc = fc_base / os as f64; // cycles per hi-rate sample
    for (i, v) in h.iter_mut().enumerate() {
        let t = i as f64 - mid;
        let sinc = if t == 0.0 {
            2.0 * fc
        } else {
            m::sin(2.0 * core::f64::consts::PI * fc * t) / (core::f64::consts::PI * t)
        };
        let r = t / mid;
        *v = sinc * bessel_i0(beta * m::sqrt(m::max(0.0, 1.0 - r * r))) / bessel_i0(beta);
    }
    let s: f64 = h.iter().sum();
    for v in h.iter_mut() {
        *v /= s;
    }
}

/// Dot product with four independent accumulators (lets the compiler use SIMD and overlap
/// the adds; summation order is fixed, so results are deterministic).
#[inline]
pub fn dot(a: &[f64], b: &[f64]) -> f64 {
    let n = a.len().min(b.len());
    let (a, b) = (&a[..n], &b[..n]);
    let mut acc = [0.0f64; 4];
    let chunks = n / 4;
    for c in 0..chunks {
        let k = c * 4;
        acc[0] += a[k] * b[k];
        acc[1] += a[k + 1] * b[k + 1];
        acc[2] += a[k + 2] * b[k + 2];
        acc[3] += a[k + 3] * b[k + 3];
    }
    let mut tail = 0.0;
    for k in chunks * 4..n {
        tail += a[k] * b[k];
    }
    (acc[0] + acc[1]) + (acc[2] + acc[3]) + tail
}
