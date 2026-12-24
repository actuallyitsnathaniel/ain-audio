//! ITU-R BS.1770-4 loudness and true peak, with the EBU Tech 3341 windows and the
//! Tech 3342 Loudness Range.
//!
//! Stereo, both channels weighted 1.0. Energy is accumulated in 100 ms sub-blocks; a
//! momentary block is the last 4 (400 ms, 75 % overlap, the BS.1770 gating block), a
//! short-term window the last 30 (3 s, hop 100 ms — inside Tech 3342's ≥ 2.9 s overlap).
//! The *maximum* momentary / short-term levels come from windows sliding per sample: a
//! file meter must find the true maximum (Tech 3341 #10 / #13), and a 100 ms hop can miss
//! a 400 ms burst by up to ~0.45 dB.

use ain_dsp_core::fir;
use ain_dsp_core::m;

/// `L = −0.691 + 10·log10(z)` (BS.1770-4 eq. 2).
pub const LUFS_OFFSET: f64 = -0.691;
/// Absolute gate (BS.1770-4, Tech 3341 / 3342).
pub const ABS_GATE: f64 = -70.0;
/// Integrated loudness relative gate, LU below the absolute-gated level.
pub const REL_GATE_I: f64 = -10.0;
/// Loudness Range relative gate (Tech 3342).
pub const REL_GATE_LRA: f64 = -20.0;

/// True-peak oversampling and interpolator: cliplim's measured detector (145 hi-rate taps,
/// Kaiser β 8, cutoff at the base Nyquist — holds content up to 20 kHz within 0.1 dB).
pub const TP_OS: usize = 4;
pub const TP_TAPS: usize = 145;
const TP_PHASE: usize = TP_TAPS.div_ceil(TP_OS); // 37

fn lufs(z: f64) -> f64 {
    if z > 0.0 {
        LUFS_OFFSET + 10.0 * m::log10(z)
    } else {
        f64::NEG_INFINITY
    }
}

/// One biquad, direct form I, `f64`.
#[derive(Clone, Copy, Debug)]
pub struct Biquad {
    pub b: [f64; 3],
    pub a: [f64; 3],
    x1: f64,
    x2: f64,
    y1: f64,
    y2: f64,
}

impl Biquad {
    fn new(b: [f64; 3], a: [f64; 3]) -> Self {
        Self {
            b,
            a,
            x1: 0.0,
            x2: 0.0,
            y1: 0.0,
            y2: 0.0,
        }
    }
    #[inline]
    fn run(&mut self, x: f64) -> f64 {
        let y = self.b[0] * x + self.b[1] * self.x1 + self.b[2] * self.x2
            - self.a[1] * self.y1
            - self.a[2] * self.y2;
        self.x2 = self.x1;
        self.x1 = x;
        self.y2 = self.y1;
        self.y1 = y;
        y
    }
}

