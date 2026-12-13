//! Accuracy specs on test tones with a known right answer. Vocal-material scoring against the
//! Auto-Tune reference lives in scripts/centinel-score.mjs (`wet vs goal pitch`).

use ain_centinel::{Centinel, Params};
use std::f64::consts::PI;

const SR: f64 = 44100.0;

fn midi_hz(m: f64) -> f64 {
    440.0 * 2f64.powf((m - 69.0) / 12.0)
}

/// Harmonic tone following `pitch(t)` (MIDI).
fn tone(secs: f64, pitch: impl Fn(f64) -> f64) -> Vec<f32> {
    let mut ph = 0.0;
    (0..(secs * SR) as usize)
        .map(|i| {
            ph += 2.0 * PI * midi_hz(pitch(i as f64 / SR)) / SR;
            (0.25 * (ph.sin() + 0.5 * (2.0 * ph).sin() + 0.33 * (3.0 * ph).sin())) as f32
        })
        .collect()
}

fn run(x: &[f32], speed: f32) -> Vec<f32> {
    let mut d = Centinel::new(SR);
    d.set_key(9.0); // A major
    let p = Params {
        speed,
        humanize: 0.0,
        formant: 0.0,
        ..Params::default()
    };
    let (mut l, mut r) = (vec![0.0; x.len()], vec![0.0; x.len()]);
    for c in 0..x.len() / 128 {
        let o = c * 128;
        d.process(
            &x[o..o + 128],
            &x[o..o + 128],
            &mut l[o..o + 128],
            Some(&mut r[o..o + 128]),
            &p,
        );
    }
    l
}

/// Frequency of the strongest component within ±`span` Hz of `f` (Hann-windowed DTFT, golden
/// section).
fn freq_near(x: &[f32], f: f64, span: f64) -> f64 {
    let n = x.len();
    let amp = |fr: f64| {
        let (mut re, mut im) = (0.0, 0.0);
        for (i, &v) in x.iter().enumerate() {
            let w = 0.5 - 0.5 * (2.0 * PI * i as f64 / n as f64).cos();
            let a = 2.0 * PI * fr * i as f64 / SR;
            re += w * v as f64 * a.cos();
            im += w * v as f64 * a.sin();
        }
        re * re + im * im
    };
    let (mut best, mut bv) = (f, 0.0);
    for s in 0..=40 {
        let fr = f - span + 2.0 * span * s as f64 / 40.0;
        let v = amp(fr);
        if v > bv {
            bv = v;
            best = fr;
        }
    }
    let (mut a, mut b) = (best - span / 20.0, best + span / 20.0);
    for _ in 0..40 {
        let c = b - 0.618034 * (b - a);
        let e = a + 0.618034 * (b - a);
        if amp(c) > amp(e) {
            b = e;
        } else {
            a = c;
        }
    }
    0.5 * (a + b)
}

/// Output pitch (cents vs `want`) in 30 ms windows every 10 ms over `[t0, t1)`.
fn track(y: &[f32], want: f64, t0: f64, t1: f64) -> Vec<f64> {
    let (w, hop) = ((0.03 * SR) as usize, (0.01 * SR) as usize);
    let tgt = midi_hz(want);
    let mut out = vec![];
    let mut s = (t0 * SR) as usize;
    while s + w <= (t1 * SR) as usize {
        out.push(1200.0 * (freq_near(&y[s..s + w], tgt, 30.0) / tgt).log2());
        s += hop;
    }
    out
}

#[test]
fn out_of_tune_notes_land_on_pitch() {
    // A3 +30¢ → A3, C#4 −20¢ → C#4 (A major), pop speed and robot
    for (src, want) in [(57.3, 57.0), (60.8, 61.0)] {
        for speed in [20.0, 0.0] {
            let y = run(&tone(2.0, |_| src), speed);
            let c = track(&y, want, 1.2, 2.0);
            let mean = c.iter().sum::<f64>() / c.len() as f64;
            let worst = c.iter().fold(0.0f64, |a, v| a.max((v - mean).abs()));
            println!("{src} → {want} @ {speed} ms: mean {mean:+.3}¢, worst dev {worst:.3}¢");
            assert!(mean.abs() < 0.5, "{mean}");
            assert!(worst < 1.0, "{worst}");
        }
    }
}

#[test]
fn transitions_never_swing_the_wrong_way() {
    // A3 +25¢ held, a 40 ms glide up to B3 −25¢, held. Correct output stays between A3 and B3;
    // the JS applied the newest input's period to 23 ms-old audio and dipped below A3 first.
    let x = tone(2.0, |t| {
        let u = ((t - 1.0) / 0.04).clamp(0.0, 1.0);
        57.25 + u * (58.75 - 57.25)
    });
    let y = run(&x, 20.0);
    let c = track(&y, 57.0, 0.8, 1.4);
    let (lo, hi) = c
        .iter()
        .fold((f64::MAX, f64::MIN), |(a, b), &v| (a.min(v), b.max(v)));
    println!("A3→B3 transition: output spans {lo:+.1}¢ … {hi:+.1}¢ around A3 (B3 = +200¢)");
    assert!(lo > -15.0, "dipped below A3: {lo}");
    assert!(hi < 215.0, "overshot B3: {hi}");
}

