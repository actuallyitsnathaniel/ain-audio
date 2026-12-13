//! `f64` real-input FFT for the spectral devices (ADR-0003).
//!
//! Wraps `realfft` (over `rustfft`, with its WebAssembly SIMD planner on wasm32+simd128):
//! planned once in [`RealFft::new`], run with preallocated scratch, so [`RealFft::forward`] /
//! [`RealFft::inverse`] never allocate (`assert_no_alloc` tests below). A 2048-point
//! forward+inverse costs ~10.6 µs in WASM vs ~102 µs for the JS-exact radix-2 it replaced, with
//! relative error ~1e-15 instead of ~1e-6.
//!
//! Conventions: `forward` is unnormalized (Σ x·e^{−iωn}); `inverse` divides by `n`, so
//! `inverse(forward(x)) == x` to rounding. Spectra hold `n/2 + 1` bins (DC … Nyquist).

pub use realfft::num_complex::Complex64;
use realfft::{ComplexToReal, RealFftPlanner, RealToComplex};
use rustfft::{Fft, FftPlanner};
use std::sync::Arc;

/// Complex inverse FFT (scaled by `1/n`), planned once, preallocated scratch. Used for analytic
/// (one-sided) synthesis frames.
pub struct ComplexIfft {
    n: usize,
    inv: Arc<dyn Fft<f64>>,
    scratch: Vec<Complex64>,
}

impl ComplexIfft {
    /// Plan a size-`n` inverse transform. Allocates.
    pub fn new(n: usize) -> Self {
        let inv = FftPlanner::<f64>::new().plan_fft_inverse(n);
        let scratch = vec![Complex64::default(); inv.get_inplace_scratch_len()];
        Self { n, inv, scratch }
    }

    /// In place: `buf ← (1/n)·Σ_k buf[k]·e^{+i2πkt/n}`. `buf` must be `n` long. Never allocates.
    pub fn inverse(&mut self, buf: &mut [Complex64]) {
        debug_assert!(buf.len() == self.n);
        self.inv.process_with_scratch(buf, &mut self.scratch);
        let k = 1.0 / self.n as f64;
        for v in buf.iter_mut() {
            *v *= k;
        }
    }
}

pub struct RealFft {
    n: usize,
    fwd: Arc<dyn RealToComplex<f64>>,
    inv: Arc<dyn ComplexToReal<f64>>,
    scratch: Vec<Complex64>,
}

impl RealFft {
    /// Plan a size-`n` transform (`n` even; powers of two are fastest). Allocates.
    pub fn new(n: usize) -> Self {
        let mut planner = RealFftPlanner::<f64>::new();
        let fwd = planner.plan_fft_forward(n);
        let inv = planner.plan_fft_inverse(n);
        let scratch = vec![Complex64::default(); fwd.get_scratch_len().max(inv.get_scratch_len())];
        Self {
            n,
            fwd,
            inv,
            scratch,
        }
    }

    pub fn len(&self) -> usize {
        self.n
    }

    pub fn is_empty(&self) -> bool {
        self.n == 0
    }

    /// Bins in a spectrum: `n/2 + 1`.
    pub fn bins(&self) -> usize {
        self.n / 2 + 1
    }

    /// Unnormalized forward transform. `input` (length `n`) is used as scratch and left
    /// unspecified. `out` must be `n/2 + 1` long.
    pub fn forward(&mut self, input: &mut [f64], out: &mut [Complex64]) {
        debug_assert!(input.len() == self.n && out.len() == self.bins());
        // Lengths are fixed at init, so the only error case can't happen; never panic here.
        let _ = self.fwd.process_with_scratch(input, out, &mut self.scratch);
    }

