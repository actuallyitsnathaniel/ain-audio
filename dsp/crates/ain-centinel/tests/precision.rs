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
        preserve: 0.0,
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
        preserve: 0.85,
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
            preserve: 0.0,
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

/// Vowel /a/ (F1 700, F2 1220, F3 2600 Hz): harmonics of `midi` weighted by a three-resonance
/// envelope, so the formants are fixed whatever the pitch.
fn vowel(secs: f64, midi: f64) -> Vec<f32> {
    let f0 = midi_hz(midi);
    let env = |f: f64| {
        [(700.0, 80.0), (1220.0, 90.0), (2600.0, 120.0)]
            .iter()
            .map(|&(fc, bw): &(f64, f64)| {
                let (a, b) = ((f * f - fc * fc) / (bw * fc), f / fc);
                1.0 / (a * a + b * b).sqrt().max(1e-3)
            })
            .sum::<f64>()
    };
    let nh = (5000.0 / f0) as usize;
    let amps: Vec<f64> = (1..=nh).map(|h| env(h as f64 * f0) / h as f64).collect();
    let norm = 0.3 / amps.iter().sum::<f64>();
    (0..(secs * SR) as usize)
        .map(|i| {
            let t = i as f64 / SR;
            let mut v = 0.0;
            for (h, a) in amps.iter().enumerate() {
                v += a * (2.0 * PI * f0 * (h + 1) as f64 * t + h as f64 * 0.7).sin();
            }
            (v * norm) as f32
        })
        .collect()
}

/// LPC envelope (order 24, Hann, 2048 samples) in dB at `freqs`.
fn envelope_db(x: &[f32], freqs: &[f64]) -> Vec<f64> {
    let n = x.len();
    let w: Vec<f64> = (0..n)
        .map(|i| x[i] as f64 * (0.5 - 0.5 * (2.0 * PI * i as f64 / n as f64).cos()))
        .collect();
    let p = 24;
    let r: Vec<f64> = (0..=p)
        .map(|l| (l..n).map(|i| w[i] * w[i - l]).sum())
        .collect();
    let mut a = vec![0.0; p + 1];
    a[0] = 1.0;
    let mut e = r[0] * (1.0 + 1e-9);
    for m in 1..=p {
        let k = -(r[m] + (1..m).map(|j| a[j] * r[m - j]).sum::<f64>()) / e;
        let prev = a.clone();
        for j in 1..m {
            a[j] = prev[j] + k * prev[m - j];
        }
        a[m] = k;
        e *= 1.0 - k * k;
    }
    freqs
        .iter()
        .map(|&f| {
            let (mut re, mut im) = (0.0, 0.0);
            for (j, aj) in a.iter().enumerate() {
                let ph = -2.0 * PI * f * j as f64 / SR;
                re += aj * ph.cos();
                im += aj * ph.sin();
            }
            -10.0 * (re * re + im * im).log10()
        })
        .collect()
}

/// How far the output's formants moved: the warp α (output envelope(f) ≈ input envelope(f/α))
/// that best matches, 300–3500 Hz, mean-removed dB.
fn formant_warp(x: &[f32], y: &[f32]) -> f64 {
    let grid: Vec<f64> = (0..120)
        .map(|i| 300.0 * (3500.0f64 / 300.0).powf(i as f64 / 119.0))
        .collect();
    let ey = envelope_db(y, &grid);
    let my = ey.iter().sum::<f64>() / ey.len() as f64;
    let (mut best, mut be) = (1.0, f64::MAX);
    // ×0.4–2.5: wide enough for ±12 st formant shifts (was ×0.7–1.45, which a −8 st shift's
    // ×0.63 can't reach)
    for s in 0..=400 {
        let alpha = 0.4 * (2.5f64 / 0.4).powf(s as f64 / 400.0);
        let src: Vec<f64> = grid.iter().map(|f| f / alpha).collect();
        let ex = envelope_db(x, &src);
        let mx = ex.iter().sum::<f64>() / ex.len() as f64;
        let err: f64 = ex
            .iter()
            .zip(&ey)
            .map(|(a, b)| ((a - mx) - (b - my)).powi(2))
            .sum();
        if err < be {
            be = err;
            best = alpha;
        }
    }
    best
}

