//! Precision specs (ADR-0003): speccomp measured against the math, not against the old JS.
//! Each test prints what it measured (`cargo test -p ain-speccomp --test precision -- --nocapture`).

use ain_speccomp::{Curve, Params, Quality, Speccomp, tilt_position};

const SR: f64 = 44100.0;
const BLOCK: usize = 128;

fn sine(n: usize, hz: f64, amp: f64) -> Vec<f32> {
    (0..n)
        .map(|i| (amp * (2.0 * std::f64::consts::PI * hz * i as f64 / SR).sin()) as f32)
        .collect()
}

fn add(a: &[f32], b: &[f32]) -> Vec<f32> {
    a.iter().zip(b).map(|(x, y)| x + y).collect()
}

/// Deterministic white-ish noise (LCG), amplitude `amp`.
fn noise(n: usize, amp: f64) -> Vec<f32> {
    let mut s = 0x1234_5678u32;
    (0..n)
        .map(|_| {
            s = s.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            ((s as f64 / u32::MAX as f64 * 2.0 - 1.0) * amp) as f32
        })
        .collect()
}

fn run(dev: &mut Speccomp, x: &[f32], p: &Params) -> Vec<f32> {
    let mut l = vec![0.0; x.len()];
    let mut r = vec![0.0; x.len()];
    for (c, chunk) in x.chunks(BLOCK).enumerate() {
        let o = c * BLOCK;
        let n = chunk.len();
        dev.process(chunk, chunk, &mut l[o..o + n], Some(&mut r[o..o + n]), p);
    }
    l
}

fn db(x: f64) -> f64 {
    20.0 * x.max(1e-300).log10()
}

fn rms(x: &[f32]) -> f64 {
    (x.iter().map(|&v| v as f64 * v as f64).sum::<f64>() / x.len() as f64).sqrt()
}

/// RMS of the component of `x` at `hz`: single-bin DFT under a 4-term Blackman-Harris window
/// (sidelobes −92 dB), so a much louder tone elsewhere can't leak into the reading.
fn tone_rms(x: &[f32], hz: f64) -> f64 {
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
    (re * re + im * im).sqrt() * 2.0 / wsum / 2f64.sqrt()
}

/// The device's static curve (soft knee), as specified.
fn static_gain_db(level_db: f64, thr: f64, ratio: f64, knee: f64) -> f64 {
    let over = level_db - thr;
    if knee <= 0.01 {
        return if over <= 0.0 {
            0.0
        } else {
            -over * (1.0 - 1.0 / ratio)
        };
    }
    if over < -knee / 2.0 {
        0.0
    } else if over > knee / 2.0 {
        -over * (1.0 - 1.0 / ratio)
    } else {
        let x = over + knee / 2.0;
        (1.0 / ratio - 1.0) * x * x / (2.0 * knee)
    }
}

#[test]
fn transparency_below_threshold_is_at_the_f32_floor() {
    // Nothing over threshold → output must equal the input delayed by the latency, limited only
    // by f32 output quantization (~−150 dB rel. to 0.3). The JS FFT's floor was ≈ −120 dB.
    let x = add(
        &noise(SR as usize * 2, 0.2),
        &sine(SR as usize * 2, 997.0, 0.3),
    );
    for q in [Quality::Low, Quality::High] {
        let mut dev = Speccomp::new(SR, q);
        let y = run(
            &mut dev,
            &x,
            &Params {
                threshold: 0.0,
                ..Params::default()
            },
        );
        let lat = dev.latency_samples();
        let from = lat * 3;
        let err = (from..x.len())
            .map(|i| (y[i] - x[i - lat]).abs() as f64)
            .fold(0.0, f64::max);
        println!("{q:?}: transparency peak error {:.1} dBFS", db(err));
        assert!(db(err) < -130.0, "{q:?}: {:.1} dBFS", db(err));
    }
}

