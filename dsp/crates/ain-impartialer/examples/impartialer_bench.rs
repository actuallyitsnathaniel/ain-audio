//! Native ×realtime: `cargo run --release -p ain-impartialer --example impartialer_bench`.
use ain_impartialer::{Impartialer, Mode, Params, Quality};
use std::time::Instant;

fn main() {
    let sr = 48000.0;
    let n = sr as usize * 20;
    let x: Vec<f32> = (0..n)
        .map(|i| {
            let t = i as f64 / sr;
            let mut v = 0.0;
            for (f, a) in [(277.0, 0.2), (329.6, 0.15), (466.2, 0.1), (55.0, 0.3)] {
                for h in 1..=8 {
                    v += a / h as f64 * (2.0 * std::f64::consts::PI * f * h as f64 * t).sin();
                }
            }
            v as f32
        })
        .collect();
    for (q, mode, tr, label) in [
        (Quality::Low, Mode::Snap, 0.0, "low snap"),
        (Quality::Low, Mode::Snap, 5.0, "low snap +5"),
        (Quality::High, Mode::Remap, 0.0, "high remap"),
    ] {
        let mut d = Impartialer::new(sr, q);
        d.set_mode(mode);
        let p = Params {
            transpose: tr,
            ..Params::default()
        };
        let (mut l, mut r) = (vec![0.0f32; 128], vec![0.0f32; 128]);
        let t0 = Instant::now();
        for c in x.chunks(128) {
            d.process(c, c, &mut l[..c.len()], Some(&mut r[..c.len()]), &p);
        }
        let dt = t0.elapsed().as_secs_f64();
        println!("{label}: {:.0}× realtime (stereo)", 20.0 / dt);
    }
}
