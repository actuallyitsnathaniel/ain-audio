//! Real-time safety + behaviour tests. (Output equivalence with the JS processor is the
//! browser null test, `npm run dsp:null`.)

use ain_speccomp::{Curve, Params, Quality, Speccomp};
use assert_no_alloc::{AllocDisabler, assert_no_alloc};

#[global_allocator]
static A: AllocDisabler = AllocDisabler;

const SR: f64 = 44100.0;
const BLOCK: usize = 128;

fn sine(n: usize, hz: f64, amp: f64) -> Vec<f32> {
    (0..n)
        .map(|i| (amp * (2.0 * std::f64::consts::PI * hz * i as f64 / SR).sin()) as f32)
        .collect()
}

fn run(dev: &mut Speccomp, x: &[f32], p: &Params) -> (Vec<f32>, Vec<f32>) {
    let (mut l, mut r) = (vec![0.0; x.len()], vec![0.0; x.len()]);
    for (c, chunk) in x.chunks(BLOCK).enumerate() {
        let o = c * BLOCK;
        let n = chunk.len();
        assert_no_alloc(|| dev.process(chunk, chunk, &mut l[o..o + n], Some(&mut r[o..o + n]), p));
    }
    (l, r)
}

fn rms_db(x: &[f32]) -> f64 {
    let ms = x.iter().map(|&v| v as f64 * v as f64).sum::<f64>() / x.len() as f64;
    10.0 * ms.max(1e-30).log10()
}

fn curves() -> Vec<Curve> {
    vec![
        Curve {
            on: true,
            freq: 1000.0,
            q: 1.0,
            threshold: -40.0,
            range: 18.0,
            ratio: 8.0,
        },
        Curve {
            on: false,
            freq: 200.0,
            q: 2.0,
            threshold: -50.0,
            range: 6.0,
            ratio: 2.0,
        },
        // JS `||` fallbacks: q/ratio/range NaN (undefined) → 1 / global / 12
        Curve {
            on: true,
            freq: 4000.0,
            q: f64::NAN,
            threshold: -30.0,
            range: f64::NAN,
            ratio: 0.0,
        },
    ]
}

#[test]
fn process_never_allocates_across_quality_params_curves_viz() {
    for q in [Quality::Low, Quality::High] {
        let mut dev = Speccomp::new(SR, q);
        let x = sine(SR as usize, 440.0, 0.5);
        run(&mut dev, &x, &Params::default());
        dev.set_curves(&curves());
        dev.viz = true;
        run(
            &mut dev,
            &x,
            &Params {
                focus: 1.0,
                tilt: 0.7,
                knee: 0.0,
                makeup: 6.0,
                ..Params::default()
            },
        );
        run(
            &mut dev,
            &x,
            &Params {
                focus: 0.0,
                mix: 0.5,
                ..Params::default()
            },
        );
        dev.on = false; // identity + measure_env_only path
        run(&mut dev, &x, &Params::default());
        // mono output
        let mut mono = vec![0.0; BLOCK];
        assert_no_alloc(|| {
            dev.process(
                &x[..BLOCK],
                &x[..BLOCK],
                &mut mono,
                None,
                &Params::default(),
            )
        });
    }
}

#[test]
fn below_threshold_is_transparent_after_latency() {
    // no gain change (sine 13.5 dB under a 0 dB threshold) → the STFT/OLA path alone must
    // reconstruct at unity (hop/Σw², audit A7). Ratio is clamped to ≥ 1.01, so a signal *over*
    // threshold would still be reduced slightly; this isolates the reconstruction.
    for q in [Quality::Low, Quality::High] {
        let mut dev = Speccomp::new(SR, q);
        let x = sine(SR as usize, 440.0, 0.3);
        let (l, _) = run(
            &mut dev,
            &x,
            &Params {
                threshold: 0.0,
                ratio: 1.0,
                knee: 0.0,
                ..Params::default()
            },
        );
        let lat = dev.latency_samples();
        let tail = &l[lat * 3..];
        let src = &x[lat * 3 - lat..x.len() - lat];
        let err = tail
            .iter()
            .zip(src)
            .map(|(a, b)| (a - b).abs())
            .fold(0.0f32, f32::max);
        assert!(err < 1e-5, "{q:?}: max |out − delayed in| = {err}");
    }
}

#[test]
fn compresses_above_threshold_and_not_below() {
    let p = Params {
        threshold: -24.0,
        ratio: 4.0,
        knee: 0.0,
        ..Params::default()
    };
    let mut loud = Speccomp::new(SR, Quality::Low);
    let (l, _) = run(&mut loud, &sine(SR as usize, 440.0, 0.3), &p); // −13.5 dBFS
    let out = rms_db(&l[SR as usize / 2..]);
    // 10.5 dB over → 3/4 removed ≈ −7.9 dB → about −21.4 dBFS (measured −21.2 in #41)
    assert!((-22.5..-20.0).contains(&out), "loud sine out {out:.2} dB");

    let mut quiet = Speccomp::new(SR, Quality::Low);
    let (l, _) = run(&mut quiet, &sine(SR as usize, 440.0, 0.03), &p); // −33.5 dBFS
    let out = rms_db(&l[SR as usize / 2..]);
    assert!(
        (out - -33.5).abs() < 0.3,
        "quiet sine should pass untouched, got {out:.2} dB"
    );
}

#[test]
fn dynamic_node_pulls_its_region_down() {
    let p = Params {
        threshold: 0.0,
        ratio: 4.0,
        knee: 0.0,
        ..Params::default()
    }; // global: off
    let x = sine(SR as usize, 1000.0, 0.3);
    let mut plain = Speccomp::new(SR, Quality::Low);
    let (a, _) = run(&mut plain, &x, &p);
    let mut node = Speccomp::new(SR, Quality::Low);
    node.set_curves(&curves());
    let (b, _) = run(&mut node, &x, &p);
    let (da, db) = (rms_db(&a[SR as usize / 2..]), rms_db(&b[SR as usize / 2..]));
    assert!(
        db < da - 6.0,
        "node at 1 kHz should compress a 1 kHz sine: {da:.1} → {db:.1} dB"
    );
}

#[test]
fn viz_updates_every_third_frame_with_current_band_count() {
    let mut dev = Speccomp::new(SR, Quality::Low);
    dev.viz = true;
    let x = sine(2048 + 512 * 6, 440.0, 0.3); // first frame + 6 hops = 7 frames
    run(
        &mut dev,
        &x,
        &Params {
            focus: 1.0,
            ..Params::default()
        },
    );
    assert_eq!(dev.viz_seq(), 3); // frames 1, 4, 7
    assert_eq!(dev.viz_len(), 48);
    assert!(dev.viz_env()[..48].iter().any(|&v| v > 0.0));
}

#[test]
fn silence_tail_reaches_exact_zero() {
    let mut dev = Speccomp::new(SR, Quality::Low);
    run(
        &mut dev,
        &sine(SR as usize / 2, 440.0, 0.5),
        &Params::default(),
    );
    let (l, r) = run(&mut dev, &vec![0.0; SR as usize * 2], &Params::default());
    // after the FIFOs flush (2 frames), output must be exactly zero and never subnormal
    let tail = 4096 * 2;
    assert!(
        l[tail..].iter().chain(&r[tail..]).all(|&v| v == 0.0),
        "non-zero tail"
    );
    assert!(l.iter().chain(&r).all(|v| !v.is_subnormal()));
}
