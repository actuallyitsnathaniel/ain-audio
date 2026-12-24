//! Precision specs for the export stage, against the standards' own numbers:
//! the BS.1770-4 K-filter table, the EBU Tech 3341 minimum-requirement signals (1–5, 9–23)
//! and the EBU Tech 3342 Loudness Range signals (1–4), synthesized here exactly as the
//! documents describe them. Plus the dither's statistics and the WAVE layout.

use ain_dsp_core::fir;
use ain_export::loudness::{Loudness, k_weighting};
use ain_export::wav::{Format, Quantizer, header, header_len};
use std::f64::consts::PI;

const SR: f64 = 48000.0;

/// (seconds, dBFS peak) segments of a test signal.
type Segs = Vec<(f64, f64)>;

/// 1 kHz stereo sine, in phase on both channels, `segs` = (seconds, dBFS peak).
fn sine_segments(sr: f64, freq: f64, segs: &[(f64, f64)]) -> Vec<f32> {
    let mut out = Vec::new();
    let mut n = 0usize;
    for &(secs, db) in segs {
        let a = 10f64.powf(db / 20.0);
        for _ in 0..(secs * sr).round() as usize {
            out.push((a * (2.0 * PI * freq * n as f64 / sr).sin()) as f32);
            n += 1;
        }
    }
    out
}

fn meter(sr: f64, x: &[f32]) -> Loudness {
    let mut m = Loudness::new(sr);
    m.process(x, x);
    m
}

fn near(got: f64, want: f64, tol: f64, what: &str) {
    println!("{what}: {got:.3} (want {want} ±{tol})");
    assert!((got - want).abs() <= tol, "{what}: {got} vs {want}");
}

#[test]
fn k_weighting_matches_the_bs1770_table_at_48k() {
    // BS.1770-4 Annex 1, Tables 1 and 2
    let (shelf, hp) = k_weighting(48000.0);
    let want_shelf = (
        [1.53512485958697, -2.69169618940638, 1.19839281085285],
        [1.0, -1.69065929318241, 0.73248077421585],
    );
    let want_hp = ([1.0, -2.0, 1.0], [1.0, -1.99004745483398, 0.99007225036621]);
    for i in 0..3 {
        assert!(
            (shelf.b[i] - want_shelf.0[i]).abs() < 1e-8,
            "shelf b{i} {}",
            shelf.b[i]
        );
        assert!(
            (shelf.a[i] - want_shelf.1[i]).abs() < 1e-8,
            "shelf a{i} {}",
            shelf.a[i]
        );
        assert!((hp.b[i] - want_hp.0[i]).abs() < 1e-8, "hp b{i} {}", hp.b[i]);
        assert!((hp.a[i] - want_hp.1[i]).abs() < 1e-8, "hp a{i} {}", hp.a[i]);
    }
}

#[test]
fn ebu_3341_integrated_cases_1_to_5() {
    // run at 48 kHz and 44.1 kHz: the K-filter is designed per rate, the answers don't move
    for sr in [48000.0, 44100.0] {
        let cases: [(&str, Segs); 5] = [
            ("#1", vec![(20.0, -23.0)]),
            ("#2", vec![(20.0, -33.0)]),
            ("#3", vec![(10.0, -36.0), (60.0, -23.0), (10.0, -36.0)]),
            (
                "#4",
                vec![
                    (10.0, -72.0),
                    (10.0, -36.0),
                    (60.0, -23.0),
                    (10.0, -36.0),
                    (10.0, -72.0),
                ],
            ),
            ("#5", vec![(20.0, -26.0), (20.1, -20.0), (20.0, -26.0)]),
        ];
        for (name, segs) in cases {
            let want = if name == "#2" { -33.0 } else { -23.0 };
            let m = meter(sr, &sine_segments(sr, 1000.0, &segs));
            near(m.integrated(), want, 0.1, &format!("3341 {name} I @ {sr}"));
        }
        // #1 / #2: momentary and short-term read the same level once their windows fill
        for (db, want) in [(-23.0, -23.0), (-33.0, -33.0)] {
            let m = meter(sr, &sine_segments(sr, 1000.0, &[(20.0, db)]));
            for v in m.momentary().chain(m.short_term()) {
                assert!((v - want).abs() <= 0.1, "M/S {v} vs {want}");
            }
        }
    }
}