/// Vowel (A3 +30¢) – "s" (high-passed noise, vowel off) – vowel.
fn vowel_s_vowel() -> (Vec<f32>, usize, usize) {
    let v = tone(2.0, |_| 57.3);
    let (s0, s1) = ((0.8 * SR) as usize, (1.1 * SR) as usize);
    let mut seed = 0x9e3779b97f4a7c15u64;
    let (mut hp, mut prev) = (0.0f64, 0.0f64);
    let x = v
        .iter()
        .enumerate()
        .map(|(i, &s)| {
            if (s0..s1).contains(&i) {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                let w = (seed as f64 / u64::MAX as f64) * 2.0 - 1.0;
                hp = 0.6 * (hp + w - prev);
                prev = w;
                (0.12 * hp) as f32
            } else {
                s
            }
        })
        .collect();
    (x, s0, s1)
}

#[test]
fn consonants_pass_through_untouched() {
    let (x, s0, s1) = vowel_s_vowel();
    let mut d = Centinel::new(SR);
    d.set_key(9.0);
    let p = Params {
        speed: 20.0,
        humanize: 0.18,
        formant: 0.85,
        ..Params::default()
    };
    let (mut l, mut r) = (vec![0.0; x.len()], vec![0.0; x.len()]);
    for c in 0..x.len() / 128 {
        let o = c * 128;
        d.process(
            &x[o..o + 128],
            &x[o..o + 128],
            &mut l[o..o + 128],
            Some(&mut r[o..o + 128]),
            &p,
        );
    }
    // the middle of the "s", 1024 samples at a time: the output should be the input, delayed
    let w = 1024;
    let mut worst = 1.0f64;
    let mut s = s0 + 2048;
    while s + w + 2048 < s1 + 1024 {
        let a = &x[s..s + w];
        let best = (600..1500)
            .map(|lag| {
                let b = &l[s + lag..s + lag + w];
                let (mut ab, mut aa, mut bb) = (0.0, 0.0, 0.0);
                for k in 0..w {
                    ab += a[k] as f64 * b[k] as f64;
                    aa += (a[k] as f64).powi(2);
                    bb += (b[k] as f64).powi(2);
                }
                ab / (aa * bb).sqrt().max(1e-12)
            })
            .fold(0.0, f64::max);
        if std::env::var("PDBG").is_ok() {
            println!("win {:.3}s best {best:.3}", s as f64 / SR);
        }
        worst = worst.min(best);
        s += 512;
    }
    println!("\"s\" passthrough: worst correlation with the input {worst:.4}");
    assert!(worst > 0.99, "{worst}");
}

#[test]
fn vowel_after_a_consonant_lands_without_a_wobble() {
    let (x, _, s1) = vowel_s_vowel();
    let y = run(&x, 20.0);
    // from 60 ms after the vowel comes back: no stray retune, straight onto A3
    let t0 = s1 as f64 / SR + 0.06;
    let c = track(&y, 57.0, t0, t0 + 0.5);
    let worst = c.iter().fold(0.0f64, |a, v| a.max(v.abs()));
    println!("vowel after \"s\": worst {worst:.1}¢ from A3");
    assert!(worst < 35.0, "{worst}");
}

#[test]
fn transpose_shifts_the_corrected_note() {
    // A3 +30¢, transpose +5 and −7 → D4 and D3, still in tune
    for (tr, want) in [(5.0f32, 62.0), (-7.0, 50.0)] {
        let x = tone(2.0, |_| 57.3);
        let mut d = Centinel::new(SR);
        d.set_key(9.0);
        let p = Params {
            speed: 20.0,
            humanize: 0.0,
            formant: 0.0,
            transpose: tr,
            ..Params::default()
        };
        let (mut l, mut r) = (vec![0.0; x.len()], vec![0.0; x.len()]);
        for c in 0..x.len() / 128 {
            let o = c * 128;
            d.process(
                &x[o..o + 128],
                &x[o..o + 128],
                &mut l[o..o + 128],
                Some(&mut r[o..o + 128]),
                &p,
            );
        }
        let c = track(&l, want, 1.2, 2.0);
        let mean = c.iter().sum::<f64>() / c.len() as f64;
        println!("transpose {tr:+}: mean {mean:+.2}¢ from {want}");
        assert!(mean.abs() < 2.0, "{mean}");
    }
}
