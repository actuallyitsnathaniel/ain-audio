//! Sweep the smooth-band constants against the precision specs (dev tool).
//! `cargo run --release -p ain-speccomp --example tune`
use ain_speccomp::{Params, Quality, Speccomp, Tuning};

const SR: f64 = 44100.0;

fn sine(n: usize, hz: f64, amp: f64) -> Vec<f32> {
    (0..n)
        .map(|i| (amp * (2.0 * std::f64::consts::PI * hz * i as f64 / SR).sin()) as f32)
        .collect()
}
fn tone_db(x: &[f32], hz: f64) -> f64 {
    20.0 * tone_amp(x, hz).log10()
}

/// Amplitude of the sinusoid at `hz`: single-bin DFT under a 4-term Blackman-Harris window
/// (sidelobes −92 dB), so a much louder tone elsewhere can't leak into the reading.
fn tone_amp(x: &[f32], hz: f64) -> f64 {
    let n = x.len();
    let (a0, a1, a2, a3) = (0.35875, 0.48829, 0.14128, 0.01168);
    let (mut re, mut im, mut wsum) = (0.0, 0.0, 0.0);
    for (i, &v) in x.iter().enumerate() {
        let p = 2.0 * std::f64::consts::PI * i as f64 / (n - 1) as f64;
        let w = a0 - a1 * p.cos() + a2 * (2.0 * p).cos() - a3 * (3.0 * p).cos();
        let a = 2.0 * std::f64::consts::PI * hz * i as f64 / SR;
        re += w * v as f64 * a.cos();
        im += w * v as f64 * a.sin();
        wsum += w;
    }
    (re * re + im * im).sqrt() * 2.0 / wsum
}
fn render(q: Quality, t: Tuning, p: &Params, x: &[f32]) -> Vec<f32> {
    let mut d = Speccomp::new(SR, q);
    d.set_tuning(t);
    let mut y = vec![0.0f32; x.len()];
    for (k, c) in x.chunks(128).enumerate() {
        let o = k * 128;
        d.process(c, c, &mut y[o..o + c.len()], None, p);
    }
    y
}
fn layout(q: Quality, t: Tuning, p: &Params) -> Speccomp {
    let mut d = Speccomp::new(SR, q);
    d.set_tuning(t);
    let z = vec![0.0f32; 128];
    d.process(&z, &z, &mut vec![0.0; 128], None, p);
    d
}
/// (worst static error dB @ 20:1, worst neighbour coupling dB @ 8:1, bands, lowest centre Hz)
fn score(q: Quality, t: Tuning, focus: f32) -> (f64, f64, usize, f64) {
    let n = 32768;
    let ps = Params {
        threshold: -30.0,
        ratio: 20.0,
        knee: 0.0,
        attack: 0.005,
        release: 0.05,
        focus,
        ..Params::default()
    };
    let d = layout(q, t, &ps);
    let nb = d.n_bands();
    let want = -18.0 * (1.0 - 1.0 / 20.0);
    let mut worst_s: f64 = 0.0;
    for b in 0..nb - 1 {
        let (c0, c1) = (d.band_center_hz(b).log2(), d.band_center_hz(b + 1).log2());
        for i in 0..=8 {
            let hz = 2f64.powf(c0 + (i as f64 / 8.0) * (c1 - c0));
            let x = sine(n, hz, 10f64.powf(-12.0 / 20.0) * 2f64.sqrt());
            let y = render(q, t, &ps, &x);
            let e = (tone_db(&y[n / 2..], hz) - tone_db(&x[n / 2..], hz) - want).abs();
            if std::env::var("WHERE").is_ok() && e > 0.3 {
                println!(
                    "    static {e:.2} dB at {hz:.0} Hz (b{b}, s={})",
                    i as f64 / 8.0
                );
            }
            worst_s = worst_s.max(e);
        }
    }
    let pc = Params {
        threshold: -30.0,
        ratio: 8.0,
        knee: 0.0,
        attack: 0.005,
        release: 0.05,
        focus,
        ..Params::default()
    };
    let mut worst_c: f64 = 0.0;
    for b in 1..nb {
        for (lo, hi) in [(b - 1, b), (b, b - 1)] {
            let (loud, quiet) = (d.band_center_hz(lo), d.band_center_hz(hi));
            let x: Vec<f32> = sine(n, loud, 0.7)
                .iter()
                .zip(sine(n, quiet, 0.01))
                .map(|(a, b)| a + b)
                .collect();
            let y = render(q, t, &pc, &x);
            let m = (tone_db(&y[n / 2..], quiet) - tone_db(&x[n / 2..], quiet)).abs();
            if std::env::var("WHERE").is_ok() && m > 1.0 {
                println!(
                    "    coupling {m:.2} dB: loud b{lo} {loud:.0} Hz → quiet b{hi} {quiet:.0} Hz (edges {:.0}..{:.0})",
                    d.band_edge_hz(hi),
                    d.band_edge_hz(hi + 1)
                );
            }
            worst_c = worst_c.max(m);
        }
    }
    (worst_s, worst_c, nb, d.band_center_hz(0))
}

fn main() {
    let t = Tuning::default();
    println!("{t:?}");
    for q in [Quality::Low, Quality::High] {
        for focus in [0.0f32, 0.35, 1.0] {
            let (s, c, nb, lo) = score(q, t, focus);
            println!(
                "{q:?} focus {focus:.2}: static@20:1 {s:.3} dB · coupling@8:1 {c:.3} dB · {nb} bands · lowest centre {lo:.0} Hz"
            );
        }
    }
}
