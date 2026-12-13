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
