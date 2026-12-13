//! Real-time safety + behaviour tests. Precision against the math: `tests/precision.rs`.

use ain_impartialer::{Impartialer, Mode, Params, Quality, Scale};
use assert_no_alloc::{AllocDisabler, assert_no_alloc};

#[global_allocator]
static A: AllocDisabler = AllocDisabler;

const SR: f64 = 48000.0;
const BLOCK: usize = 128;

fn noise(n: usize, amp: f32, mut seed: u64) -> Vec<f32> {
    (0..n)
        .map(|_| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            ((seed >> 11) as f64 / (1u64 << 53) as f64 * 2.0 - 1.0) as f32 * amp
        })
        .collect()
}

fn music(n: usize) -> Vec<f32> {
    // out-of-key + in-key harmonic tones, a gliding bass, and noise bursts
    let nz = noise(n, 0.2, 7);
    (0..n)
        .map(|i| {
            let t = i as f64 / SR;
            let mut v = 0.0;
            for (f, a) in [(277.0, 0.2), (329.6, 0.15), (466.2, 0.1)] {
                for h in 1..=6 {
                    v += a / h as f64 * (2.0 * std::f64::consts::PI * f * h as f64 * t).sin();
                }
            }
            let fb = 52.0 + 8.0 * (0.5 * t).sin();
            v += 0.3 * (2.0 * std::f64::consts::PI * fb * t).sin();
            let burst = if (t * 4.0).fract() < 0.05 {
                nz[i] as f64
            } else {
                0.0
            };
            (v + burst) as f32
        })
        .collect()
}

/// Kick sweeps + noise snares (the golden "drums" signal): fast chirps near DC.
fn drums(n: usize) -> Vec<f32> {
    let step = (SR * 0.25) as usize;
    let mut seed = 12345u32;
    let mut x = vec![0.0f32; n];
    let mut k = 0;
    while k * step < n {
        let o = k * step;
        for j in 0..(SR * 0.2) as usize {
            if o + j >= n {
                break;
            }
            let t = j as f64 / SR;
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let v = if k % 2 == 0 {
                0.8 * (-t * 18.0).exp()
                    * (2.0 * std::f64::consts::PI * (45.0 + 120.0 * (-t * 35.0).exp()) * t).sin()
            } else {
                0.45 * (-t * 30.0).exp() * (seed as f64 / 4294967296.0 * 2.0 - 1.0)
            };
            x[o + j] += v as f32;
        }
        k += 1;
    }
    x
}

fn run(
    dev: &mut Impartialer,
    l: &[f32],
    r: &[f32],
    p: &Params,
    stereo: bool,
) -> (Vec<f32>, Vec<f32>) {
    let (mut ol, mut or) = (vec![0.0; l.len()], vec![0.0; l.len()]);
    for (c, (bl, br)) in l.chunks(BLOCK).zip(r.chunks(BLOCK)).enumerate() {
        let o = c * BLOCK;
        let n = bl.len();
        let (a, b) = (&mut ol[o..o + n], &mut or[o..o + n]);
        assert_no_alloc(|| dev.process(bl, br, a, if stereo { Some(b) } else { None }, p));
    }
    (ol, or)
}

#[test]
fn process_never_allocates_across_quality_modes_params_viz() {
    let mut x = music(SR as usize);
    x.extend(drums(SR as usize * 2));
    let r = noise(x.len(), 0.3, 3);
    for q in [Quality::Low, Quality::High] {
        let mut d = Impartialer::new(SR, q);
        d.viz = true;
        for (mode, scale) in [
            (Mode::Snap, Scale::Major),
            (Mode::Remap, Scale::Minor),
            (Mode::Off, Scale::Dorian),
        ] {
            d.set_mode(mode);
            d.set_scale(scale);
            d.set_key(3);
            for p in [
                Params::default(),
                Params {
                    transpose: 7.0,
                    residual: 0.3,
                    floor: 0.0,
                    strength: 1.0,
                    ..Params::default()
                },
                Params {
                    transpose: -12.0,
                    hits: 1.0,
                    band_hi: 1.0,
                    strength: 0.2,
                    ..Params::default()
                },
            ] {
                let (ol, or) = run(&mut d, &x, &r, &p, true);
                assert!(ol.iter().chain(&or).all(|v| v.is_finite()));
            }
            assert_no_alloc(|| d.set_on(false));
            run(&mut d, &x, &r, &Params::default(), true);
            assert_no_alloc(|| d.set_on(true));
        }
        assert!(d.viz_seq() > 0);
    }
}