#[test]
fn ebu_3341_short_term_and_momentary_cases_9_10_12_13() {
    // #9: 1.34 s at −20, 1.66 s at −30, ×5 → S constant −23.0 after 3 s
    let segs: Segs = (0..5)
        .flat_map(|_| [(1.34, -20.0), (1.66, -30.0)])
        .collect();
    let m = meter(SR, &sine_segments(SR, 1000.0, &segs));
    let s: Vec<f64> = m.short_term().collect();
    let (lo, hi) = s
        .iter()
        .fold((f64::MAX, f64::MIN), |(a, b), &v| (a.min(v), b.max(v)));
    println!("3341 #9 S range {lo:.3} … {hi:.3}");
    assert!(lo >= -23.1 && hi <= -22.9, "{lo} {hi}");

    // #12: 0.18 s at −20, 0.22 s at −30, ×25 → M constant −23.0 after 1 s.
    // Blocks are 100 ms apart, the pattern 400 ms: every block holds exactly one period.
    let segs: Segs = (0..25)
        .flat_map(|_| [(0.18, -20.0), (0.22, -30.0)])
        .collect();
    let m = meter(SR, &sine_segments(SR, 1000.0, &segs));
    let mm: Vec<f64> = m.momentary().skip(7).collect(); // block k ends at 0.4 + 0.1k s
    let (lo, hi) = mm
        .iter()
        .fold((f64::MAX, f64::MIN), |(a, b), &v| (a.min(v), b.max(v)));
    println!("3341 #12 M range {lo:.3} … {hi:.3}");
    assert!(lo >= -23.1 && hi <= -22.9, "{lo} {hi}");

    // #10 / #13 (file-based): i × 0.15 s (20 ms) silence, 3 s (400 ms) at −23, 1 s silence
    // → max S (max M) = −23.0 for every offset, whatever its alignment to the 100 ms hop
    let mut worst_s: f64 = 0.0;
    let mut worst_m: f64 = 0.0;
    for i in 0..20 {
        let s = sine_segments(
            SR,
            1000.0,
            &[(i as f64 * 0.15, -200.0), (3.0, -23.0), (1.0, -200.0)],
        );
        let mut ms = meter(SR, &s);
        worst_s = worst_s.max((ms.finish().max_short_term + 23.0).abs());
        let mm = sine_segments(
            SR,
            1000.0,
            &[(i as f64 * 0.02, -200.0), (0.4, -23.0), (1.0, -200.0)],
        );
        let mut mt = meter(SR, &mm);
        worst_m = worst_m.max((mt.finish().max_momentary + 23.0).abs());
    }
    println!("3341 #10 worst |max S + 23| {worst_s:.3} · #13 worst |max M + 23| {worst_m:.3}");
    // max M / max S slide per sample, so a burst's alignment to the 100 ms hop can't hide it
    assert!(worst_s <= 0.1, "#10 {worst_s}");
    assert!(worst_m <= 0.1, "#13 {worst_m}");
}

/// Tech 3341 #15–19: sine at `fs/div`, amplitude `amp` (FFS), starting phase `deg`.
fn tp_sine(div: f64, amp: f64, deg: f64) -> Vec<f32> {
    let n = (SR * 1.0) as usize;
    let fade = (0.010 * SR) as usize;
    (0..n)
        .map(|i| {
            let g = if i < fade {
                i as f64 / fade as f64
            } else if i >= n - fade {
                (n - 1 - i) as f64 / fade as f64
            } else {
                1.0
            };
            (amp * g * (2.0 * PI * i as f64 / div + deg.to_radians()).sin()) as f32
        })
        .collect()
}

#[test]
fn ebu_3341_true_peak_cases_15_to_19() {
    let cases = [
        ("#15", 4.0, 0.50, 0.0, -6.0),
        ("#16", 4.0, 0.50, 45.0, -6.0),
        ("#17", 6.0, 0.50, 60.0, -6.0),
        ("#18", 8.0, 0.50, 67.5, -6.0),
        ("#19", 4.0, 1.41, 45.0, 3.0),
    ];
    for (name, div, amp, deg, want) in cases {
        let x = tp_sine(div, amp, deg);
        let mut m = meter(SR, &x);
        let r = m.finish();
        println!(
            "3341 {name}: {:.3} dBTP (sample peak {:.2} dBFS), want {want} +0.2/−0.4",
            r.true_peak, r.sample_peak
        );
        assert!(
            r.true_peak <= want + 0.2 && r.true_peak >= want - 0.4,
            "{name} {}",
            r.true_peak
        );
    }
}

