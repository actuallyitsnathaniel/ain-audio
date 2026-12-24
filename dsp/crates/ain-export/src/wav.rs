//! RIFF/WAVE writer: 16- / 24-bit PCM with TPDF dither, or 32-bit IEEE float.
//!
//! **Dither.** Integer formats add triangular-PDF noise of ±1 LSB (the difference of two
//! uniform values) before rounding. TPDF is the lowest-power dither that makes the error's
//! mean *and* power independent of the signal: quantization becomes a constant noise floor
//! (1/4 LSB² total) instead of distortion that follows the music. Seeded, so a bounce
//! writes the same file every time.
//!
//! **Float** writes the render's own `f32` values — lossless, and values past ±1.0 survive
//! (integer formats clamp them and count them as clipped).

/// Sample format of the file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Pcm16,
    Pcm24,
    Float32,
}

impl Format {
    pub fn from_code(c: u32) -> Option<Self> {
        match c {
            0 => Some(Self::Pcm16),
            1 => Some(Self::Pcm24),
            2 => Some(Self::Float32),
            _ => None,
        }
    }
    pub fn bytes(self) -> usize {
        match self {
            Self::Pcm16 => 2,
            Self::Pcm24 => 3,
            Self::Float32 => 4,
        }
    }
    /// Full scale in LSBs (`2^(bits−1)`); 0 for float.
    pub fn scale(self) -> f64 {
        match self {
            Self::Pcm16 => 32768.0,
            Self::Pcm24 => 8_388_608.0,
            Self::Float32 => 0.0,
        }
    }
}

/// Header length for `fmt`: 44 bytes PCM; 58 for float (`fmt ` extension + `fact` chunk,
/// which non-PCM WAVE files carry).
pub fn header_len(fmt: Format) -> usize {
    if fmt == Format::Float32 { 58 } else { 44 }
}

/// Append the WAVE header for `frames` frames.
pub fn header(fmt: Format, channels: u16, sr: u32, frames: u32, out: &mut Vec<u8>) {
    let bps = fmt.bytes() as u32;
    let block = channels as u32 * bps;
    let data = frames * block;
    let float = fmt == Format::Float32;
    let riff = header_len(fmt) as u32 - 8 + data;
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff.to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&(if float { 18u32 } else { 16 }).to_le_bytes());
    out.extend_from_slice(&(if float { 3u16 } else { 1 }).to_le_bytes()); // IEEE float / PCM
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sr.to_le_bytes());
    out.extend_from_slice(&(sr * block).to_le_bytes());
    out.extend_from_slice(&(block as u16).to_le_bytes());
    out.extend_from_slice(&((bps * 8) as u16).to_le_bytes());
    if float {
        out.extend_from_slice(&0u16.to_le_bytes()); // cbSize
        out.extend_from_slice(b"fact");
        out.extend_from_slice(&4u32.to_le_bytes());
        out.extend_from_slice(&frames.to_le_bytes());
    }
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data.to_le_bytes());
}

/// Interleaves stereo blocks into WAVE sample data, dithering integer formats.
pub struct Quantizer {
    fmt: Format,
    dither: bool,
    rng: u64,
    /// samples clamped at full scale (integer formats)
    pub clipped: u64,
}

impl Quantizer {
    pub fn new(fmt: Format, dither: bool, seed: u64) -> Self {
        Self {
            fmt,
            dither,
            rng: seed | 1,
            clipped: 0,
        }
    }

    /// Uniform in [0, 1) (xorshift64*).
    #[inline]
    fn uniform(&mut self) -> f64 {
        let mut x = self.rng;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.rng = x;
        (x.wrapping_mul(0x2545_f491_4f6c_dd1d) >> 11) as f64 / (1u64 << 53) as f64
    }

    /// One sample → integer code (rounded, clamped to the format's range).
    #[inline]
    pub fn quantize(&mut self, x: f32) -> i32 {
        let scale = self.fmt.scale();
        let d = if self.dither {
            self.uniform() - self.uniform()
        } else {
            0.0
        };
        let v = libm_floor(x as f64 * scale + d + 0.5);
        let (lo, hi) = (-scale, scale - 1.0);
        if v < lo || v > hi {
            self.clipped += 1;
        }
        v.clamp(lo, hi) as i32
    }

    /// Append `l`/`r` (equal lengths) interleaved.
    pub fn write(&mut self, l: &[f32], r: &[f32], out: &mut Vec<u8>) {
        out.reserve(l.len() * 2 * self.fmt.bytes());
        for (&a, &b) in l.iter().zip(r) {
            for x in [a, b] {
                match self.fmt {
                    Format::Float32 => out.extend_from_slice(&x.to_le_bytes()),
                    Format::Pcm16 => {
                        let q = self.quantize(x) as i16;
                        out.extend_from_slice(&q.to_le_bytes());
                    }
                    Format::Pcm24 => {
                        let q = self.quantize(x);
                        out.extend_from_slice(&q.to_le_bytes()[..3]);
                    }
                }
            }
        }
    }
}

#[inline]
fn libm_floor(x: f64) -> f64 {
    ain_dsp_core::m::floor(x)
}