/// Centre of the band that contains `near_hz`, with the band count `p.focus` gives.
fn band_centre_near(near_hz: f64, p: &Params) -> f64 {
    let mut dev = Speccomp::new(SR, Quality::Low);
    let z = vec![0.0f32; BLOCK];
    let mut o = vec![0.0f32; BLOCK];
    dev.process(&z, &z, &mut o, None, p); // applies `focus` → band count
    let b = (0..dev.n_bands())
        .find(|&b| dev.band_edge_hz(b + 1) > near_hz)
        .unwrap();
    dev.band_center_hz(b)
}

fn static_curve_errors(hz: f64, p: &Params) -> Vec<(f64, f64, f64)> {
    [-40.0, -30.0, -27.0, -24.0, -21.0, -18.0, -12.0, -6.0]
        .into_iter()
        .map(|level| {
            let amp = 10f64.powf(level / 20.0) * 2f64.sqrt(); // sine RMS = `level` dBFS
            let x = sine(SR as usize * 2, hz, amp);
            let mut dev = Speccomp::new(SR, Quality::Low);
            let y = run(&mut dev, &x, p);
            let tail = SR as usize;
            let got = db(tone_rms(&y[tail..], hz)) - db(tone_rms(&x[tail..], hz));
            let want = static_gain_db(level, p.threshold as f64, p.ratio as f64, p.knee as f64);
            (level, got, want)
        })
        .collect()
}

#[test]
fn static_curve_matches_spec_within_0_25_db() {
    // A steady tone centred in a band: steady-state gain must follow the soft-knee curve.
    // The residual is Hann leakage into the neighbouring bands.
    let p = Params {
        threshold: -24.0,
        ratio: 4.0,
        knee: 6.0,
        attack: 0.005,
        release: 0.05,
        ..Params::default()
    };
    let hz = band_centre_near(1000.0, &p);
    let mut worst = 0.0f64;
    for (level, got, want) in static_curve_errors(hz, &p) {
        println!(
            "{hz:.1} Hz, in {level:>6.1} dBFS: gain {got:>7.3} dB, spec {want:>7.3} dB, err {:>6.3}",
            got - want
        );
        worst = worst.max((got - want).abs());
    }
    assert!(worst < 0.25, "worst static-curve error {worst:.3} dB");
}

/// Audit A9 (fixed by smooth bands): a tone on a band edge used to split between two bands and
/// miss the curve by up to 3.1 dB. Now ≈ 0.1 dB.
#[test]
fn static_curve_holds_on_band_boundaries() {
    let p = Params {
        threshold: -24.0,
        ratio: 4.0,
        knee: 6.0,
        attack: 0.005,
        release: 0.05,
        ..Params::default()
    };
    let mut dev = Speccomp::new(SR, Quality::Low);
    let z = vec![0.0f32; BLOCK];
    dev.process(&z, &z, &mut vec![0.0f32; BLOCK], None, &p);
    let mut worst = 0.0f64;
    for b in 4..dev.n_bands() - 4 {
        let hz = dev.band_edge_hz(b); // boundary between band b−1 and b
        for (level, got, want) in static_curve_errors(hz, &p) {
            if level >= -18.0 {
                worst = worst.max((got - want).abs());
            }
        }
    }
    println!("worst boundary error {worst:.3} dB (was 3.099 with hard bands)");
    assert!(
        worst < 0.25,
        "worst static-curve error on band boundaries {worst:.3} dB"
    );
}

/// Settled band layout for `p.focus`.
fn settled(p: &Params) -> Speccomp {
    let mut dev = Speccomp::new(SR, Quality::Low);
    let z = vec![0.0f32; BLOCK];
    dev.process(&z, &z, &mut vec![0.0f32; BLOCK], None, p);
    dev
}

