//! Precision specs against the math (ADR-0003). `cargo test --release -p ain-impartialer
//! --test precision -- --nocapture` prints the measurements.

use ain_impartialer::{Impartialer, Mode, Params, Quality, Scale};
use std::f64::consts::PI;

const SR: f64 = 44100.0;
const BLOCK: usize = 128;

fn run(dev: &mut Impartialer, l: &[f32], r: &[f32], p: &Params) -> (Vec<f32>, Vec<f32>) {
    let (mut ol, mut or) = (vec![0.0; l.len()], vec![0.0; l.len()]);
    for (c, (bl, br)) in l.chunks(BLOCK).zip(r.chunks(BLOCK)).enumerate() {
        let o = c * BLOCK;
        let n = bl.len();
        dev.process(bl, br, &mut ol[o..o + n], Some(&mut or[o..o + n]), p);
    }
    (ol, or)
}

fn dev(q: Quality, mode: Mode) -> Impartialer {
    let mut d = Impartialer::new(SR, q);
    d.set_key(0);
    d.set_scale(Scale::Major);
    d.set_mode(mode);
    d
}

fn tones(n: usize, parts: &[(f64, f64)]) -> Vec<f32> {
    (0..n)
        .map(|i| {
            let t = i as f64 / SR;
            parts
                .iter()
                .map(|&(f, a)| a * (2.0 * PI * f * t + f).sin())
                .sum::<f64>() as f32
        })
        .collect()
}

fn midi_hz(m: f64) -> f64 {
    440.0 * 2f64.powf((m - 69.0) / 12.0)
}

fn cents(a: f64, b: f64) -> f64 {
    1200.0 * (a / b).log2()
}

/// Blackman-Harris (4-term, −92 dB sidelobes) DTFT magnitude at `f`, as the amplitude of a
/// sinusoid there.
fn amp_at(x: &[f32], f: f64) -> f64 {
    let n = x.len();
    let (mut re, mut im, mut ws) = (0.0, 0.0, 0.0);
    let w0 = 2.0 * PI * f / SR;
    for (i, &v) in x.iter().enumerate() {
        let ph = 2.0 * PI * i as f64 / n as f64;
        let w =
            0.35875 - 0.48829 * ph.cos() + 0.14128 * (2.0 * ph).cos() - 0.01168 * (3.0 * ph).cos();
        let a = w0 * i as f64;
        re += w * v as f64 * a.cos();
        im -= w * v as f64 * a.sin();
        ws += w;
    }
    2.0 * (re * re + im * im).sqrt() / ws
}

/// Frequency of the strongest sinusoid in [lo, hi] (golden-section on the DTFT magnitude).
fn freq_in(x: &[f32], lo: f64, hi: f64) -> f64 {
    // coarse scan then golden section
    let steps = 400;
    let (mut best, mut bv) = (lo, 0.0);
    for s in 0..=steps {
        let f = lo + (hi - lo) * s as f64 / steps as f64;
        let v = amp_at(x, f);
        if v > bv {
            bv = v;
            best = f;
        }
    }
    let d = (hi - lo) / steps as f64;
    let (mut a, mut b) = (best - d, best + d);
    let g = 0.618_033_988_75;
    for _ in 0..60 {
        let c = b - g * (b - a);
        let e = a + g * (b - a);
        if amp_at(x, c) > amp_at(x, e) {
            b = e;
        } else {
            a = c;
        }
    }
    0.5 * (a + b)
}

/// Strongest sinusoid in `x` outside ±`guard` Hz of every frequency in `keep`, relative (dB).
fn worst_spur_db(x: &[f32], keep: &[f64], guard: f64, reference: f64) -> f64 {
    let mut worst = 0.0f64;
    let mut f = 30.0;
    while f < 8000.0 {
        if keep.iter().all(|&k| (f - k).abs() > guard) {
            worst = worst.max(amp_at(x, f));
        }
        f += 2.0;
    }
    20.0 * (worst / reference).log10()
}

