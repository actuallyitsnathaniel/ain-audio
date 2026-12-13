//! `cargo run --release -p ain-speccomp --example speccomp_bench` — native ×realtime, no browser.
use ain_speccomp::{Params, Quality, Speccomp};
use std::time::Instant;

fn main() {
    let sr = 44100.0;
    let secs = 20.0;
    let n = (sr * secs) as usize;
    let x: Vec<f32> = (0..n).map(|i| ((i as f32) * 0.031).sin() * 0.5).collect();
    for q in [Quality::Low, Quality::High] {
        let mut d = Speccomp::new(sr, q);
        let (mut l, mut r) = (vec![0.0f32; 128], vec![0.0f32; 128]);
        let t = Instant::now();
        for c in x.chunks(128) {
            d.process(
                c,
                c,
                &mut l[..c.len()],
                Some(&mut r[..c.len()]),
                &Params::default(),
            );
        }
        let s = t.elapsed().as_secs_f64();
        println!(
            "{q:?}: {:.0}× realtime ({:.1} ms for {secs} s)",
            secs / s,
            s * 1000.0
        );
    }
}