#[test]
fn static_curve_holds_everywhere_between_band_centres() {
    // Sweep positions between adjacent centres (log-frequency), across low/mid/high bands, at a
    // hard ratio where any detection shortfall shows up the most.
    let p = Params {
        threshold: -30.0,
        ratio: 20.0,
        knee: 0.0,
        attack: 0.005,
        release: 0.05,
        ..Params::default()
    };
    let dev = settled(&p);
    let mut worst = (0.0f64, 0.0, 0.0);
    for b in [3usize, 8, 12, 16, 20] {
        let (c0, c1) = (
            dev.band_center_hz(b).log2(),
            dev.band_center_hz(b + 1).log2(),
        );
        for i in 0..=10 {
            let s = i as f64 / 10.0;
            let hz = 2f64.powf(c0 + s * (c1 - c0));
            let amp = 10f64.powf(-12.0 / 20.0) * 2f64.sqrt();
            let x = sine(SR as usize * 2, hz, amp);
            let mut d = Speccomp::new(SR, Quality::Low);
            let y = run(&mut d, &x, &p);
            let got = db(tone_rms(&y[SR as usize..], hz)) - db(tone_rms(&x[SR as usize..], hz));
            let want = static_gain_db(-12.0, -30.0, 20.0, 0.0);
            if (got - want).abs() > worst.0.abs() {
                worst = (got - want, hz, s);
            }
        }
    }
    println!(
        "worst static-curve error {:.3} dB at {:.1} Hz (s = {:.1})",
        worst.0, worst.1, worst.2
    );
    assert!(worst.0.abs() < 0.25, "worst error {:.3} dB", worst.0);
}

#[test]
fn a_loud_tone_does_not_compress_the_next_band_centre() {
    // Loud tone on band b−1's centre, quiet tone (under threshold) on band b's centre: the quiet
    // tone must keep its level — the detection windows reach a neighbour's centre at zero weight.
    let p = Params {
        threshold: -30.0,
        ratio: 8.0,
        knee: 0.0,
        attack: 0.005,
        release: 0.05,
        ..Params::default()
    };
    let dev = settled(&p);
    let mut worst = 0.0f64;
    for b in [6usize, 12, 18] {
        let (loud_hz, quiet_hz) = (dev.band_center_hz(b - 1), dev.band_center_hz(b));
        let n = SR as usize * 2;
        let x = add(&sine(n, loud_hz, 0.7), &sine(n, quiet_hz, 0.01)); // −6 / −43 dBFS RMS
        let mut d = Speccomp::new(SR, Quality::Low);
        let y = run(&mut d, &x, &p);
        let moved =
            db(tone_rms(&y[SR as usize..], quiet_hz)) - db(tone_rms(&x[SR as usize..], quiet_hz));
        println!(
            "band {b}: quiet {quiet_hz:.0} Hz moved {moved:.3} dB next to loud {loud_hz:.0} Hz"
        );
        worst = worst.max(moved.abs());
    }
    assert!(worst < 0.1, "neighbour coupling {worst:.3} dB");
}

#[test]
fn bands_are_isolated() {
    // Crush a 6 kHz tone with a dynamic node; a 150 Hz tone sitting under the global threshold
    // must not move.
    let n = SR as usize * 2;
    let x = add(&sine(n, 150.0, 0.1), &sine(n, 6000.0, 0.5));
    let p = Params {
        threshold: 0.0,
        ratio: 2.0,
        knee: 0.0,
        ..Params::default()
    };
    let mut dev = Speccomp::new(SR, Quality::Low);
    dev.set_curves(&[Curve {
        on: true,
        freq: 6000.0,
        q: 1.0,
        threshold: -40.0,
        range: 24.0,
        ratio: 20.0,
    }]);
    let y = run(&mut dev, &x, &p);
    let tail = SR as usize;
    let low = db(tone_rms(&y[tail..], 150.0)) - db(tone_rms(&x[tail..], 150.0));
    let high = db(tone_rms(&y[tail..], 6000.0)) - db(tone_rms(&x[tail..], 6000.0));
    println!("150 Hz moved {low:.4} dB while 6 kHz got {high:.2} dB");
    assert!(
        high < -15.0,
        "the node should crush 6 kHz (got {high:.2} dB)"
    );
    assert!(low.abs() < 0.05, "150 Hz must stay put (moved {low:.4} dB)");
}