/// Steady-state analysis slice: skip the latency + warm-up, keep a whole number of frames.
fn tail(x: &[f32]) -> &[f32] {
    &x[x.len() / 2..]
}

#[test]
fn in_key_material_is_transparent() {
    for q in [Quality::Low, Quality::High] {
        for mode in [Mode::Snap, Mode::Off] {
            let mut d = dev(q, mode);
            let lat = d.latency_samples();
            let parts = [
                (midi_hz(72.0), 0.3),
                (midi_hz(76.0), 0.2),
                (midi_hz(79.0), 0.15),
                (midi_hz(83.0), 0.1),
            ];
            let x = tones(SR as usize * 2, &parts);
            let y = tones(SR as usize * 2, &[(midi_hz(74.0), 0.1)]);
            let r: Vec<f32> = x.iter().zip(&y).map(|(a, b)| a * 0.5 + b).collect();
            let p = Params {
                strength: 1.0,
                ..Params::default()
            };
            let (ol, or) = run(&mut d, &x, &r, &p);
            let mut err = 0.0f64;
            for i in SR as usize..x.len() {
                err = err.max((ol[i] as f64 - x[i - lat] as f64).abs());
                err = err.max((or[i] as f64 - r[i - lat] as f64).abs());
            }
            let db = 20.0 * err.max(1e-30).log10();
            println!("transparent {q:?} {mode:?}: max err {db:.1} dBFS");
            assert!(db < -100.0, "{q:?} {mode:?}: {db:.1} dB");
        }
    }
}

#[test]
fn out_of_key_tone_lands_exactly_on_its_degree() {
    for q in [Quality::Low, Quality::High] {
        // C#5 +20 cents in C major → D5
        let src = midi_hz(73.2);
        let want = midi_hz(74.0);
        let mut d = dev(q, Mode::Snap);
        let x = tones(SR as usize * 3, &[(src, 0.5)]);
        let p = Params {
            strength: 1.0,
            ..Params::default()
        };
        let (ol, _) = run(&mut d, &x, &x, &p);
        let t = tail(&ol);
        let f = freq_in(t, want - 20.0, want + 20.0);
        let c = cents(f, want);
        let lvl = 20.0 * (amp_at(t, f) / 0.5).log10();
        let leak = 20.0 * (amp_at(t, src) / 0.5).log10();
        let spur = worst_spur_db(t, &[want], 40.0, 0.5);
        println!(
            "tone {q:?}: {c:+.4} cents, level {lvl:+.3} dB, leak {leak:.1} dBc, spur {spur:.1} dBc"
        );
        assert!(c.abs() < 0.01, "{c}");
        assert!(lvl.abs() < 0.02, "{lvl}");
        assert!(leak < -100.0, "{leak}");
        assert!(spur < -70.0, "{spur}");
    }
}

#[test]
fn transpose_is_exact() {
    for semis in [7.0f32, -5.0, 12.0] {
        let mut d = dev(Quality::Low, Mode::Off);
        let x = tones(SR as usize * 3, &[(440.0, 0.5)]);
        let p = Params {
            strength: 1.0,
            transpose: semis,
            ..Params::default()
        };
        let (ol, _) = run(&mut d, &x, &x, &p);
        let t = tail(&ol);
        let want = 440.0 * 2f64.powf(semis as f64 / 12.0);
        let f = freq_in(t, want - 20.0, want + 20.0);
        let c = cents(f, want);
        let lvl = 20.0 * (amp_at(t, f) / 0.5).log10();
        let spur = worst_spur_db(t, &[want], 40.0, 0.5);
        println!("transpose {semis:+}: {c:+.4} cents, level {lvl:+.3} dB, spur {spur:.1} dBc");
        assert!(c.abs() < 0.01 && lvl.abs() < 0.02 && spur < -65.0);
    }
}

