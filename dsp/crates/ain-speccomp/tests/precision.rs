//! Precision specs (ADR-0003): speccomp measured against the math, not against the old JS.
//! Each test prints what it measured (`cargo test -p ain-speccomp --test precision -- --nocapture`).

use ain_speccomp::{Curve, Params, Quality, Speccomp};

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

/// RMS of the component of `x` at `hz` (single-bin DFT over a whole number of cycles).
fn tone_rms(x: &[f32], hz: f64) -> f64 {
    let cycles = (x.len() as f64 * hz / SR).floor();
    let n = (cycles * SR / hz).round() as usize;
    let (mut re, mut im) = (0.0, 0.0);
    for (i, &v) in x[..n].iter().enumerate() {
        let a = 2.0 * std::f64::consts::PI * hz * i as f64 / SR;
        re += v as f64 * a.cos();
        im += v as f64 * a.sin();
    }
    (re * re + im * im).sqrt() * 2.0 / n as f64 / 2f64.sqrt()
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

/// KNOWN FLAW (the JS has it too): bands are hard partitions of the spectrum, so a tone on a
/// band boundary splits its energy between two bands, each reads ~3 dB low, and the tone is
/// under-compressed by up to ~2.25 dB at 4:1 (measured: 1 kHz at −12 dBFS gets −6.75 dB vs
/// −9.00). Fixed by overlapping detection bands + per-bin gain interpolation — an audible change,
/// so its own PR (ADR-0003 §5). Remove `#[ignore]` there; this is the spec it must meet.
#[test]
#[ignore = "band-boundary flaw; spec for the smooth-bands change"]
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
    println!("worst boundary error {worst:.3} dB");
    assert!(
        worst < 0.5,
        "worst static-curve error on band boundaries {worst:.3} dB"
    );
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
