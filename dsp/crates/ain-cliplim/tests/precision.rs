//! Precision specs (ADR-0003): cliplim against the math.
//! `cargo test --release -p ain-cliplim --test precision -- --nocapture` prints the measurements.

use ain_cliplim::{Cliplim, HOLD_GUARD, OS_DELAY, Params, TP_DELAY};
use ain_spectral::{Complex64, RealFft};

const SR: f64 = 44100.0;
const BLOCK: usize = 128;

fn run(dev: &mut Cliplim, x: &[f32], p: &Params) -> Vec<f32> {
    let mut l = vec![0.0; x.len()];
    let mut r = vec![0.0; x.len()];
    for (c, chunk) in x.chunks(BLOCK).enumerate() {
        let o = c * BLOCK;
        let n = chunk.len();
        dev.process(chunk, chunk, &mut l[o..o + n], Some(&mut r[o..o + n]), p);
    }
    l
}

fn sine(n: usize, hz: f64, amp: f64, phase: f64) -> Vec<f32> {
    (0..n)
        .map(|i| (amp * (2.0 * std::f64::consts::PI * hz * i as f64 / SR + phase).sin()) as f32)
        .collect()
}

fn noise(n: usize, amp: f64) -> Vec<f32> {
    let mut s = 0x9e37_79b9u32;
    (0..n)
        .map(|_| {
            s = s.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            ((s as f64 / u32::MAX as f64 * 2.0 - 1.0) * amp) as f32
        })
        .collect()
}

fn db(x: f64) -> f64 {
    20.0 * x.max(1e-300).log10()
}

/// Independent true-peak reference: 8× windowed-sinc interpolation (±32 base samples,
/// Blackman window) — much longer than the device's own detector. Only evaluated where the
/// whole kernel fits (a truncated kernel near the slice edges invents peaks).
fn true_peak(x: &[f32]) -> f64 {
    const UP: usize = 8;
    const HALF: isize = 32;
    let mut peak = 0.0f64;
    for i in HALF..x.len() as isize - HALF {
        peak = peak.max((x[i as usize] as f64).abs());
        for p in 1..UP {
            let t = i as f64 + p as f64 / UP as f64;
            let mut acc = 0.0;
            for k in (i - HALF + 1)..=(i + HALF) {
                if k < 0 || k >= x.len() as isize {
                    continue;
                }
                let d = t - k as f64;
                let sinc = (std::f64::consts::PI * d).sin() / (std::f64::consts::PI * d);
                let w = 0.42
                    + 0.5 * (std::f64::consts::PI * d / HALF as f64).cos()
                    + 0.08 * (2.0 * std::f64::consts::PI * d / HALF as f64).cos();
                acc += x[k as usize] as f64 * sinc * w;
            }
            peak = peak.max(acc.abs());
        }
    }
    peak
}

/// Blackman-Harris magnitude spectrum (amplitude-normalized), `n` = power of two.
fn spectrum(x: &[f32]) -> Vec<f64> {
    let n = x.len();
    let (a0, a1, a2, a3) = (0.35875, 0.48829, 0.14128, 0.01168);
    let mut buf: Vec<f64> = x
        .iter()
        .enumerate()
        .map(|(i, &v)| {
            let p = 2.0 * std::f64::consts::PI * i as f64 / n as f64;
            v as f64 * (a0 - a1 * p.cos() + a2 * (2.0 * p).cos() - a3 * (3.0 * p).cos())
        })
        .collect();
    let mut fft = RealFft::new(n);
    let mut out = vec![Complex64::default(); fft.bins()];
    fft.forward(&mut buf, &mut out);
    out.iter()
        .map(|c| c.norm() * 2.0 / (a0 * n as f64))
        .collect()
}

/// (worst alias level in dB relative to the fundamental) for a clipped sine at `hz`: every
/// bin that isn't within ±4 bins of an in-band harmonic counts as alias / noise.
fn worst_alias_dbc(y: &[f32], hz: f64) -> f64 {
    let n = y.len();
    let sp = spectrum(y);
    let bin = |f: f64| (f * n as f64 / SR).round() as isize;
    let fund = (bin(hz) - 2..=bin(hz) + 2)
        .map(|k| sp[k as usize])
        .fold(0.0, f64::max);
    let mut harmonic = vec![false; sp.len()];
    let mut h = hz;
    while h < SR / 2.0 {
        for k in bin(h) - 4..=bin(h) + 4 {
            if k >= 0 && (k as usize) < harmonic.len() {
                harmonic[k as usize] = true;
            }
        }
        h += hz;
    }
    let worst = sp
        .iter()
        .enumerate()
        .skip(8)
        .filter(|(k, _)| !harmonic[*k])
        .map(|(_, &v)| v)
        .fold(0.0, f64::max);
    db(worst / fund)
}