#[test]
fn ebu_3341_true_peak_cases_20_to_23() {
    // fs/6 tone at 0.50 FFS with one fs/4 cycle at 1.00 inserted, phase-continuous; built at
    // 4×fs, low-passed, decimated with a 0…3 sample offset → 0.0 dBTP for every offset
    let os = 4usize;
    let hi_sr = SR * os as f64;
    let (f_lo, f_hi) = (SR / 6.0, SR / 4.0);
    let mut x = Vec::new();
    let mut ph = 0.0f64; // phase-continuous across the inserted cycle
    let n_pre = (0.5 * hi_sr) as usize;
    for _ in 0..n_pre {
        x.push(0.5 * ph.sin());
        ph += 2.0 * PI * f_lo / hi_sr;
    }
    // finish the current fs/6 cycle at an upward zero crossing, then one fs/4 cycle at 1.0
    while (ph % (2.0 * PI)) > 1e-9 && (2.0 * PI - ph % (2.0 * PI)) > 2.0 * PI * f_lo / hi_sr {
        x.push(0.5 * ph.sin());
        ph += 2.0 * PI * f_lo / hi_sr;
    }
    ph = 0.0;
    let n_cycle = (hi_sr / f_hi).round() as usize;
    for i in 0..n_cycle {
        x.push((2.0 * PI * i as f64 / n_cycle as f64).sin());
    }
    for _ in 0..n_pre {
        x.push(0.5 * ph.sin());
        ph += 2.0 * PI * f_lo / hi_sr;
    }
    // low-pass at the base Nyquist (a long Kaiser filter, its own design — not the meter's)
    let mut h = vec![0.0; 511];
    fir::design_lowpass_into(&mut h, 0.45, 10.0, os);
    let y: Vec<f64> = (0..x.len())
        .map(|i| {
            (0..h.len())
                .filter(|&k| k <= i)
                .map(|k| h[k] * x[i - k])
                .sum()
        })
        .collect();
    for off in 0..4 {
        let d: Vec<f32> = y.iter().skip(off).step_by(os).map(|&v| v as f32).collect();
        let mut m = meter(SR, &d);
        let r = m.finish();
        println!(
            "3341 #{}: {:.3} dBTP (sample peak {:.2} dBFS)",
            20 + off,
            r.true_peak,
            r.sample_peak
        );
        assert!(
            r.true_peak <= 0.2 && r.true_peak >= -0.4,
            "offset {off}: {}",
            r.true_peak
        );
    }
}

#[test]
fn ebu_3342_loudness_range_cases_1_to_4() {
    let cases: [(&str, Segs, f64); 4] = [
        ("#1", vec![(20.0, -20.0), (20.0, -30.0)], 10.0),
        ("#2", vec![(20.0, -20.0), (20.0, -15.0)], 5.0),
        ("#3", vec![(20.0, -40.0), (20.0, -20.0)], 20.0),
        (
            "#4",
            vec![
                (20.0, -50.0),
                (20.0, -35.0),
                (20.0, -20.0),
                (20.0, -35.0),
                (20.0, -50.0),
            ],
            15.0,
        ),
    ];
    for (name, mut segs, want) in cases {
        segs.push((1.5, -200.0)); // "follow the signal with at least 1.5 s of silence"
        let m = meter(SR, &sine_segments(SR, 1000.0, &segs));
        near(m.lra(), want, 1.0, &format!("3342 {name} LRA"));
    }
}