#[test]
fn output_is_bounded_on_dense_material() {
    // full-scale noise, floor 0 (every local maximum "pitched"), big transpose: nothing blows up
    let x = noise(SR as usize * 2, 0.9, 11);
    for q in [Quality::Low, Quality::High] {
        let mut d = Impartialer::new(SR, q);
        for p in [
            Params {
                floor: 0.0,
                strength: 1.0,
                ..Params::default()
            },
            Params {
                floor: 0.0,
                strength: 1.0,
                transpose: 12.0,
                ..Params::default()
            },
        ] {
            let (ol, _) = run(&mut d, &x, &x, &p, true);
            let rms = |v: &[f32]| {
                (v.iter().map(|&s| s as f64 * s as f64).sum::<f64>() / v.len() as f64).sqrt()
            };
            let ratio = 20.0 * (rms(&ol[x.len() / 2..]) / rms(&x)).log10();
            println!(
                "{q:?} transpose {}: output {ratio:+.2} dB vs input",
                p.transpose
            );
            // an octave up pushes the top half of white noise past Nyquist (−3 dB) and every
            // "peak" moves to a scale degree; bounded, never louder
            assert!(ratio > -8.0 && ratio < 1.0, "{ratio}");
            assert!(ol.iter().all(|v| v.abs() < 4.0));
        }
    }
}

#[test]
fn bypass_is_the_exact_dry_delay() {
    let x = music(SR as usize);
    let mut d = Impartialer::new(SR, Quality::Low);
    d.set_on(false);
    let lat = d.latency_samples();
    let (ol, _) = run(&mut d, &x, &x, &Params::default(), true);
    for i in 0..x.len() {
        let want = if i >= lat { x[i - lat] } else { 0.0 };
        assert_eq!(ol[i], want);
    }
}

#[test]
fn silence_in_silence_out_and_tails_go_to_zero() {
    let mut x = music(SR as usize);
    x.extend(std::iter::repeat_n(0.0, SR as usize));
    let mut d = Impartialer::new(SR, Quality::High);
    let p = Params {
        transpose: 3.0,
        strength: 1.0,
        ..Params::default()
    };
    let (ol, or) = run(&mut d, &x, &x, &p, true);
    let tail = &ol[ol.len() - SR as usize / 4..];
    assert!(
        tail.iter()
            .chain(&or[or.len() - SR as usize / 4..])
            .all(|&v| v == 0.0)
    );
}

#[test]
fn mono_output_matches_stereo_left_for_identical_inputs() {
    let x = music(SR as usize);
    let p = Params {
        strength: 1.0,
        ..Params::default()
    };
    let mut a = Impartialer::new(SR, Quality::Low);
    let mut b = Impartialer::new(SR, Quality::Low);
    let (mono, _) = run(&mut a, &x, &x, &p, false);
    let (st, _) = run(&mut b, &x, &x, &p, true);
    assert_eq!(mono, st);
}

#[test]
fn non_finite_and_huge_input_is_sanitized() {
    let mut x = music(SR as usize / 2);
    for i in (0..x.len()).step_by(997) {
        x[i] = [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, 3e38][i % 4];
    }
    let mut d = Impartialer::new(SR, Quality::Low);
    let (ol, or) = run(&mut d, &x, &x, &Params::default(), true);
    assert!(ol.iter().chain(&or).all(|v| v.is_finite()));
}

#[test]
fn latency_is_the_fft_size() {
    assert_eq!(Impartialer::new(SR, Quality::Low).latency_samples(), 2048);
    assert_eq!(Impartialer::new(SR, Quality::High).latency_samples(), 4096);
}