#[test]
fn latency_is_exactly_fft_size_and_mix_is_linear() {
    for q in [Quality::Low, Quality::High] {
        let mut dev = Speccomp::new(SR, q);
        let n = 4 * 4096;
        let mut x = vec![0.0f32; n];
        x[5000] = 0.25;
        // below threshold, 50% mix: wet == dry, so the impulse must come out whole, once
        let y = run(
            &mut dev,
            &x,
            &Params {
                threshold: 0.0,
                mix: 0.5,
                ..Params::default()
            },
        );
        let lat = dev.latency_samples();
        let peak =
            y.iter().enumerate().fold(
                (0, 0.0f32),
                |a, (i, &v)| if v.abs() > a.1 { (i, v.abs()) } else { a },
            );
        println!(
            "{q:?}: impulse at {} (expect {}), {:.9}",
            peak.0,
            5000 + lat,
            peak.1
        );
        assert_eq!(peak.0, 5000 + lat);
        assert!((peak.1 - 0.25).abs() < 1e-6);
    }
}

#[test]
fn compressed_output_level_is_stable_and_clean() {
    // Steady loud noise: output RMS settles to a constant (no pumping between frames) and the
    // frame-to-frame RMS ripple stays small.
    let x = noise(SR as usize * 3, 0.5);
    let mut dev = Speccomp::new(SR, Quality::Low);
    let y = run(&mut dev, &x, &Params::default());
    let seg = 2048;
    let rs: Vec<f64> = y[SR as usize..]
        .chunks(seg)
        .filter(|c| c.len() == seg)
        .map(|c| db(rms(c)))
        .collect();
    let (lo, hi) = rs
        .iter()
        .fold((f64::MAX, f64::MIN), |a, &v| (a.0.min(v), a.1.max(v)));
    println!(
        "compressed noise: {:.2}..{:.2} dBFS per 2048 block (ripple {:.2} dB)",
        lo,
        hi,
        hi - lo
    );
    assert!(hi - lo < 1.0, "ripple {:.2} dB", hi - lo);
}

#[test]
fn tilt_applies_the_threshold_the_editor_draws() {
    // The editor draws threshold(f) = global + 12·tilt·pos(f), pos log-spaced −1 (20 Hz) … +1
    // (20 kHz). The compressor must apply exactly that at each band centre.
    for (tilt, near) in [(1.0f32, 200.0), (1.0, 6000.0), (-0.6, 3000.0)] {
        let p = Params {
            threshold: -24.0,
            ratio: 4.0,
            knee: 0.0,
            tilt,
            attack: 0.005,
            release: 0.05,
            ..Params::default()
        };
        let hz = band_centre_near(near, &p);
        let thr = -24.0 + 12.0 * tilt as f64 * tilt_position(hz);
        let level = thr + 9.0; // 9 dB over the tilted threshold
        let amp = 10f64.powf(level / 20.0) * 2f64.sqrt();
        let x = sine(SR as usize * 2, hz, amp);
        let mut dev = Speccomp::new(SR, Quality::Low);
        let y = run(&mut dev, &x, &p);
        let got = db(tone_rms(&y[SR as usize..], hz)) - db(tone_rms(&x[SR as usize..], hz));
        let want = static_gain_db(level, thr, 4.0, 0.0);
        println!(
            "tilt {tilt:+.1} at {hz:.0} Hz: threshold {thr:.2} dB, gain {got:.3} (spec {want:.3})"
        );
        assert!(
            (got - want).abs() < 0.1,
            "tilted threshold off by {:.3} dB",
            got - want
        );
    }
}