#[test]
fn tpdf_dither_makes_the_error_a_constant_noise_floor() {
    // A −90 dBFS sine is about one 16-bit LSB: undithered it turns into a few steps of
    // distortion; TPDF-dithered, the error has zero mean and 1/4 LSB² power at every point
    // of the waveform (1/12 rounding + 2/12 dither), independent of the signal.
    let n = 4_000_000usize;
    let a = 10f64.powf(-90.0 / 20.0);
    let period = 441.0;
    let bins = 16usize;
    let (mut sum, mut sq, mut cnt) = (vec![0.0; bins], vec![0.0; bins], vec![0usize; bins]);
    let mut q = Quantizer::new(Format::Pcm16, true, 0x41494e31);
    for i in 0..n {
        let x = a * (2.0 * PI * i as f64 / period).sin();
        let e = q.quantize(x as f32) as f64 - x * 32768.0; // error in LSB
        let b = ((i as f64 % period) / period * bins as f64) as usize;
        sum[b] += e;
        sq[b] += e * e;
        cnt[b] += 1;
    }
    let mut worst_mean: f64 = 0.0;
    let (mut pmin, mut pmax) = (f64::MAX, f64::MIN);
    for b in 0..bins {
        let mean = sum[b] / cnt[b] as f64;
        let pow = sq[b] / cnt[b] as f64 - mean * mean;
        worst_mean = worst_mean.max(mean.abs());
        pmin = pmin.min(pow);
        pmax = pmax.max(pow);
    }
    println!(
        "TPDF: worst |mean error| {worst_mean:.4} LSB, error power {pmin:.4}…{pmax:.4} LSB² (want 0.25)"
    );
    assert!(worst_mean < 0.01, "biased: {worst_mean}");
    assert!(
        pmin > 0.24 && pmax < 0.26,
        "noise modulation: {pmin}…{pmax}"
    );

    // undithered: plain rounding, never more than half an LSB off (in range)
    let mut r = Quantizer::new(Format::Pcm16, false, 1);
    for i in 0..100_000 {
        let x = 0.9 * (i as f64 * 0.01).sin();
        let e = r.quantize(x as f32) as f64 - (x as f32) as f64 * 32768.0;
        assert!(e.abs() <= 0.5 + 1e-9, "{e}");
    }
}

#[test]
fn wav_layout_and_lossless_float() {
    let l = [0.25f32, -1.5, 0.0, 1.0];
    let r = [-0.25f32, 0.5, 1e-9, -1.0];
    for fmt in [Format::Pcm16, Format::Pcm24, Format::Float32] {
        let mut out = Vec::new();
        header(fmt, 2, 48000, l.len() as u32, &mut out);
        assert_eq!(out.len(), header_len(fmt));
        let mut q = Quantizer::new(fmt, false, 1);
        q.write(&l, &r, &mut out);
        let u32le = |o: usize| u32::from_le_bytes(out[o..o + 4].try_into().unwrap());
        let u16le = |o: usize| u16::from_le_bytes(out[o..o + 2].try_into().unwrap());
        assert_eq!(&out[0..4], b"RIFF");
        assert_eq!(u32le(4) as usize, out.len() - 8);
        assert_eq!(&out[8..16], b"WAVEfmt ");
        assert_eq!(u16le(20), if fmt == Format::Float32 { 3 } else { 1 });
        assert_eq!(u16le(22), 2);
        assert_eq!(u32le(24), 48000);
        assert_eq!(u16le(34) as usize, fmt.bytes() * 8);
        let data = header_len(fmt) - 8;
        assert_eq!(&out[data..data + 4], b"data");
        assert_eq!(u32le(data + 4) as usize, l.len() * 2 * fmt.bytes());
        let body = &out[header_len(fmt)..];
        match fmt {
            Format::Float32 => {
                // bit-exact, and the −1.5 overshoot survives
                for (i, &v) in l.iter().zip(&r).flat_map(|(a, b)| [a, b]).enumerate() {
                    let got = f32::from_le_bytes(body[i * 4..i * 4 + 4].try_into().unwrap());
                    assert_eq!(got.to_bits(), v.to_bits());
                }
                assert_eq!(q.clipped, 0);
            }
            Format::Pcm16 => {
                let s = |i: usize| i16::from_le_bytes(body[i * 2..i * 2 + 2].try_into().unwrap());
                assert_eq!(
                    (s(0), s(1), s(2), s(6), s(7)),
                    (8192, -8192, -32768, 32767, -32768)
                );
                assert_eq!(q.clipped, 2); // −1.5 and +1.0 clamp
            }
            Format::Pcm24 => {
                let s = |i: usize| {
                    let b = &body[i * 3..i * 3 + 3];
                    (i32::from_le_bytes([b[0], b[1], b[2], 0]) << 8) >> 8
                };
                assert_eq!(
                    (s(0), s(1), s(2), s(6)),
                    (2_097_152, -2_097_152, -8_388_608, 8_388_607)
                );
                assert_eq!(q.clipped, 2);
            }
        }
    }
}