/// The two K-weighting stages for sample rate `sr`: the head-related high shelf and the
/// RLB high-pass. BS.1770-4 tabulates them at 48 kHz only; this is the analog prototype
/// both stages were derived from, bilinear-transformed at `sr` (it reproduces the 48 kHz
/// table to ~1e-9 — `precision.rs` checks it).
pub fn k_weighting(sr: f64) -> (Biquad, Biquad) {
    // stage 1: shelf, f0 1681.97 Hz, +3.9998 dB, Q 0.70718
    let (f0, g, q) = (1681.974450955533, 3.999843853973347, 0.7071752369554196);
    let k = m::tan(core::f64::consts::PI * f0 / sr);
    let vh = m::pow(10.0, g / 20.0);
    let vb = m::pow(vh, 0.4996667741545416);
    let a0 = 1.0 + k / q + k * k;
    let shelf = Biquad::new(
        [
            (vh + vb * k / q + k * k) / a0,
            2.0 * (k * k - vh) / a0,
            (vh - vb * k / q + k * k) / a0,
        ],
        [1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
    );
    // stage 2: RLB high-pass, f0 38.135 Hz, Q 0.50033
    let (f0, q) = (38.13547087602444, 0.5003270373238773);
    let k = m::tan(core::f64::consts::PI * f0 / sr);
    let a0 = 1.0 + k / q + k * k;
    let hp = Biquad::new(
        [1.0, -2.0, 1.0],
        [1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
    );
    (shelf, hp)
}

/// 4× polyphase true-peak interpolator for one channel.
struct TruePeak {
    /// `phases[p][k]`, oldest-first (matches `hist`)
    phases: [[f64; TP_PHASE]; TP_OS],
    /// mirrored ring: the last `TP_PHASE` samples are always one slice
    hist: [f64; 2 * TP_PHASE],
    w: usize,
    peak: f64,
}

impl TruePeak {
    fn new() -> Self {
        let mut h = [0.0; TP_TAPS];
        fir::design_lowpass_into(&mut h, 0.5, 8.0, TP_OS);
        let mut phases = [[0.0; TP_PHASE]; TP_OS];
        for (j, &v) in h.iter().enumerate() {
            phases[j % TP_OS][TP_PHASE - 1 - j / TP_OS] = v * TP_OS as f64;
        }
        Self {
            phases,
            hist: [0.0; 2 * TP_PHASE],
            w: 0,
            peak: 0.0,
        }
    }
    #[inline]
    fn push(&mut self, x: f64) {
        self.hist[self.w] = x;
        self.hist[self.w + TP_PHASE] = x;
        self.w = (self.w + 1) % TP_PHASE;
        let win = &self.hist[self.w..self.w + TP_PHASE];
        for ph in &self.phases {
            let y = fir::dot(ph, win).abs();
            if y > self.peak {
                self.peak = y;
            }
        }
    }
}

/// What a bounce measured.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Report {
    /// Integrated (gated) programme loudness, LUFS; −∞ when nothing passed the gates.
    pub integrated: f64,
    /// Loudness Range, LU (0 when fewer than two short-term values passed the gates).
    pub lra: f64,
    /// Highest momentary loudness, LUFS.
    pub max_momentary: f64,
    /// Highest short-term loudness, LUFS.
    pub max_short_term: f64,
    /// Highest true peak over both channels, dBTP.
    pub true_peak: f64,
    /// Highest sample peak, dBFS.
    pub sample_peak: f64,
}

/// Streaming stereo loudness + true-peak meter.
pub struct Loudness {
    k: [(Biquad, Biquad); 2],
    tp: [TruePeak; 2],
    sample_peak: f64,
    hop: usize,
    /// samples into the current sub-block
    n: usize,
    sub_acc: f64,
    /// the last 30 sub-block energies (sums of squares), ring
    subs: [f64; 30],
    n_subs: usize,
    /// momentary block mean squares (the BS.1770 gating blocks)
    blocks: Vec<f64>,
    /// short-term window mean squares (Tech 3342 input)
    short: Vec<f64>,
    max_m: f64,
    max_s: f64,
    /// per-sample K-weighted energy, the last 3 s (ring), and the sliding window sums
    ring: Vec<f64>,
    ri: usize,
    seen: usize,
    n_m: usize,
    sum_m: f64,
    sum_s: f64,
}

impl Loudness {
    pub fn new(sr: f64) -> Self {
        let k = k_weighting(sr);
        Self {
            k: [k, k],
            tp: [TruePeak::new(), TruePeak::new()],
            sample_peak: 0.0,
            hop: m::round(sr / 10.0).max(1.0) as usize,
            n: 0,
            sub_acc: 0.0,
            subs: [0.0; 30],
            n_subs: 0,
            blocks: Vec::new(),
            short: Vec::new(),
            max_m: f64::NEG_INFINITY,
            max_s: f64::NEG_INFINITY,
            ring: vec![0.0; (m::round(3.0 * sr) as usize).max(1)],
            ri: 0,
            seen: 0,
            n_m: (m::round(0.4 * sr) as usize).max(1),
            sum_m: 0.0,
            sum_s: 0.0,
        }
    }

    /// Feed a stereo block (equal lengths).
    pub fn process(&mut self, l: &[f32], r: &[f32]) {
        for (&a, &b) in l.iter().zip(r) {
            let (a, b) = (a as f64, b as f64);
            self.sample_peak = self.sample_peak.max(a.abs()).max(b.abs());
            self.tp[0].push(a);
            self.tp[1].push(b);
            let ka = self.k[0].1.run(self.k[0].0.run(a));
            let kb = self.k[1].1.run(self.k[1].0.run(b));
            let e = ka * ka + kb * kb;
            self.sub_acc += e;
            self.slide(e);
            self.n += 1;
            if self.n == self.hop {
                self.end_sub();
            }
        }
    }

    /// Per-sample sliding 400 ms / 3 s windows → the true maxima.
    #[inline]
    fn slide(&mut self, e: f64) {
        let n_s = self.ring.len();
        let old_s = self.ring[self.ri];
        let old_m = self.ring[(self.ri + n_s - self.n_m) % n_s];
        self.ring[self.ri] = e;
        self.ri = (self.ri + 1) % n_s;
        self.seen += 1;
        self.sum_s += e - old_s;
        self.sum_m += e - if self.seen > self.n_m { old_m } else { 0.0 };
        if self.seen >= self.n_m {
            self.max_m = self.max_m.max(lufs(self.sum_m.max(0.0) / self.n_m as f64));
        }
        if self.seen >= n_s {
            self.max_s = self.max_s.max(lufs(self.sum_s.max(0.0) / n_s as f64));
        }
    }

    fn end_sub(&mut self) {
        self.subs[self.n_subs % 30] = self.sub_acc;
        self.n_subs += 1;
        self.sub_acc = 0.0;
        self.n = 0;
        let sum_last = |k: usize, subs: &[f64; 30], n: usize| -> f64 {
            (0..k).map(|i| subs[(n - 1 - i) % 30]).sum::<f64>()
        };
        if self.n_subs >= 4 {
            let z = sum_last(4, &self.subs, self.n_subs) / (4 * self.hop) as f64;
            self.blocks.push(z);
        }
        if self.n_subs >= 30 {
            let z = sum_last(30, &self.subs, self.n_subs) / (30 * self.hop) as f64;
            self.short.push(z);
        }
    }

    /// Momentary loudness of every 400 ms block so far, LUFS (100 ms apart).
    pub fn momentary(&self) -> impl Iterator<Item = f64> + '_ {
        self.blocks.iter().map(|&z| lufs(z))
    }
    /// Short-term loudness of every 3 s window so far, LUFS (100 ms apart).
    pub fn short_term(&self) -> impl Iterator<Item = f64> + '_ {
        self.short.iter().map(|&z| lufs(z))
    }

    /// Gated integrated loudness (BS.1770-4 §2.8): absolute gate −70 LUFS, then relative
    /// gate 10 LU under the absolute-gated level.
    pub fn integrated(&self) -> f64 {
        let abs: Vec<f64> = self
            .blocks
            .iter()
            .copied()
            .filter(|&z| lufs(z) > ABS_GATE)
            .collect();
        if abs.is_empty() {
            return f64::NEG_INFINITY;
        }
        let gate = lufs(abs.iter().sum::<f64>() / abs.len() as f64) + REL_GATE_I;
        let kept: Vec<f64> = abs.into_iter().filter(|&z| lufs(z) > gate).collect();
        if kept.is_empty() {
            return f64::NEG_INFINITY;
        }
        lufs(kept.iter().sum::<f64>() / kept.len() as f64)
    }

    /// Loudness Range (EBU Tech 3342): short-term values through the absolute gate and a
    /// relative gate 20 LU under their energy mean; LRA = 95th − 10th percentile.
    pub fn lra(&self) -> f64 {
        let abs: Vec<f64> = self
            .short
            .iter()
            .copied()
            .filter(|&z| lufs(z) > ABS_GATE)
            .collect();
        if abs.len() < 2 {
            return 0.0;
        }
        let gate = lufs(abs.iter().sum::<f64>() / abs.len() as f64) + REL_GATE_LRA;
        let mut l: Vec<f64> = abs.into_iter().map(lufs).filter(|&v| v > gate).collect();
        if l.len() < 2 {
            return 0.0;
        }
        l.sort_by(|a, b| a.total_cmp(b));
        let pct = |p: f64| {
            let x = p * (l.len() - 1) as f64;
            let i = x.floor() as usize;
            let f = x - i as f64;
            if i + 1 < l.len() {
                l[i] * (1.0 - f) + l[i + 1] * f
            } else {
                l[i]
            }
        };
        pct(0.95) - pct(0.10)
    }

    /// Flush the true-peak interpolators (their delay) and report.
    pub fn finish(&mut self) -> Report {
        for _ in 0..TP_PHASE {
            self.tp[0].push(0.0);
            self.tp[1].push(0.0);
        }
        let db = |v: f64| {
            if v > 0.0 {
                20.0 * m::log10(v)
            } else {
                f64::NEG_INFINITY
            }
        };
        Report {
            integrated: self.integrated(),
            lra: self.lra(),
            max_momentary: self.max_m,
            max_short_term: self.max_s,
            true_peak: db(self.tp[0].peak.max(self.tp[1].peak)),
            sample_peak: db(self.sample_peak),
        }
    }
}