    /// Inverse transform, scaled by `1/n`. The imaginary parts of DC and Nyquist are forced
    /// to 0 (a real signal can't have them). `spec` is used as scratch.
    pub fn inverse(&mut self, spec: &mut [Complex64], out: &mut [f64]) {
        debug_assert!(spec.len() == self.bins() && out.len() == self.n);
        spec[0].im = 0.0;
        let last = spec.len() - 1;
        spec[last].im = 0.0;
        let _ = self.inv.process_with_scratch(spec, out, &mut self.scratch);
        let k = 1.0 / self.n as f64;
        for v in out.iter_mut() {
            *v *= k;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use assert_no_alloc::{AllocDisabler, assert_no_alloc};

    #[global_allocator]
    static A: AllocDisabler = AllocDisabler;

    fn signal(n: usize) -> Vec<f64> {
        (0..n)
            .map(|i| {
                let t = i as f64;
                0.6 * (0.31 * t).sin() + 0.25 * (2.7 * t + 0.4).sin() + 0.1 * (1.1 * t).cos() + 0.05
            })
            .collect()
    }

    /// Reference: naive O(n²) DFT with exact-index twiddles.
    fn dft(x: &[f64]) -> Vec<Complex64> {
        let n = x.len();
        (0..=n / 2)
            .map(|k| {
                let mut acc = Complex64::default();
                for (t, &v) in x.iter().enumerate() {
                    let a = -2.0 * std::f64::consts::PI * ((k * t) % n) as f64 / n as f64;
                    acc += Complex64::new(v * a.cos(), v * a.sin());
                }
                acc
            })
            .collect()
    }

    #[test]
    fn forward_matches_reference_to_1e_12() {
        for n in [16usize, 512, 2048, 4096] {
            let x = signal(n);
            let want = dft(&x);
            let mut fft = RealFft::new(n);
            let (mut inp, mut out) = (x.clone(), vec![Complex64::default(); fft.bins()]);
            fft.forward(&mut inp, &mut out);
            let scale = want.iter().map(|c| c.norm()).fold(0.0, f64::max);
            let err = out
                .iter()
                .zip(&want)
                .map(|(a, b)| (a - b).norm())
                .fold(0.0, f64::max);
            // the naive DFT itself carries ~n·ε of error; this bounds both
            assert!(err / scale < 1e-12, "n={n}: rel err {:e}", err / scale);
        }
    }

    #[test]
    fn roundtrip_is_exact_to_1e_14() {
        let n = 4096;
        let x = signal(n);
        let mut fft = RealFft::new(n);
        let (mut inp, mut spec, mut back) = (
            x.clone(),
            vec![Complex64::default(); fft.bins()],
            vec![0.0; n],
        );
        fft.forward(&mut inp, &mut spec);
        fft.inverse(&mut spec, &mut back);
        let err = x
            .iter()
            .zip(&back)
            .map(|(a, b)| (a - b).abs())
            .fold(0.0, f64::max);
        assert!(err < 1e-14, "roundtrip err {err:e}");
    }

    #[test]
    fn complex_inverse_matches_definition() {
        let n = 64;
        let spec: Vec<Complex64> = (0..n)
            .map(|k| Complex64::new((k as f64 * 0.37).sin(), (k as f64 * 0.11).cos()))
            .collect();
        let mut buf = spec.clone();
        let mut ifft = ComplexIfft::new(n);
        ifft.inverse(&mut buf);
        for (t, v) in buf.iter().enumerate() {
            let mut acc = Complex64::default();
            for (k, c) in spec.iter().enumerate() {
                let a = 2.0 * std::f64::consts::PI * ((k * t) % n) as f64 / n as f64;
                acc += c * Complex64::new(a.cos(), a.sin());
            }
            assert!((acc / n as f64 - v).norm() < 1e-14);
        }
        assert_no_alloc(|| ifft.inverse(&mut buf));
    }

    #[test]
    fn transforms_never_allocate() {
        let mut fft = RealFft::new(2048);
        let (mut inp, mut spec, mut back) = (
            signal(2048),
            vec![Complex64::default(); fft.bins()],
            vec![0.0; 2048],
        );
        assert_no_alloc(|| {
            for _ in 0..10 {
                fft.forward(&mut inp, &mut spec);
                fft.inverse(&mut spec, &mut back);
            }
        });
    }
}