#[test]
fn transparent_below_the_ceiling() {
    // nothing reaches the ceiling (incl. inter-sample): output == input, delayed, bit for bit
    let x: Vec<f32> = noise(SR as usize, 0.2)
        .iter()
        .zip(sine(SR as usize, 997.0, 0.3, 0.0))
        .map(|(a, b)| a + b)
        .collect();
    for look in [0.0f32, 2.0, 20.0] {
        let mut dev = Cliplim::new(SR);
        let p = Params {
            ceiling: 0.0,
            lookahead: look,
            ..Params::default()
        };
        let y = run(&mut dev, &x, &p);
        let lat = dev.latency_samples(look);
        let err = (lat..x.len())
            .map(|i| (y[i] - x[i - lat]).abs())
            .fold(0.0f32, f32::max);
        println!("lookahead {look:>4} ms: latency {lat}, max |out − in| = {err:e}");
        assert_eq!(err, 0.0, "not bit-transparent with lookahead {look}");
    }
}

/// Low-pass at `hz` (Blackman-windowed sinc, 511 taps, zero-phase).
fn lowpass(x: &[f32], hz: f64) -> Vec<f32> {
    let half = 255isize;
    let fc = hz / SR;
    let h: Vec<f64> = (-half..=half)
        .map(|t| {
            let s = if t == 0 {
                2.0 * fc
            } else {
                (2.0 * std::f64::consts::PI * fc * t as f64).sin()
                    / (std::f64::consts::PI * t as f64)
            };
            let r = std::f64::consts::PI * t as f64 / half as f64;
            s * (0.42 + 0.5 * r.cos() + 0.08 * (2.0 * r).cos())
        })
        .collect();
    (0..x.len() as isize)
        .map(|i| {
            let mut acc = 0.0;
            for (k, &c) in h.iter().enumerate() {
                let j = i + k as isize - half;
                if j >= 0 && (j as usize) < x.len() {
                    acc += c * x[j as usize] as f64;
                }
            }
            acc as f32
        })
        .collect()
}

fn limited_tp_over(x: &[f32], look: f32, ceiling_db: f32) -> (f64, f64) {
    let mut dev = Cliplim::new(SR);
    let p = Params {
        ceiling: ceiling_db,
        soft: 0.0,
        preserve: 0.0,
        lookahead: look,
        release: 80.0,
        mix: 1.0,
    };
    let y = run(&mut dev, x, &p);
    (
        db(true_peak(&x[4096..])),
        db(true_peak(&y[4096..])) - ceiling_db as f64,
    )
}

#[test]
fn limiter_holds_the_true_peak_ceiling() {
    // Content up to 20 kHz (how true-peak meters are specified): ≤ 0.1 dB over the ceiling.
    let n = SR as usize;
    let saw: Vec<f32> = (0..n)
        .map(|i| {
            // band-limited saw (additive, harmonics < 20 kHz) + an HF tone
            let t = i as f64 / SR;
            let mut v = 0.0;
            let mut k = 1.0;
            while 110.0 * k < 20_000.0 {
                v += (2.0 * std::f64::consts::PI * 110.0 * k * t).sin() / k;
                k += 1.0;
            }
            (0.9 * v + 0.4 * (2.0 * std::f64::consts::PI * 7000.0 * t).sin()) as f32
        })
        .collect();
    let cases: Vec<(&str, Vec<f32>)> = vec![
        // fs/4 sine sampled at 45°: samples read 3 dB under the true peak
        (
            "isp fs/4 @45°",
            sine(n, SR / 4.0, 1.0, std::f64::consts::FRAC_PI_4),
        ),
        ("band-limited saw+hf", saw),
        ("noise ≤19.5 kHz", lowpass(&noise(n, 1.8), 19_500.0)),
        ("sine 19 kHz", sine(n, 19_000.0, 0.95, 0.3)),
    ];
    let mut worst = f64::MIN;
    for (name, x) in &cases {
        for look in [1.0f32, 5.0] {
            let (tp_in, over) = limited_tp_over(x, look, -6.0);
            println!(
                "{name:<22} look {look} ms: input TP {tp_in:>6.2} dBFS → output {:+.3} dB vs ceiling",
                over
            );
            worst = worst.max(over);
        }
    }
    println!("worst true-peak overshoot {worst:.3} dB");
    assert!(worst < 0.1, "true peak over the ceiling by {worst:.3} dB");
}

#[test]
fn full_band_overshoot_is_bounded() {
    // Full-scale content right up to Nyquist: true peak is ill-conditioned there (every
    // reconstruction filter, the reference's included, is −6 dB at fs/2). Documented bound.
    let x = noise(SR as usize, 0.9);
    let (_, over) = limited_tp_over(&x, 2.0, -6.0);
    println!("white noise to Nyquist: {over:+.3} dB vs ceiling");
    assert!(over < 0.6, "full-band overshoot {over:.3} dB");
}

