//! `cargo run --release -p ain-centinel --example centinel_bench` — native ×realtime.
use ain_centinel::{Centinel, Params};
use std::time::Instant;

fn main() {
    let sr = 44100.0;
    let n = sr as usize * 20;
    let mut ph = 0.0f64;
    let x: Vec<f32> = (0..n)
        .map(|i| {
            let t = i as f64 / sr;
            let f = 220.0 * 2f64.powf((0.4 * (2.0 * std::f64::consts::PI * 5.5 * t).sin()) / 12.0);
            ph += 2.0 * std::f64::consts::PI * f / sr;
            (0.2 * (ph.sin() + 0.5 * (2.0 * ph).sin() + 0.3 * (3.0 * ph).sin())) as f32
        })
        .collect();
    for (label, formant) in [("pop (preserve 0.85)", 0.85f32), ("preserve 0", 0.0)] {
        let mut d = Centinel::new(sr);
        d.set_key(9.0);
        let p = Params {
            speed: 30.0,
            preserve: formant,
            ..Params::default()
        };
        let (mut l, mut r) = (vec![0.0f32; 128], vec![0.0f32; 128]);
        let t0 = Instant::now();
        for c in x.chunks(128) {
            d.process(c, c, &mut l[..c.len()], Some(&mut r[..c.len()]), &p);
        }
        println!(
            "{label}: {:.0}× realtime",
            20.0 / t0.elapsed().as_secs_f64()
        );
    }
}
