//! `cargo run --release -p ain-cliplim --example cliplim_bench` — native ×realtime.
use ain_cliplim::{Cliplim, Params};
use std::time::Instant;
fn main() {
    let sr = 44100.0;
    let n = 44100 * 20;
    let x: Vec<f32> = (0..n)
        .map(|i| {
            let t = i as f64 / sr;
            (1.2 * (2.0 * std::f64::consts::PI * 110.0 * t).sin()
                + 0.3 * (2.0 * std::f64::consts::PI * 3100.0 * t).sin()) as f32
        })
        .collect();
    for (name, p) in [
        ("defaults (2 ms lookahead)", Params::default()),
        (
            "clip only",
            Params {
                lookahead: 0.0,
                ..Params::default()
            },
        ),
    ] {
        let mut d = Cliplim::new(sr);
        let (mut l, mut r) = (vec![0.0f32; 128], vec![0.0f32; 128]);
        let t = Instant::now();
        for c in x.chunks(128) {
            d.process(c, c, &mut l[..c.len()], Some(&mut r[..c.len()]), &p);
        }
        println!("{name}: {:.0}× realtime", 20.0 / t.elapsed().as_secs_f64());
    }
}
