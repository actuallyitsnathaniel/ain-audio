//! Shared STFT building blocks for the spectral devices (refactor plan 2.1).
//!
//! These replicate the JS helpers that `speccomp-processor.js` and `impartialer-processor.js`
//! both carry (`makeHann`, `fft`) **operation for operation**, so the ports null-test against
//! them: buffers are `f32` (the JS `Float32Array`s, rounded at every store, including between
//! FFT stages), arithmetic is `f64` (JS numbers), twiddles come from the same cos/sin
//! recurrence. That makes this a *reference-compatible* FFT, not a fast one; a faster FFT can
//! replace it later behind an agreed null-test tolerance (plan §4).
//!
//! Allocation-free: callers own every buffer.

use crate::m;

/// Periodic Hann window, `w[i] = 0.5·(1 − cos(2πi/n))` (JS `makeHann`).
pub fn make_hann(w: &mut [f32]) {
    let n = w.len() as f64;
    for (i, x) in w.iter_mut().enumerate() {
        *x = (0.5 * (1.0 - m::cos((2.0 * core::f64::consts::PI * i as f64) / n))) as f32;
    }
}

/// Σw² of a window, in `f64` (JS accumulates in a number).
pub fn sum_sq(w: &[f32]) -> f64 {
    let mut s = 0.0f64;
    for &x in w {
        s += x as f64 * x as f64;
    }
    s
}

/// Overlap-add gain for the same window on analysis and synthesis: the `w²` frames overlap to
/// `Σw²/hop`, so this restores unity (SPECTRAL.md §2, audit A7/A8).
pub fn ola_gain(w: &[f32], hop: usize) -> f64 {
    hop as f64 / sum_sq(w)
}

/// In-place iterative radix-2 complex FFT on `f32` storage (JS `fft(re, im, inverse)`).
/// `re.len()` must be a power of two equal to `im.len()`. The inverse scales by `1/n`.
pub fn fft(re: &mut [f32], im: &mut [f32], inverse: bool) {
    let n = re.len();
    debug_assert!(n.is_power_of_two() && im.len() == n);
    // bit-reversal permutation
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
    let mut len = 2usize;
    while len <= n {
        let ang = ((if inverse { 2.0 } else { -2.0 }) * core::f64::consts::PI) / len as f64;
        let wlen_re = m::cos(ang);
        let wlen_im = m::sin(ang);
        let half = len / 2;
        let mut i = 0usize;
        while i < n {
            let mut w_re = 1.0f64;
            let mut w_im = 0.0f64;
            for jj in 0..half {
                let a = i + jj;
                let b = a + half;
                let u_re = re[a] as f64;
                let u_im = im[a] as f64;
                let v_re = re[b] as f64 * w_re - im[b] as f64 * w_im;
                let v_im = re[b] as f64 * w_im + im[b] as f64 * w_re;
                re[a] = (u_re + v_re) as f32;
                im[a] = (u_im + v_im) as f32;
                re[b] = (u_re - v_re) as f32;
                im[b] = (u_im - v_im) as f32;
                let n_re = w_re * wlen_re - w_im * wlen_im;
                w_im = w_re * wlen_im + w_im * wlen_re;
                w_re = n_re;
            }
            i += len;
        }
        len <<= 1;
    }
    if inverse {
        let inv = 1.0 / n as f64;
        for k in 0..n {
            re[k] = (re[k] as f64 * inv) as f32;
            im[k] = (im[k] as f64 * inv) as f32;
        }
    }
}

/// Precompute the twiddles [`fft`] generates by recurrence, **bit-for-bit**: for each stage
/// `len = 2, 4, …, n` the sequence `w_j` (j < len/2) restarts at 1 for every block, so it can
/// be stored once. Layout: stage `len` at offset `len/2 − 1`; `n − 1` entries used (slices
/// must be ≥ `n − 1` long). Forward twiddles; the inverse ones are their exact conjugates
/// (the angle is negated exactly, `sin` is odd, IEEE negation is exact).
pub fn fft_twiddles(n: usize, tw_re: &mut [f64], tw_im: &mut [f64]) {
    debug_assert!(n.is_power_of_two() && tw_re.len() >= n - 1 && tw_im.len() >= n - 1);
    let mut len = 2usize;
    while len <= n {
        let ang = (-2.0 * core::f64::consts::PI) / len as f64;
        let (c, s) = (m::cos(ang), m::sin(ang));
        let half = len / 2;
        let (mut w_re, mut w_im) = (1.0f64, 0.0f64);
        for j in 0..half {
            tw_re[half - 1 + j] = w_re;
            tw_im[half - 1 + j] = w_im;
            let n_re = w_re * c - w_im * s;
            w_im = w_re * s + w_im * c;
            w_re = n_re;
        }
        len <<= 1;
    }
}

