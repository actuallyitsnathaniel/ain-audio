//! Real-time safety tests: no heap allocation in `process`, and no denormal tail.
//! (Output equivalence with the JS processor is the browser null test, `npm run dsp:null`.)

use ain_cliplim::{Cliplim, Params};
use assert_no_alloc::{AllocDisabler, assert_no_alloc};

#[global_allocator]
static A: AllocDisabler = AllocDisabler;

const SR: f64 = 44100.0;
const BLOCK: usize = 128;

/// Deterministic loud test signal: a hot 220 Hz saw with a 3 kHz sine on top, so
/// it clips (ceiling, lookahead GR) and leaves HF detail for `preserve`.
fn signal(n: usize) -> Vec<f32> {
    (0..n)
        .map(|i| {
            let t = i as f64 / SR;
            let saw = 2.0 * ((t * 220.0) % 1.0) - 1.0;
            (1.4 * saw + 0.3 * (2.0 * std::f64::consts::PI * 3000.0 * t).sin()) as f32
        })
        .collect()
}

fn run_blocks(dev: &mut Cliplim, input: &[f32], p: &Params, out_l: &mut [f32], out_r: &mut [f32]) {
    for (c, chunk) in input.chunks(BLOCK).enumerate() {
        let o = c * BLOCK;
        let n = chunk.len();
        assert_no_alloc(|| {
            dev.process(
                chunk,
                chunk,
                &mut out_l[o..o + n],
                Some(&mut out_r[o..o + n]),
                p,
            );
        });
    }
}

#[test]
fn process_never_allocates_across_param_changes() {
    let mut dev = Cliplim::new(SR);
    let input = signal(SR as usize);
    let mut l = vec![0.0; input.len()];
    let mut r = vec![0.0; input.len()];
    let variants = [
        Params::default(),
        Params {
            ceiling: -6.0,
            soft: 0.0,
            lookahead: 0.0,
            ..Params::default()
        },
        Params {
            lookahead: 20.0,
            release: 5.0,
            mix: 0.5,
            ..Params::default()
        },
        Params {
            mix: 0.0,
            ..Params::default()
        },
    ];
    for p in &variants {
        run_blocks(&mut dev, &input, p, &mut l, &mut r);
    }
    dev.on = false;
    run_blocks(&mut dev, &input, &Params::default(), &mut l, &mut r);
    // mono output path (out_r = None)
    assert_no_alloc(|| {
        dev.process(
            &input[..BLOCK],
            &input[..BLOCK],
            &mut l[..BLOCK],
            None,
            &Params::default(),
        )
    });
}

#[test]
fn output_respects_ceiling_with_lookahead_and_no_soft_knee() {
    let mut dev = Cliplim::new(SR);
    let input = signal(SR as usize / 2);
    let p = Params {
        ceiling: -6.0,
        soft: 0.0,
        preserve: 0.0,
        lookahead: 5.0,
        ..Params::default()
    };
    let (mut l, mut r) = (vec![0.0; input.len()], vec![0.0; input.len()]);
    run_blocks(&mut dev, &input, &p, &mut l, &mut r);
    let ceil = 10f32.powf(-6.0 / 20.0);
    let peak = l.iter().chain(&r).fold(0.0f32, |a, &x| a.max(x.abs()));
    assert!(peak <= ceil + 1e-6, "peak {peak} over ceiling {ceil}");
    assert!(
        peak > ceil * 0.9,
        "should be limiting near the ceiling, got {peak}"
    );
}

#[test]
fn latency_is_lookahead_samples() {
    let mut dev = Cliplim::new(SR);
    let p = Params {
        lookahead: 2.0,
        mix: 0.0,
        ..Params::default()
    }; // mix 0: pure delay
    let mut imp = vec![0.0f32; 512];
    imp[0] = 0.5;
    let (mut l, mut r) = (vec![0.0; 512], vec![0.0; 512]);
    run_blocks(&mut dev, &imp, &p, &mut l, &mut r);
    let lat = dev.latency_samples(2.0);
    assert_eq!(lat, 88); // round(44100 * 2 / 1000) = round(88.2)
    assert_eq!(l[lat], 0.5);
    assert!(l.iter().enumerate().all(|(i, &x)| i == lat || x == 0.0));
}

#[test]
fn silence_tail_reaches_exact_zero_state() {
    // Plan 1.5: after the input stops, every recursive state must reach exactly 0
    // (no subnormals → no CPU spike). Without the flush, the 2.8 kHz one-pole decays
    // through the subnormal range for a long time.
    let mut dev = Cliplim::new(SR);
    let p = Params {
        ceiling: -12.0,
        ..Params::default()
    };
    let loud = signal(SR as usize / 4);
    let (mut l, mut r) = (vec![0.0; loud.len()], vec![0.0; loud.len()]);
    run_blocks(&mut dev, &loud, &p, &mut l, &mut r);
    assert_ne!(
        dev.hp_states(),
        (0.0, 0.0),
        "test needs a non-zero state to decay"
    );

    let silence = vec![0.0f32; SR as usize]; // 1 s
    let (mut l, mut r) = (vec![0.0; silence.len()], vec![0.0; silence.len()]);
    run_blocks(&mut dev, &silence, &p, &mut l, &mut r);
    assert_eq!(dev.hp_states(), (0.0, 0.0));
    let tail_max = l[BLOCK * 8..]
        .iter()
        .chain(&r[BLOCK * 8..])
        .fold(0.0f32, |a, &x| a.max(x.abs()));
    assert_eq!(
        tail_max, 0.0,
        "output must be exactly silent once states flush"
    );
    assert!(
        l.iter().chain(&r).all(|x| !x.is_subnormal()),
        "no subnormal output samples"
    );
}

#[test]
fn nan_input_is_sanitized() {
    let mut dev = Cliplim::new(SR);
    let mut x = signal(BLOCK);
    x[5] = f32::NAN;
    let (mut l, mut r) = (vec![0.0; BLOCK], vec![0.0; BLOCK]);
    dev.process(&x, &x, &mut l, Some(&mut r), &Params::default());
    assert!(l.iter().chain(&r).all(|v| v.is_finite()));
}
