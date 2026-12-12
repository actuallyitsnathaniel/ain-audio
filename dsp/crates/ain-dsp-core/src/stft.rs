//! Window helpers shared by the spectral devices. The FFT itself is `ain-spectral` (an `f64`
//! real-input FFT, ADR-0003); these stay `no_std` and allocation-free (callers own buffers).

use crate::m;

/// Periodic Hann window, `w[i] = 0.5·(1 − cos(2πi/n))`, in `f64`.
pub fn make_hann(w: &mut [f64]) {
    let n = w.len() as f64;
    for (i, x) in w.iter_mut().enumerate() {
        *x = 0.5 * (1.0 - m::cos((2.0 * core::f64::consts::PI * i as f64) / n));
    }
}

/// Σw² of a window.
pub fn sum_sq(w: &[f64]) -> f64 {
    w.iter().map(|x| x * x).sum()
}

/// Overlap-add gain for the same window on analysis and synthesis: the `w²` frames overlap to
/// `Σw²/hop`, so this restores unity (SPECTRAL.md §2, audit A7/A8).
pub fn ola_gain(w: &[f64], hop: usize) -> f64 {
    hop as f64 / sum_sq(w)
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use std::vec;

    #[test]
    fn hann_is_cola_at_4x_overlap() {
        let (n, hop) = (2048, 512);
        let mut w = vec![0.0f64; n];
        make_hann(&mut w);
        assert_eq!(w[0], 0.0);
        assert!((w[n / 2] - 1.0).abs() < 1e-15);
        // periodic Hann² at 75% overlap sums to exactly 1.5 at every sample → gain 2/3
        assert!((ola_gain(&w, hop) - 2.0 / 3.0).abs() < 1e-14);
        for i in 0..hop {
            let s: f64 = (0..n / hop).map(|k| w[i + k * hop] * w[i + k * hop]).sum();
            assert!((s - 1.5).abs() < 1e-13, "overlap sum at {i}: {s}");
        }
    }
}
