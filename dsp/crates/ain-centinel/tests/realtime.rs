//! Real-time safety. Fidelity to the JS: `scripts/centinel-lockstep.mjs` (bit-exact).

use ain_centinel::{Centinel, InputType, Params, Scale};
use assert_no_alloc::{AllocDisabler, assert_no_alloc};

#[global_allocator]
static A: AllocDisabler = AllocDisabler;

const SR: f64 = 44100.0;

fn melody(n: usize) -> Vec<f32> {
    let notes = [57.0, 59.3, 61.6, 64.4, 0.0, 69.0, 45.5, 73.1];
    let mut ph = 0.0f64;
    (0..n)
        .map(|i| {
            let t = i as f64 / SR;
            let m = notes[(t / 0.3) as usize % notes.len()];
            if m == 0.0 {
                return 0.0;
            }
            let f = 440.0
                * 2f64.powf((m - 69.0 + 0.3 * (2.0 * std::f64::consts::PI * 5.0 * t).sin()) / 12.0);
            ph += 2.0 * std::f64::consts::PI * f / SR;
            (0.3 * (ph.sin() + 0.4 * (2.0 * ph).sin())) as f32
        })
        .collect()
}

fn run(d: &mut Centinel, x: &[f32], p: &Params) -> Vec<f32> {
    let (mut l, mut r) = (vec![0.0; x.len()], vec![0.0; x.len()]);
    for (c, chunk) in x.chunks(128).enumerate() {
        let o = c * 128;
        let n = chunk.len();
        let (a, b) = (&mut l[o..o + n], &mut r[o..o + n]);
        assert_no_alloc(|| d.process(chunk, chunk, a, Some(b), p));
    }
    l
}

#[test]
fn process_and_config_never_allocate() {
    let x = melody(SR as usize * 3);
    let mut d = Centinel::new(SR);
    for p in [
        Params {
            speed: 30.0,
            formant: 0.85,
            ..Params::default()
        },
        Params {
            speed: 0.0,
            humanize: 0.8,
            vibrato: -0.7,
            ..Params::default()
        },
        Params {
            speed: 200.0,
            flex: 60.0,
            transpose: -5.0,
            tracking: 0.2,
            mix: 0.4,
            ..Params::default()
        },
    ] {
        let y = run(&mut d, &x, &p);
        assert!(y.iter().all(|v| v.is_finite()));
        assert_no_alloc(|| {
            d.set_scale(Scale::Custom);
            d.set_custom_pcs(&[0.0, 3.0, 7.0]);
            d.set_midi_follow(true);
            d.set_midi_notes(&[60.0, 67.0]);
            d.set_input_type(InputType::LowMale);
            d.set_key(7.0);
            d.set_on(false);
            d.set_on(true);
            d.reset();
        });
    }
}

#[test]
fn bypass_and_silence_are_exact() {
    let mut x = melody(SR as usize);
    let mut d = Centinel::new(SR);
    d.set_on(false);
    let y = run(&mut d, &x, &Params::default());
    for i in 1024..x.len() {
        assert_eq!(y[i], x[i - 1024]);
    }
    x.iter_mut().for_each(|v| *v = 0.0);
    let mut d = Centinel::new(SR);
    let y = run(&mut d, &x, &Params::default());
    assert!(y.iter().all(|&v| v == 0.0));
}

#[test]
fn nan_input_is_sanitized() {
    let mut x = melody(SR as usize);
    for i in (0..x.len()).step_by(777) {
        x[i] = f32::NAN;
    }
    let mut d = Centinel::new(SR);
    let y = run(
        &mut d,
        &x,
        &Params {
            formant: 1.0,
            ..Params::default()
        },
    );
    assert!(y.iter().all(|v| v.is_finite()));
}
