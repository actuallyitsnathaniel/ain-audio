//! Dev: bounce a 16-bit WAV through the Rust centinel natively (fast iteration with
//! scripts/centinel-score.mjs). `centinel_bounce in.wav out.wav [speed] [humanize] [preserve] [transpose] [flex] [tracking] [vibrato] [formant st] [detune] [low_latency]`
use ain_centinel::{Centinel, Params};
use std::fs;
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let b = fs::read(&a[1]).unwrap();
    let (mut o, mut ch, mut sr, mut data) = (12usize, 1usize, 44100u32, &b[0..0]);
    while o + 8 <= b.len() {
        let id = &b[o..o + 4];
        let sz = u32::from_le_bytes(b[o + 4..o + 8].try_into().unwrap()) as usize;
        if id == b"fmt " {
            ch = u16::from_le_bytes([b[o + 10], b[o + 11]]) as usize;
            sr = u32::from_le_bytes(b[o + 12..o + 16].try_into().unwrap());
        }
        if id == b"data" {
            data = &b[o + 8..o + 8 + sz];
        }
        o += 8 + sz + (sz & 1);
    }
    let n = data.len() / 2 / ch;
    let s = |i: usize, c: usize| {
        i16::from_le_bytes([data[(i * ch + c) * 2], data[(i * ch + c) * 2 + 1]]) as f32 / 32768.0
    };
    let l: Vec<f32> = (0..n).map(|i| s(i, 0)).collect();
    let r: Vec<f32> = (0..n).map(|i| s(i, if ch > 1 { 1 } else { 0 })).collect();
    let arg = |i: usize, d: f32| a.get(i).map(|v| v.parse().unwrap()).unwrap_or(d);
    let p = Params {
        speed: arg(3, 20.0),
        humanize: arg(4, 0.18),
        preserve: arg(5, 0.85),
        transpose: arg(6, 0.0),
        flex: arg(7, 0.0),
        tracking: arg(8, 50.0),
        vibrato: arg(9, 0.0),
        formant: arg(10, 0.0),
        detune: arg(11, 440.0),
        low_latency: arg(12, 0.0),
        ..Params::default()
    };
    let mut d = Centinel::new(sr as f64);
    d.set_key(9.0);
    // CEN_SCALE=3 → chromatic (Scale::from_index); default A major
    if let Some(i) = std::env::var("CEN_SCALE").ok().and_then(|v| v.parse().ok()) {
        d.set_scale(ain_centinel::Scale::from_index(i));
    }
    d.set_viz(false);
    let m = n / 128 * 128;
    let (mut ol, mut or) = (vec![0.0f32; m], vec![0.0f32; m]);
    for c in 0..m / 128 {
        let k = c * 128;
        d.process(
            &l[k..k + 128],
            &r[k..k + 128],
            &mut ol[k..k + 128],
            Some(&mut or[k..k + 128]),
            &p,
        );
    }
    let mut w = Vec::with_capacity(44 + m * 4);
    w.extend_from_slice(b"RIFF");
    w.extend_from_slice(&(36 + m as u32 * 4).to_le_bytes());
    w.extend_from_slice(b"WAVEfmt ");
    w.extend_from_slice(&16u32.to_le_bytes());
    w.extend_from_slice(&1u16.to_le_bytes());
    w.extend_from_slice(&2u16.to_le_bytes());
    w.extend_from_slice(&sr.to_le_bytes());
    w.extend_from_slice(&(sr * 4).to_le_bytes());
    w.extend_from_slice(&4u16.to_le_bytes());
    w.extend_from_slice(&16u16.to_le_bytes());
    w.extend_from_slice(b"data");
    w.extend_from_slice(&(m as u32 * 4).to_le_bytes());
    let q = |v: f32| ((v * 32767.0).round().clamp(-32768.0, 32767.0)) as i16;
    for i in 0..m {
        w.extend_from_slice(&q(ol[i]).to_le_bytes());
        w.extend_from_slice(&q(or[i]).to_le_bytes());
    }
    fs::write(&a[2], w).unwrap();
}