#[test]
fn harmonic_group_moves_together() {
    // G#3 + 30 cents (out of C major) → A3; eight harmonics at 1/n
    let f0 = midi_hz(56.3);
    let want0 = midi_hz(57.0);
    let parts: Vec<(f64, f64)> = (1..=8).map(|n| (f0 * n as f64, 0.4 / n as f64)).collect();
    let mut d = dev(Quality::Low, Mode::Snap);
    let x = tones(SR as usize * 3, &parts);
    let p = Params {
        strength: 1.0,
        ..Params::default()
    };
    let (ol, _) = run(&mut d, &x, &x, &p);
    let t = tail(&ol);
    let mut tr = [0.0; 4];
    let nt = d.tracks_hz(&mut tr);
    println!("tracks: {:?}", &tr[..nt]);
    let mut worst = 0.0f64;
    for n in 1..=8 {
        let w = want0 * n as f64;
        let f = freq_in(t, w - 8.0, w + 8.0);
        let c = cents(f, w);
        let leak = 20.0 * (amp_at(t, f0 * n as f64) / (0.4 / n as f64)).log10();
        let lvl = 20.0 * (amp_at(t, f) / (0.4 / n as f64)).log10();
        println!("  n={n}: {c:+.4} cents, level {lvl:+.3} dB, leak {leak:.1} dBc");
        worst = worst.max(c.abs());
        assert!(leak < -85.0, "n={n} leak {leak}");
        assert!(lvl.abs() < 0.03, "n={n} level {lvl}");
    }
    assert!(worst < 0.01, "{worst}");
}

#[test]
fn stereo_image_is_preserved() {
    let mut d = dev(Quality::Low, Mode::Snap);
    let x = tones(
        SR as usize * 2,
        &[
            (midi_hz(73.3), 0.4),
            (midi_hz(78.4), 0.2),
            (midi_hz(64.0), 0.2),
        ],
    );
    let r: Vec<f32> = x.iter().map(|v| v * 0.5).collect();
    let p = Params {
        strength: 1.0,
        ..Params::default()
    };
    let (ol, or) = run(&mut d, &x, &r, &p);
    let mut err = 0.0f64;
    for i in 0..ol.len() {
        err = err.max((or[i] as f64 - 0.5 * ol[i] as f64).abs());
    }
    let db = 20.0 * err.max(1e-30).log10();
    println!("stereo: R − L/2 max {db:.1} dBFS");
    assert!(db < -120.0, "{db}");
}

#[test]
fn sub_bass_locks_and_is_always_wet() {
    // G#1 + 30 cents → A1 (55 Hz), with a 2nd harmonic; strength 0 (the sub is wet anyway)
    let f0 = midi_hz(32.3);
    let want = midi_hz(33.0);
    for (q, strength, two) in [
        (Quality::High, 0.0f32, true),
        (Quality::High, 1.0, true),
        (Quality::High, 0.0, false),
        (Quality::Low, 0.0, true),
    ] {
        let mut d = dev(q, Mode::Snap);
        let parts: &[(f64, f64)] = if two {
            &[(f0, 0.5), (2.0 * f0, 0.15)]
        } else {
            &[(f0, 0.5)]
        };
        let x = tones(SR as usize * 8, parts);
        let p = Params {
            strength,
            ..Params::default()
        };
        let (ol, _) = run(&mut d, &x, &x, &p);
        let t = tail(&ol);
        let f = freq_in(t, want - 4.0, want + 4.0);
        let c = cents(f, want);
        let lvl = 20.0 * (amp_at(t, f) / 0.5).log10();
        let leak = 20.0 * (amp_at(t, f0) / 0.5).log10();
        println!(
            "sub {q:?} s={strength} h2={two}: {c:+.4} cents, level {lvl:+.3} dB, leak {leak:.1} dBc"
        );
        assert!(c.abs() < 0.01, "{c}");
        assert!(lvl.abs() < 0.02, "{lvl}");
        assert!(leak < -60.0, "{leak}");
    }
}