/// [`fft`] with precomputed twiddles from [`fft_twiddles`]. Identical output, bit for bit
/// (`fft_tw_is_bit_identical`); skips the per-butterfly twiddle recurrence.
pub fn fft_tw(re: &mut [f32], im: &mut [f32], inverse: bool, tw_re: &[f64], tw_im: &[f64]) {
    let n = re.len();
    debug_assert!(n.is_power_of_two() && im.len() == n && tw_re.len() >= n - 1);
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
    let sign = if inverse { -1.0 } else { 1.0 };
    let mut len = 2usize;
    while len <= n {
        let half = len / 2;
        let tr = &tw_re[half - 1..half - 1 + half];
        let ti = &tw_im[half - 1..half - 1 + half];
        let mut i = 0usize;
        while i < n {
            for jj in 0..half {
                let (w_re, w_im) = (tr[jj], sign * ti[jj]);
                let a = i + jj;
                let b = a + half;
                let u_re = re[a] as f64;
                let u_im = im[a] as f64;
                let v_re = re[b] as f64 * w_re - im[b] as f64 * w_im;
                let v_im = re[b] as f64 * w_im + im[b] as f64 * w_re;
                re[a] = (u_re + v_re) as f32;
                im[a] = (u_im + v_im) as f32;
                re[b] = (u_re - v_re) as f32;
                im[b] = (u_im - v_im) as f32;
            }
            i += len;
        }
        len <<= 1;
    }
    if inverse {
        let inv = 1.0 / n as f64;
        for k in 0..n {
            re[k] = (re[k] as f64 * inv) as f32;
            im[k] = (im[k] as f64 * inv) as f32;
        }
    }
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use std::vec;
    use std::vec::Vec;

    fn signal(n: usize) -> Vec<f32> {
        (0..n)
            .map(|i| {
                let t = i as f64;
                (0.6 * m::sin(0.31 * t) + 0.25 * m::sin(2.7 * t + 0.4) + 0.1 * m::cos(1.1 * t))
                    as f32
            })
            .collect()
    }

    /// Reference: naive O(n²) DFT in f64, direct twiddles.
    fn dft(x: &[f32]) -> (Vec<f64>, Vec<f64>) {
        let n = x.len();
        let (mut re, mut im) = (vec![0.0; n], vec![0.0; n]);
        for k in 0..n {
            for (t, &v) in x.iter().enumerate() {
                let a = -2.0 * core::f64::consts::PI * ((k * t) % n) as f64 / n as f64;
                re[k] += v as f64 * m::cos(a);
                im[k] += v as f64 * m::sin(a);
            }
        }
        (re, im)
    }

    #[test]
    fn forward_matches_reference_dft() {
        for n in [8usize, 64, 512, 2048] {
            let x = signal(n);
            let (rr, ri) = dft(&x);
            let (mut re, mut im) = (x.clone(), vec![0.0f32; n]);
            fft(&mut re, &mut im, false);
            let scale: f64 = rr
                .iter()
                .zip(&ri)
                .map(|(a, b)| a.hypot(*b))
                .fold(0.0, f64::max);
            let err = (0..n)
                .map(|k| (re[k] as f64 - rr[k]).hypot(im[k] as f64 - ri[k]))
                .fold(0.0, f64::max);
            // f32 storage between stages: relative error ~ log2(n)·2⁻²⁴
            assert!(err / scale < 1e-5, "n={n}: rel err {}", err / scale);
        }
    }

    #[test]
    fn inverse_roundtrips() {
        let n = 4096;
        let x = signal(n);
        let (mut re, mut im) = (x.clone(), vec![0.0f32; n]);
        fft(&mut re, &mut im, false);
        fft(&mut re, &mut im, true);
        let err = x
            .iter()
            .zip(&re)
            .map(|(a, b)| (a - b).abs())
            .fold(0.0f32, f32::max);
        assert!(err < 1e-5, "roundtrip err {err}");
        assert!(im.iter().all(|v| v.abs() < 1e-5));
    }

    #[test]
    fn fft_tw_is_bit_identical() {
        for n in [2usize, 16, 2048, 4096] {
            let (mut tr, mut ti) = (vec![0.0f64; n], vec![0.0f64; n]);
            fft_twiddles(n, &mut tr, &mut ti);
            for inverse in [false, true] {
                let x = signal(n);
                let (mut a_re, mut a_im) =
                    (x.clone(), x.iter().map(|v| v * 0.5).collect::<Vec<_>>());
                let (mut b_re, mut b_im) = (a_re.clone(), a_im.clone());
                fft(&mut a_re, &mut a_im, inverse);
                fft_tw(&mut b_re, &mut b_im, inverse, &tr, &ti);
                assert!(
                    a_re.iter()
                        .zip(&b_re)
                        .chain(a_im.iter().zip(&b_im))
                        .all(|(p, q)| p.to_bits() == q.to_bits()),
                    "n={n} inverse={inverse}: not bit-identical"
                );
            }
        }
    }

    #[test]
    fn hann_and_ola_gain() {
        let mut w = vec![0.0f32; 2048];
        make_hann(&mut w);
        assert_eq!(w[0], 0.0);
        assert!((w[1024] - 1.0).abs() < 1e-7);
        // Hann² at 4× overlap sums to 1.5 → gain 2/3
        assert!((ola_gain(&w, 512) - 2.0 / 3.0).abs() < 1e-6);
    }
}