#[test]
fn clipper_aliasing_is_suppressed() {
    // hard clip (12 dB over) of a 5 kHz sine: harmonics above Nyquist used to fold back
    let n = 32768;
    let hz = 5000.0;
    let x = sine(n + 8192, hz, 1.0, 0.0);
    let p = Params {
        ceiling: -12.0,
        soft: 0.0,
        preserve: 0.0,
        lookahead: 0.0,
        release: 80.0,
        mix: 1.0,
    };
    let mut dev = Cliplim::new(SR);
    let y = run(&mut dev, &x, &p);
    let ours = worst_alias_dbc(&y[8192..], hz);
    // reference: the same clip with no oversampling (what the JS did)
    let c = 10f32.powf(-12.0 / 20.0);
    let naive: Vec<f32> = x[8192..].iter().map(|v| v.clamp(-c, c)).collect();
    let before = worst_alias_dbc(&naive, hz);
    println!(
        "hard clip of 5 kHz: worst alias {before:.1} dBc (no oversampling) → {ours:.1} dBc (4× + ADAA)"
    );
    assert!(
        ours < before - 40.0,
        "4× + ADAA should cut aliases by ≥ 40 dB"
    );
    assert!(ours < -65.0, "worst alias {ours:.1} dBc");
}

#[test]
fn gain_ramps_linearly_into_a_peak_and_never_overshoots() {
    // DC makes the gain directly visible (gain = out / delayed in): a step 0.25 → 1.0 with a
    // 0.5 ceiling must pull the gain 1 → 0.5 as a straight line over the lookahead window,
    // landing exactly when the step arrives — no steps, no overshoot.
    let look_ms = 5.0f32;
    let mut x = vec![0.25f32; 4000];
    x.extend(vec![1.0f32; 4000]);
    let p = Params {
        ceiling: -6.0206,
        soft: 0.0,
        preserve: 0.0,
        lookahead: look_ms,
        release: 200.0,
        mix: 1.0,
    };
    let mut dev = Cliplim::new(SR);
    let y = run(&mut dev, &x, &p);
    let lat = dev.latency_samples(look_ms);
    let look = (lat - OS_DELAY) / 2 - TP_DELAY - HOLD_GUARD;
    let ceil = 10f64.powf(-6.0206 / 20.0);
    let g: Vec<f64> = (2000 + lat..7000 + lat)
        .map(|i| y[i] as f64 / x[i - lat] as f64)
        .collect();
    let peak = (2000 + lat..7000 + lat)
        .map(|i| y[i] as f64)
        .fold(0.0, f64::max);
    let max_step = g
        .windows(2)
        .map(|w| (w[1] - w[0]).abs())
        .fold(0.0, f64::max);
    let g_min = g.iter().cloned().fold(1.0, f64::min);
    let ramp = (1.0 - g_min) / (look + 1) as f64;
    println!(
        "DC step: output peak {peak:.6} (ceiling {ceil:.6}); gain 1 → {g_min:.4} (the detector sees the step's band-limited Gibbs overshoot); largest gain step {max_step:.6} vs a straight ramp's {ramp:.6} (the JS stepped {:.3} at once)",
        1.0 - g_min
    );
    assert!(peak <= ceil + 1e-4, "overshoot: {peak} > {ceil}");
    // a superposition of slightly staggered linear ramps; never a jump
    assert!(
        max_step <= ramp * 2.0,
        "gain stepped by {max_step} (straight ramp {ramp})"
    );
}

#[test]
fn latency_is_what_it_reports() {
    for look in [0.0f32, 2.0, 7.5] {
        let mut dev = Cliplim::new(SR);
        let mut x = vec![0.0f32; 4096];
        x[1000] = 0.1;
        let y = run(
            &mut dev,
            &x,
            &Params {
                ceiling: 0.0,
                lookahead: look,
                ..Params::default()
            },
        );
        let at = y.iter().position(|&v| v != 0.0).unwrap();
        println!(
            "lookahead {look} ms: impulse at +{} (reported {})",
            at - 1000,
            dev.latency_samples(look)
        );
        assert_eq!(at - 1000, dev.latency_samples(look));
        assert_eq!(y[at], 0.1);
    }
}