fn run_vowel(x: &[f32], formant: f32, transpose: f32) -> Vec<f32> {
    let mut d = Centinel::new(SR);
    d.set_key(9.0);
    let p = Params {
        speed: 20.0,
        humanize: 0.0,
        preserve: formant,
        transpose,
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

#[test]
fn formants_stay_put_when_the_pitch_moves() {
    let x = vowel(2.0, 57.0);
    let seg = |v: &[f32]| v[(1.3 * SR) as usize..(1.3 * SR) as usize + 2048].to_vec();
    for tr in [4.0f32, -4.0] {
        let shift = 2f64.powf(tr as f64 / 12.0);
        let off = formant_warp(&seg(&x), &seg(&run_vowel(&x, 0.0, tr)));
        let on = formant_warp(&seg(&x), &seg(&run_vowel(&x, 1.0, tr)));
        println!(
            "transpose {tr:+}: formants moved ×{off:.3} with Formant 0 (pitch ×{shift:.3}), ×{on:.3} with Formant 1"
        );
        assert!((on - 1.0).abs() < 0.015, "{on}");
        assert!((off - shift).abs() < 0.02, "{off}");
    }
}

#[test]
fn formant_filter_is_transparent_when_nothing_moves() {
    // an in-tune vowel: no shift, so Formant 1 must leave it exactly as Formant 0 does (the gate
    // stays shut; when open at rate 1 the lattice pair is an identity — unit test in lib.rs)
    let x = vowel(1.5, 57.0);
    let (on, off) = (run_vowel(&x, 1.0, 0.0), run_vowel(&x, 0.0, 0.0));
    let s = (0.5 * SR) as usize;
    let (mut err, mut sig) = (0.0f64, 0.0f64);
    for k in s..x.len() - 256 {
        err += (on[k] as f64 - off[k] as f64).powi(2);
        sig += (off[k] as f64).powi(2);
    }
    let db = 10.0 * (err / sig).max(1e-30).log10();
    println!("in-tune vowel: Formant 1 vs Formant 0 differ by {db:.1} dB");
    assert!(db < -100.0, "{db}");
}

// ── Auto-Tune Pro 11 behaviour (fitted to its renders; docs/CENTINEL-vs-SOURCES.md g7d) ──

fn run_with(x: &[f32], p: &Params) -> Vec<f32> {
    let mut d = Centinel::new(SR);
    d.set_key(9.0); // A major
    let (mut l, mut r) = (vec![0.0; x.len()], vec![0.0; x.len()]);
    for c in 0..x.len() / 128 {
        let o = c * 128;
        d.process(
            &x[o..o + 128],
            &x[o..o + 128],
            &mut l[o..o + 128],
            Some(&mut r[o..o + 128]),
            p,
        );
    }
    l
}

/// Amplitude (cents) of the 5.5 Hz component of a pitch track (10 ms hop), least squares.
fn vib_depth(c: &[f64]) -> f64 {
    let w = 2.0 * PI * 5.5 * 0.01;
    let (mut ss, mut sc, mut cc, mut ys, mut yc) = (0.0, 0.0, 0.0, 0.0, 0.0);
    let mean = c.iter().sum::<f64>() / c.len() as f64;
    for (i, &v) in c.iter().enumerate() {
        let (s, k) = ((w * i as f64).sin(), (w * i as f64).cos());
        ss += s * s;
        sc += s * k;
        cc += k * k;
        ys += (v - mean) * s;
        yc += (v - mean) * k;
    }
    let det = ss * cc - sc * sc;
    let (a, b) = ((ys * cc - yc * sc) / det, (yc * ss - ys * sc) / det);
    (a * a + b * b).sqrt()
}

#[test]
fn vibrato_passes_as_through_pro11s_retune_filter() {
    // C#4 in tune with 5.5 Hz ±40¢ vibrato. Pro 11's Retune is a one-pole on the correction,
    // τ = 1.68 × Retune Speed, so the vibrato left is |jωτ / (1 + jωτ)| of what was sung.
    let x = tone(3.0, |t| 61.0 + 0.4 * (2.0 * PI * 5.5 * t).sin());
    let sung = vib_depth(&track(&x, 61.0, 1.0, 2.8));
    // (Retune 0 leaves ~7%: the period is measured over a window, so it lags a fast vibrato a little.)
    for (speed, lo, hi) in [(0.0f32, 0.0, 0.10), (20.0, 0.70, 0.82), (50.0, 0.90, 0.99)] {
        let y = run_with(
            &x,
            &Params {
                speed,
                humanize: 0.0,
                preserve: 0.0,
                ..Params::default()
            },
        );
        let left = vib_depth(&track(&y, 61.0, 1.0, 2.8)) / sung;
        let wt = 2.0 * PI * 5.5 * 1.68 * speed as f64 / 1000.0;
        println!(
            "Retune {speed}: vibrato left ×{left:.3} (one-pole model ×{:.3})",
            wt / (1.0 + wt * wt).sqrt()
        );
        assert!(left > lo && left < hi, "{left}");
    }
}

#[test]
fn flex_window_matches_pro11() {
    // a held note 30¢ sharp: Flex 20 corrects it fully, 50 leaves about 11¢ (Pro 11: +11),
    // 100 leaves it alone
    let x = tone(2.0, |_| 61.3);
    for (flex, lo, hi) in [(20.0f32, -1.0, 1.0), (50.0, 7.0, 14.0), (100.0, 29.0, 31.0)] {
        let y = run_with(
            &x,
            &Params {
                speed: 20.0,
                flex,
                humanize: 0.0,
                preserve: 0.0,
                ..Params::default()
            },
        );
        let c = track(&y, 61.0, 1.2, 1.9);
        let left = c.iter().sum::<f64>() / c.len() as f64;
        println!("Flex {flex}: a +30¢ note comes out {left:+.1}¢");
        assert!(left > lo && left < hi, "{left}");
    }
}

#[test]
fn natural_vibrato_matches_pro11() {
    // Pro 11 at Retune 20 (C#4 ±25 ¢ and ±40 ¢): +12 deepens the vibrato ×2.11 over 0, −12 only
    // to ×0.92 — the knob is lopsided
    let x = tone(3.0, |t| 61.0 + 0.4 * (2.0 * PI * 5.5 * t).sin());
    let depth = |nv: f32| {
        let y = run_with(
            &x,
            &Params {
                speed: 20.0,
                vibrato: nv,
                humanize: 0.0,
                preserve: 0.0,
                ..Params::default()
            },
        );
        vib_depth(&track(&y, 61.0, 1.0, 2.8))
    };
    let (minus, zero, plus) = (depth(-12.0), depth(0.0), depth(12.0));
    println!(
        "Natural Vibrato −12 / 0 / +12: {minus:.1} / {zero:.1} / {plus:.1}¢ (×{:.2} / ×{:.2}; Pro 11 ×0.92 / ×2.11)",
        minus / zero,
        plus / zero
    );
    assert!((minus / zero - 0.92).abs() < 0.05, "{}", minus / zero);
    assert!((plus / zero - 2.11).abs() < 0.15, "{}", plus / zero);
}

#[test]
fn detune_moves_the_tuning_grid() {
    // A3 +30¢ in A major: at A = 446.2 Hz (+24.2¢) it lands on A3 +24.2¢; at 433 Hz (−27.8¢)
    // on A3 −27.8¢
    let x = tone(2.0, |_| 57.3);
    for detune in [446.2f32, 433.0] {
        let want = 1200.0 * (detune as f64 / 440.0).log2();
        let y = run_with(
            &x,
            &Params {
                speed: 20.0,
                detune,
                humanize: 0.0,
                preserve: 0.0,
                ..Params::default()
            },
        );
        let c = track(&y, 57.0, 1.2, 1.9);
        let mean = c.iter().sum::<f64>() / c.len() as f64;
        println!("Detune {detune} Hz: A3+30¢ lands at {mean:+.2}¢ (grid {want:+.2}¢)");
        assert!((mean - want).abs() < 0.6, "{mean} vs {want}");
    }
}

/// The [`vowel`] /a/ with its pitch following `pitch(t)` (MIDI).
fn vowel_moving(secs: f64, pitch: impl Fn(f64) -> f64) -> Vec<f32> {
    let env = |f: f64| {
        [(700.0, 80.0), (1220.0, 90.0), (2600.0, 120.0)]
            .iter()
            .map(|&(fc, bw): &(f64, f64)| {
                let (a, b) = ((f * f - fc * fc) / (bw * fc), f / fc);
                1.0 / (a * a + b * b).sqrt().max(1e-3)
            })
            .sum::<f64>()
    };
    let mut ph = 0.0f64;
    (0..(secs * SR) as usize)
        .map(|i| {
            let f0 = midi_hz(pitch(i as f64 / SR));
            ph += 2.0 * PI * f0 / SR;
            let nh = (5000.0 / f0) as usize;
            let (mut v, mut norm) = (0.0, 0.0);
            for h in 1..=nh {
                let a = env(h as f64 * f0) / h as f64;
                norm += a;
                v += a * (h as f64 * ph + (h - 1) as f64 * 0.7).sin();
            }
            (0.3 * v / norm) as f32
        })
        .collect()
}

#[test]
fn formant_shift_holds_through_vibrato() {
    // The formant shift moves formants whether or not preserve is engaged: with vibrato the
    // preserve gate opens and closes, and the shift must not come and go with it (that flicker
    // sounded like a phaser). Preserve 0 here: the shift alone. +6 st → ×√2.
    let x = vowel_moving(2.5, |t| 57.0 + 0.4 * (2.0 * PI * 5.5 * t).sin());
    let y = run_with(
        &x,
        &Params {
            speed: 20.0,
            preserve: 0.0,
            formant: 6.0,
            humanize: 0.0,
            ..Params::default()
        },
    );
    let ks: Vec<f64> = (0..14)
        .map(|i| {
            let s = ((0.9 + 0.1 * i as f64) * SR) as usize;
            formant_warp(&x[s..s + 2048], &y[s..s + 2048])
        })
        .collect();
    let want = 2f64.powf(0.5);
    let m = ks.iter().sum::<f64>() / ks.len() as f64;
    let lo = ks.iter().cloned().fold(f64::MAX, f64::min);
    println!("formant +6 st under vibrato: ×{m:.3} (want ×{want:.3}), lowest slice ×{lo:.3}");
    assert!((m - want).abs() < 0.1, "mean {m}");
    assert!(lo > 1.3, "a slice fell back toward ×1: {lo}");
}

/// The [`vowel`] /a/ with harmonics up to 20 kHz (a real voice's band): a downward formant
/// shift reads envelope from up to twice as high, and a 5 kHz-limited vowel has nothing there for
/// the measurement to match.
fn vowel_full(secs: f64, midi: f64) -> Vec<f32> {
    let env = |f: f64| {
        [
            (700.0, 80.0),
            (1220.0, 90.0),
            (2600.0, 120.0),
            (3500.0, 200.0),
            (4500.0, 300.0),
        ]
        .iter()
        .map(|&(fc, bw): &(f64, f64)| {
            let (a, b) = ((f * f - fc * fc) / (bw * fc), f / fc);
            1.0 / (a * a + b * b).sqrt().max(1e-3)
        })
        .sum::<f64>()
    };
    let f0 = midi_hz(midi);
    let nh = (20000.0 / f0) as usize;
    let amps: Vec<f64> = (1..=nh).map(|h| env(h as f64 * f0) / h as f64).collect();
    let norm: f64 = amps.iter().sum();
    (0..(secs * SR) as usize)
        .map(|i| {
            let t = i as f64 / SR;
            let v: f64 = amps
                .iter()
                .enumerate()
                .map(|(h, a)| a * (2.0 * PI * (h + 1) as f64 * f0 * t + h as f64 * 0.7).sin())
                .sum();
            (0.3 * v / norm) as f32
        })
        .collect()
}

#[test]
fn formant_shift_scales_formants() {
    // in-tune /a/ (full band) with Preserve 1: the shift moves formants by 2^(st/12) — +6 st
    // ×1.414 and −8 st ×0.630 (about where Pro 11's Throat 50 and 180 land on a real vocal), and
    // −12 st ×0.5 within 15 % of the move. (+12 isn't asserted: ×2 reads past this metric's
    // grid; on a real vocal it measures ×1.87.)
    let x = vowel_full(2.0, 57.0);
    let seg = |v: &[f32]| v[(1.3 * SR) as usize..(1.3 * SR) as usize + 2048].to_vec();
    for (st, tol) in [(6.0f32, 0.05), (-8.0, 0.05), (-12.0, 0.15)] {
        let want = 2f64.powf(st as f64 / 12.0);
        let y = run_with(
            &x,
            &Params {
                speed: 20.0,
                preserve: 1.0,
                formant: st,
                humanize: 0.0,
                ..Params::default()
            },
        );
        let k = formant_warp(&seg(&x), &seg(&y));
        let reach = k.ln() / want.ln();
        println!(
            "formant {st:+} st: formants ×{k:.3} (want ×{want:.3}, {:.0} % of the move)",
            100.0 * reach
        );
        assert!((reach - 1.0).abs() < tol, "{k} vs {want}");
    }
}

/// Run with params, also returning the splice delay (ms) after each voiced block.
fn run_delays(x: &[f32], p: &Params) -> (Vec<f32>, Vec<f64>) {
    let mut d = Centinel::new(SR);
    d.set_key(9.0); // A major
    let (mut l, mut r) = (vec![0.0; x.len()], vec![0.0; x.len()]);
    let mut ms = vec![];
    for c in 0..x.len() / 128 {
        let o = c * 128;
        d.process(
            &x[o..o + 128],
            &x[o..o + 128],
            &mut l[o..o + 128],
            Some(&mut r[o..o + 128]),
            p,
        );
        // skip the first second: the centre settles from N2 on the first detected pitch
        let (dl, voiced) = d.splice_delay_now();
        if voiced && o as f64 > SR {
            ms.push(dl / SR * 1000.0);
        }
    }
    (l, ms)
}

fn median(v: &[f64]) -> f64 {
    let mut s = v.to_vec();
    s.sort_by(|a, b| a.partial_cmp(b).unwrap());
    s[s.len() / 2]
}

#[test]
fn low_latency_cuts_the_delay_and_still_lands() {
    // A3 +30¢ held → A3. Low Latency centres the splice on 1 period + 8 samples
    // (A3: 200.5 + 8 ≈ 209 samples, 4.7 ms; the band is 1.25 periods wide) instead of N2 (1024, 23.2 ms).
    let x = tone(2.0, |_| 57.3);
    for (ll, lo_ms, hi_ms) in [(0.0f32, 20.0, 27.0), (1.0, 3.0, 7.0)] {
        let p = Params {
            speed: 20.0,
            humanize: 0.0,
            preserve: 0.0,
            low_latency: ll,
            ..Params::default()
        };
        let (y, ms) = run_delays(&x, &p);
        let c = track(&y, 57.0, 1.2, 2.0);
        let mean = c.iter().sum::<f64>() / c.len() as f64;
        let worst = c.iter().fold(0.0f64, |a, v| a.max((v - mean).abs()));
        let med = median(&ms);
        println!(
            "low latency {ll}: delay median {med:.1} ms; A3 mean {mean:+.3}¢, worst dev {worst:.3}¢"
        );
        assert!(med > lo_ms && med < hi_ms, "delay {med} ms");
        assert!(mean.abs() < 0.5, "{mean}");
        assert!(worst < 1.0, "{worst}");
    }
}

#[test]
fn low_latency_trades_some_vibrato_correction() {
    // Low Latency can't look READ_LOOK ahead: the pitch it reads is ~7 ms older than the audio,
    // so at Retune 20 a 5.5 Hz vibrato is corrected less than in normal mode (×0.71 left). The
    // documented trade (Pro 11's Low Latency is less accurate too): still corrected, by less.
    // (Extrapolating along the pitch velocity matched the amplitude but tracked normal mode's
    // pitch curve worse on real phrases, so it isn't used.)
    let x = tone(3.0, |t| 61.0 + 0.4 * (2.0 * PI * 5.5 * t).sin());
    let sung = vib_depth(&track(&x, 61.0, 1.0, 2.8));
    let left = |ll: f32| {
        let p = Params {
            speed: 20.0,
            humanize: 0.0,
            preserve: 0.0,
            low_latency: ll,
            ..Params::default()
        };
        vib_depth(&track(&run_with(&x, &p), 61.0, 1.0, 2.8)) / sung
    };
    let (n, l) = (left(0.0), left(1.0));
    println!("vibrato left at Retune 20: normal ×{n:.3}, low latency ×{l:.3}");
    assert!(n > 0.70 && n < 0.82, "normal {n}");
    assert!(l > 0.85 && l < 0.95, "low latency {l}");
}

#[test]
fn low_latency_transitions_never_swing_the_wrong_way() {
    // as transitions_never_swing_the_wrong_way, in Low Latency
    let x = tone(2.0, |t| {
        let u = ((t - 1.0) / 0.04).clamp(0.0, 1.0);
        57.25 + u * (58.75 - 57.25)
    });
    let p = Params {
        speed: 20.0,
        low_latency: 1.0,
        ..Params::default()
    };
    let c = track(&run_with(&x, &p), 57.0, 0.8, 1.4);
    let (lo, hi) = c
        .iter()
        .fold((f64::MAX, f64::MIN), |(a, b), &v| (a.min(v), b.max(v)));
    println!("low latency A3→B3: output spans {lo:+.1}¢ … {hi:+.1}¢ around A3 (B3 = +200¢)");
    assert!(lo > -15.0, "dipped below A3: {lo}");
    assert!(hi < 215.0, "overshot B3: {hi}");
}

#[test]
fn preserve_holds_through_vibrato() {
    // Real singing never holds still: with vibrato the retune keeps moving, and preserve used to
    // wait for it to settle, so the gate sat shut and a Transpose's formant move leaked through
    // (35–60 % on real phrases). Preserve must hold the formants in every slice.
    let x = vowel_moving(2.5, |t| 57.0 + 0.4 * (2.0 * PI * 5.5 * t).sin());
    for tr in [4.0f32, -4.0] {
        let y = run_with(
            &x,
            &Params {
                speed: 20.0,
                preserve: 1.0,
                transpose: tr,
                humanize: 0.0,
                ..Params::default()
            },
        );
        let ks: Vec<f64> = (0..14)
            .map(|i| {
                let s = ((0.9 + 0.1 * i as f64) * SR) as usize;
                formant_warp(&x[s..s + 2048], &y[s + 1024..s + 3072])
            })
            .collect();
        let worst = ks.iter().fold(0.0f64, |a, k| a.max((k - 1.0).abs()));
        let m = ks.iter().sum::<f64>() / ks.len() as f64;
        println!(
            "transpose {tr:+} under vibrato, preserve 100 %: formants ×{m:.3}, worst slice off by {worst:.3}"
        );
        assert!(worst < 0.04, "a slice let the shift through: {ks:?}");
    }
}

fn run_bypass(x: &[f32], bypass: &[f64]) -> Vec<f32> {
    let mut d = Centinel::new(SR);
    d.set_key(9.0); // A major
    d.set_bypass_pcs(bypass);
    let p = Params {
        speed: 20.0,
        humanize: 0.0,
        preserve: 0.0,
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

fn mean_c(c: &[f64]) -> f64 {
    c.iter().sum::<f64>() / c.len() as f64
}

#[test]
fn bypassed_notes_pass_through_uncorrected() {
    // A major. Bypass the root: A3 +30¢ stays +30¢ — and C#4 −20¢ still lands on C#4.
    let y = run_bypass(&tone(2.0, |_| 57.3), &[0.0]);
    let m = mean_c(&track(&y, 57.3, 1.2, 2.0));
    println!("A bypassed: A3+30¢ comes out {m:+.2}¢ from where it was sung");
    assert!(m.abs() < 0.5, "{m}");
    let y = run_bypass(&tone(2.0, |_| 60.8), &[0.0]);
    let m = mean_c(&track(&y, 61.0, 1.2, 2.0));
    println!("A bypassed: C#4−20¢ lands at {m:+.2}¢");
    assert!(m.abs() < 0.5, "{m}");

    // A bypassed note off the scale is a pass-through target of its own: A#3 −20¢ would snap
    // to A3 (80¢ away, the nearest scale note); with A# bypassed it's left where it was sung
    let y = run_bypass(&tone(2.0, |_| 57.8), &[]);
    let m = mean_c(&track(&y, 57.0, 1.2, 2.0));
    println!("no bypass: A#3−20¢ lands at {m:+.2}¢ from A3");
    assert!(m.abs() < 1.0, "{m}"); // control: it would be pulled the full 80¢
    let y = run_bypass(&tone(2.0, |_| 57.8), &[1.0]);
    let m = mean_c(&track(&y, 57.8, 1.2, 2.0));
    println!("A# bypassed: A#3−20¢ comes out {m:+.2}¢ from where it was sung");
    assert!(m.abs() < 0.5, "{m}");
}

#[test]
fn leaving_a_bypassed_note_lands_the_next_one() {
    // A3 +30¢ (bypassed) for 1 s, a 60 ms glide, then C#4 −20¢: the second note is corrected
    // as if Bypass weren't there, and the first never got pulled toward it
    let pitch = |t: f64| {
        if t < 1.0 {
            57.3
        } else if t < 1.06 {
            57.3 + (60.8 - 57.3) * (t - 1.0) / 0.06
        } else {
            60.8
        }
    };
    let y = run_bypass(&tone(2.4, pitch), &[0.0]);
    let first = mean_c(&track(&y, 57.3, 0.4, 0.95));
    let second = track(&y, 61.0, 1.6, 2.3);
    let (m, worst) = (
        mean_c(&second),
        second.iter().fold(0.0f64, |a, v| a.max(v.abs())),
    );
    println!("bypassed A3 {first:+.2}¢ as sung; then C#4 at {m:+.2}¢ (worst {worst:.2}¢)");
    assert!(first.abs() < 0.5, "{first}");
    assert!(m.abs() < 0.5 && worst < 1.5, "{m} {worst}");
}

/// A fundamental-heavy /u/ (F1 just above f0 at A3) following `pitch(t)` (MIDI).
fn vowel_u_moving(secs: f64, pitch: impl Fn(f64) -> f64) -> Vec<f32> {
    let env = |f: f64| {
        [(330.0, 60.0), (900.0, 80.0), (2400.0, 120.0)]
            .iter()
            .map(|&(fc, bw): &(f64, f64)| {
                let (a, b) = ((f * f - fc * fc) / (bw * fc), f / fc);
                1.0 / (a * a + b * b).sqrt().max(1e-3)
            })
            .sum::<f64>()
    };
    let mut ph = 0.0f64;
    (0..(secs * SR) as usize)
        .map(|i| {
            let f0 = midi_hz(pitch(i as f64 / SR));
            ph += 2.0 * PI * f0 / SR;
            let nh = (5000.0 / f0) as usize;
            let (mut v, mut norm) = (0.0, 0.0);
            for h in 1..=nh {
                let a = env(h as f64 * f0) / h as f64;
                norm += a;
                v += a * (h as f64 * ph + (h - 1) as f64 * 0.7).sin();
            }
            (0.3 * v / norm) as f32
        })
        .collect()
}

/// Energy (dB) from 60 Hz to `lo` Hz relative to the band `[lo, hi]` (the fundamental's).
fn sub_f0_db(x: &[f32], lo: f64, hi: f64) -> f64 {
    let n = x.len();
    let (mut sub, mut h1) = (0.0, 0.0);
    let mut f = 40.0;
    while f < hi {
        let (mut re, mut im) = (0.0, 0.0);
        for (i, &v) in x.iter().enumerate() {
            let w = 0.5 - 0.5 * (2.0 * PI * i as f64 / n as f64).cos();
            let a = 2.0 * PI * f * i as f64 / SR;
            re += w * v as f64 * a.cos();
            im += w * v as f64 * a.sin();
        }
        let p = re * re + im * im;
        if f < lo {
            if f >= 60.0 {
                sub += p;
            }
        } else {
            h1 += p;
        }
        f += 5.0;
    }
    10.0 * (sub / h1).log10()
}

#[test]
fn formant_moves_add_no_mud_under_the_fundamental() {
    // A formant move makes the whiten and shape fits differ, so any fit-to-fit wobble in their
    // combined gain at H1 sprays it into the band under f0 (a same-envelope pair cancels
    // exactly, which is why only formant moves did it). Fit every 256 samples with a 2 ms
    // glide, a real vocal got +12…16 dB under f0 at ±8 st (Pro 11: −0.5 dB). A
    // fundamental-heavy /u/ with vibrato, preserve on: the band under f0 stays well below H1
    // (the 2 ms glide: −21 dB mean, −15 dB worst).
    let x = vowel_u_moving(2.5, |t| 57.0 + 0.4 * (2.0 * PI * 5.5 * t).sin());
    let (lo, hi) = (0.8 * midi_hz(56.6), 1.25 * midi_hz(57.4));
    for st in [-8.0f32, 8.0] {
        let y = run_with(
            &x,
            &Params {
                speed: 20.0,
                preserve: 1.0,
                formant: st,
                humanize: 0.0,
                ..Params::default()
            },
        );
        let lv: Vec<f64> = (0..10)
            .map(|i| {
                let s = ((1.0 + 0.13 * i as f64) * SR) as usize;
                sub_f0_db(&y[s..s + 4096], lo, hi)
            })
            .collect();
        let m = lv.iter().sum::<f64>() / lv.len() as f64;
        let worst = lv.iter().cloned().fold(f64::MIN, f64::max);
        println!("formant {st:+} st: under f0 {m:+.1} dB re H1 (worst {worst:+.1} dB; input −53)");
        assert!(m < -28.0 && worst < -22.0, "{m} {worst}");
    }
}
