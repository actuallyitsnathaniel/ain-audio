//! The bounce's export stage, in Rust like the devices (ADR-0003: precision over parity).
//!
//! The offline render hands over float stereo; this crate measures it and writes the file:
//!
//! * [`loudness`] — ITU-R BS.1770-4 / EBU R128 metering: K-weighting, momentary (400 ms) and
//!   short-term (3 s) loudness, gated integrated loudness, Loudness Range (EBU Tech 3342) and
//!   4× oversampled true peak. Judged against the EBU Tech 3341 / 3342 minimum-requirement
//!   test signals (`tests/precision.rs`).
//! * [`wav`] — RIFF/WAVE writer: 16- and 24-bit PCM with TPDF dither, or 32-bit float.
//!
//! Not on the audio thread: this runs once per bounce on the main thread, so it allocates.

pub mod loudness;
pub mod wav;

pub use loudness::{Loudness, Report};
pub use wav::{Format, Quantizer};
