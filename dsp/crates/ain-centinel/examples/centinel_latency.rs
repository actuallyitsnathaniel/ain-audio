//! How late the wet output is: the splice delay's distribution over voiced audio, normal vs
//! Low Latency. `cargo run --release -p ain-centinel --example centinel_latency -- in.wav [..]`
use ain_centinel::{Centinel, Params};

fn read_mono(path: &str) -> (Vec<f32>, f32) {
    let b = std::fs::read(path).expect("read wav");
    let ch = u16::from_le_bytes([b[22], b[23]]) as usize;
    let sr = u32::from_le_bytes([b[24], b[25], b[26], b[27]]) as f32;
    let bits = u16::from_le_bytes([b[34], b[35]]);
    assert_eq!(bits, 16, "16-bit PCM only");
    let mut i = 12;
    while &b[i..i + 4] != b"data" {
        i += 8 + u32::from_le_bytes([b[i + 4], b[i + 5], b[i + 6], b[i + 7]]) as usize;
    }
    let d = &b[i + 8..];
    let n = d.len() / 2 / ch;
    let x = (0..n)
        .map(|k| i16::from_le_bytes([d[k * ch * 2], d[k * ch * 2 + 1]]) as f32 / 32768.0)
        .collect();
    (x, sr)
}

fn main() {
    for path in std::env::args().skip(1) {
        let (x, sr) = read_mono(&path);
        for ll in [0.0, 1.0] {
            let p = Params {
                low_latency: ll,
                ..Params::default()
            };
            let mut d = Centinel::new(sr as f64);
            d.set_key(9.0);
            let mut out = vec![0.0f32; 128];
            let mut ms: Vec<f64> = Vec::new();
            for c in 0..x.len() / 128 {
                let k = c * 128;
                d.process(&x[k..k + 128], &x[k..k + 128], &mut out, None, &p);
                let (dl, voiced) = d.splice_delay_now();
                if voiced {
                    ms.push(dl / sr as f64 * 1000.0);
                }
            }
            ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
            let q = |f: f64| ms[((ms.len() - 1) as f64 * f) as usize];
            println!(
                "{:28} {}: voiced delay median {:5.1} ms  p10 {:5.1}  p90 {:5.1}  max {:5.1}",
                path.rsplit('/').next().unwrap_or(&path),
                if ll > 0.5 {
                    "low latency"
                } else {
                    "normal     "
                },
                q(0.5),
                q(0.1),
                q(0.9),
                q(1.0)
            );
        }
    }
}