#[test]
fn strength_zero_is_dry_above_the_sub() {
    // out-of-key and in-key content above 100 Hz; strength 0 → the delayed input, exactly
    let mut d = dev(Quality::Low, Mode::Snap);
    let lat = d.latency_samples();
    let x = tones(
        SR as usize * 2,
        &[
            (midi_hz(61.3), 0.3),
            (midi_hz(64.0), 0.2),
            (midi_hz(78.4), 0.1),
        ],
    );
    let p = Params {
        strength: 0.0,
        ..Params::default()
    };
    let (ol, _) = run(&mut d, &x, &x, &p);
    let err = (SR as usize..x.len())
        .map(|i| (ol[i] as f64 - x[i - lat] as f64).abs())
        .fold(0.0, f64::max);
    let db = 20.0 * err.max(1e-30).log10();
    println!("strength 0: max err {db:.1} dBFS");
    // the sub band is wet at any strength and its residual is dropped: what's left of these
    // tones' window leakage below 100 Hz goes with it
    assert!(db < -90.0, "{db}");
}

#[test]
fn remap_pulls_in_key_by_band_amount() {
    // E5 + 20 cents (in key): snap leaves it, remap at mid = 1 lands on E5, mid = 0.5 halfway
    let src = midi_hz(76.2);
    for (mode, mid, want_c) in [
        (Mode::Snap, 1.0f32, 20.0),
        (Mode::Remap, 1.0, 0.0),
        (Mode::Remap, 0.5, 10.0),
    ] {
        let mut d = dev(Quality::Low, mode);
        let x = tones(SR as usize * 3, &[(src, 0.5)]);
        let p = Params {
            strength: 1.0,
            band_mid: mid,
            hits: 0.0,
            ..Params::default()
        };
        let (ol, _) = run(&mut d, &x, &x, &p);
        let t = tail(&ol);
        let e5 = midi_hz(76.0);
        let f = freq_in(t, e5 - 20.0, e5 + 20.0);
        let c = cents(f, e5);
        println!("remap {mode:?} mid={mid}: {c:+.4} cents (want {want_c:+})");
        assert!((c - want_c).abs() < 0.01, "{c}");
    }
}

#[test]
fn locked_note_holds_through_vibrato_at_the_midpoint() {
    // C#5 dead centre (equidistant from C and D) with ±40-cent vibrato: the lock must pick one
    // degree and stay there — a steady output tone, no flips
    let n = SR as usize * 4;
    let x: Vec<f32> = {
        let mut ph = 0.0f64;
        (0..n)
            .map(|i| {
                let t = i as f64 / SR;
                let f = midi_hz(73.0 + 0.4 * (2.0 * PI * 5.0 * t).sin());
                ph += 2.0 * PI * f / SR;
                (0.5 * ph.sin()) as f32
            })
            .collect()
    };
    let mut d = dev(Quality::Low, Mode::Snap);
    let p = Params {
        strength: 1.0,
        ..Params::default()
    };
    let (ol, _) = run(&mut d, &x, &x, &p);
    let t = tail(&ol);
    let (c5, d5) = (midi_hz(72.0), midi_hz(74.0));
    let (ac, ad) = (amp_at(t, c5), amp_at(t, d5));
    let (hi, lo, f_hi) = if ac > ad { (ac, ad, c5) } else { (ad, ac, d5) };
    let f = freq_in(t, f_hi - 10.0, f_hi + 10.0);
    let other = 20.0 * (lo / hi).log10();
    // output power vs input: the lock flattens the vibrato (the residual FM is the frame rate's
    // limit, so the line itself is not full-scale), but no energy is lost
    let pw = |v: &[f32]| {
        10.0 * (v.iter().map(|&s| s as f64 * s as f64).sum::<f64>() / v.len() as f64).log10()
    };
    let lvl = pw(t) - pw(tail(&x));
    println!(
        "vibrato lock: {:+.4} cents on {f_hi:.2} Hz, power {lvl:+.3} dB, other degree {other:.1} dB",
        cents(f, f_hi)
    );
    assert!(cents(f, f_hi).abs() < 0.05);
    assert!(other < -60.0, "{other}");
    assert!(lvl.abs() < 0.5, "{lvl}");
}