#[test]
fn release_follows_its_time_constant() {
    // a short loud burst, then quiet tone: gain must recover 63% within ≈ release (+ the box
    // filter's half-window)
    let rel_ms = 50.0f32;
    let look_ms = 2.0f32;
    let mut x = vec![0.1f32; 2000];
    x.extend(vec![1.0f32; 200]);
    x.extend(vec![0.1f32; 20000]);
    let p = Params {
        ceiling: -12.0,
        soft: 0.0,
        preserve: 0.0,
        lookahead: look_ms,
        release: rel_ms,
        mix: 1.0,
    };
    let mut dev = Cliplim::new(SR);
    let y = run(&mut dev, &x, &p);
    let lat = dev.latency_samples(look_ms);
    let g: Vec<f64> = (2200 + lat..x.len()).map(|i| y[i] as f64 / 0.1).collect();
    let g0 = g[0];
    let t63 = g
        .iter()
        .position(|&v| v >= g0 + (1.0 - g0) * (1.0 - (-1f64).exp()))
        .unwrap();
    let want = (rel_ms as f64 / 1000.0 * SR) as usize;
    println!("release: gain {g0:.3} → 63% recovered after {t63} samples (time constant {want})");
    assert!(
        (t63 as f64 - want as f64).abs() < want as f64 * 0.15 + 100.0,
        "t63 {t63} vs {want}"
    );
}

#[test]
fn detail_restore_never_breaks_the_ceiling() {
    // Audit B7: preserve mixes back a high-passed copy of what limiting + clipping removed.
    // It used to be allowed over the ceiling "by design" — drums limited hard came out
    // ~2.5 dB over. Now the restored signal goes through a hard ceiling clip, so the true
    // peak holds for every preserve amount, on transients the limiter works hardest on.
    let n = SR as usize * 2;
    let mut seed = 0x1234_5678u32;
    let mut rnd = || {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        (seed as f64 / u32::MAX as f64) * 2.0 - 1.0
    };
    // kick (pitch-dropping sine) + snare-ish noise burst every 0.25 s, driven ~+8 dBFS
    let mut drums = vec![0.0f32; n];
    let hit = (SR * 0.25) as usize;
    for start in (0..n).step_by(hit) {
        for k in 0..(SR * 0.2) as usize {
            if start + k >= n {
                break;
            }
            let t = k as f64 / SR;
            let env = (-t * 18.0).exp();
            let f = 50.0 + 120.0 * (-t * 30.0).exp();
            let kick = (2.0 * std::f64::consts::PI * f * t).sin() * env;
            let snare = rnd() * (-t * 40.0).exp() * 0.6;
            drums[start + k] += (2.4 * (kick + snare)) as f32;
        }
    }
    let x = lowpass(&drums, 19_500.0); // true-peak meters are specified to 20 kHz
    let mut worst = f64::MIN;
    for preserve in [0.0f32, 0.55, 1.0] {
        for look in [1.5f32, 5.0] {
            let mut dev = Cliplim::new(SR);
            let p = Params {
                ceiling: -1.5,
                preserve,
                lookahead: look,
                ..Params::default()
            };
            let y = run(&mut dev, &x, &p);
            // skip the first hit: it lands on sample 0, before the lookahead has any pre-roll
            let over = db(true_peak(&y[hit / 2..])) - (-1.5);
            println!("preserve {preserve:.2} look {look} ms: true peak {over:+.3} dB vs ceiling");
            worst = worst.max(over);
        }
    }
    println!("worst {worst:.3} dB");
    assert!(worst < 0.1, "true peak over the ceiling by {worst:.3} dB");

    // …and the restore still restores: energy above 2.8 kHz (where it works) rises with
    // preserve, inside the ceiling
    let hf = |y: &[f32]| {
        let h = highpass(y, 2800.0);
        10.0 * (h.iter().map(|&v| (v as f64).powi(2)).sum::<f64>() / h.len() as f64).log10()
    };
    let at = |preserve: f32| {
        let mut dev = Cliplim::new(SR);
        let p = Params {
            ceiling: -1.5,
            preserve,
            lookahead: 1.5,
            ..Params::default()
        };
        hf(&run(&mut dev, &x, &p)[hit / 2..])
    };
    let (h0, h55, h1) = (at(0.0), at(0.55), at(1.0));
    println!(
        "HF (>2.8 kHz) energy: preserve 0 {h0:.2} dB, 0.55 {:+.2} dB, 1 {:+.2} dB",
        h55 - h0,
        h1 - h0
    );
    assert!(
        h55 - h0 > 1.0 && h1 > h55,
        "detail restore no longer adds detail"
    );
}

/// One-pole high-pass (for the detail-restore measurement).
fn highpass(x: &[f32], hz: f64) -> Vec<f32> {
    let a = (-2.0 * std::f64::consts::PI * hz / SR).exp();
    let (mut lp, mut out) = (0.0f64, Vec::with_capacity(x.len()));
    for &v in x {
        lp = (1.0 - a) * v as f64 + a * lp;
        out.push((v as f64 - lp) as f32);
    }
    out
}