#[test]
fn residual_is_texture_only() {
    // in-key tone + quiet noise: residual 1 keeps the noise, residual 0 removes it (the tone stays)
    let n = SR as usize * 3;
    let mut seed = 0x9e37_79b9_7f4a_7c15u64;
    let noise: Vec<f32> = (0..n)
        .map(|_| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            ((seed >> 11) as f64 / (1u64 << 53) as f64 * 2.0 - 1.0) as f32 * 0.003
        })
        .collect();
    let tone = tones(n, &[(midi_hz(76.0), 0.5)]);
    let x: Vec<f32> = tone.iter().zip(&noise).map(|(a, b)| a + b).collect();
    let mut out = [0.0f64; 2];
    for (i, res) in [1.0f32, 0.0].into_iter().enumerate() {
        let mut d = dev(Quality::Low, Mode::Snap);
        let lat = d.latency_samples();
        let p = Params {
            strength: 1.0,
            residual: res,
            ..Params::default()
        };
        let (ol, _) = run(&mut d, &x, &x, &p);
        // power of (output − delayed tone) = what's left of the noise
        let e: f64 = (n / 2..n)
            .map(|k| {
                let v = ol[k] as f64 - tone[k - lat] as f64;
                v * v
            })
            .sum();
        out[i] = 10.0 * (e / (n / 2) as f64).log10();
        let tl = 20.0 * (amp_at(tail(&ol), midi_hz(76.0)) / 0.5).log10();
        println!(
            "residual {res}: noise left {:.1} dBFS, tone {tl:+.3} dB",
            out[i]
        );
        assert!(tl.abs() < 0.02);
    }
    let noise_db =
        10.0 * (noise.iter().map(|&v| v as f64 * v as f64).sum::<f64>() / n as f64).log10();
    println!("noise in: {noise_db:.1} dBFS");
    assert!(
        (out[0] - noise_db).abs() < 0.5,
        "residual 1 keeps the noise"
    );
    assert!(out[1] < noise_db - 15.0, "residual 0 removes most of it");
}

#[test]
fn polyphonic_notes_land_independently() {
    // two out-of-key harmonic tones + one in-key, High quality
    let notes = [(56.3f64, 57.0f64), (61.2, 62.0), (64.0, 64.0)];
    let mut parts = vec![];
    for &(m, _) in &notes {
        for h in 1..=5 {
            parts.push((midi_hz(m) * h as f64, 0.15 / h as f64));
        }
    }
    let mut d = dev(Quality::High, Mode::Snap);
    let x = tones(SR as usize * 4, &parts);
    let p = Params {
        strength: 1.0,
        ..Params::default()
    };
    let (ol, _) = run(&mut d, &x, &x, &p);
    let t = tail(&ol);
    let mut tr = [0.0; 4];
    let nt = d.tracks_hz(&mut tr);
    println!("poly tracks: {:?}", &tr[..nt]);
    for &(m, want) in &notes {
        for h in 1..=2 {
            let w = midi_hz(want) * h as f64;
            // skip partials that land on another note's partial (they sum; A3's 3rd harmonic is
            // 0.7 Hz from E4's 2nd)
            let crowded = notes
                .iter()
                .filter(|&&(_, o)| o != want)
                .any(|&(_, o)| (1..=5).any(|j| (midi_hz(o) * j as f64 - w).abs() < 5.0));
            if crowded {
                continue;
            }
            let f = freq_in(t, w - 3.0, w + 3.0);
            let lvl = 20.0 * (amp_at(t, f) / (0.15 / h as f64)).log10();
            let leak = if m != want {
                20.0 * (amp_at(t, midi_hz(m) * h as f64) / (0.15 / h as f64)).log10()
            } else {
                f64::NEG_INFINITY
            };
            println!(
                "  {m} → {want} h{h}: {:+.4} cents, level {lvl:+.3} dB, leak {leak:.1} dBc",
                cents(f, w)
            );
            assert!(cents(f, w).abs() < 0.05);
            assert!(lvl.abs() < 0.1, "{lvl}");
            // a region carries its neighbours' window leakage (Hann sidelobes): an unmoved
            // note's region holds ≈ −50 dBc of a moved partial ~8 bins away, at its old pitch
            assert!(leak < -45.0, "{leak}");
        }
    }
}
