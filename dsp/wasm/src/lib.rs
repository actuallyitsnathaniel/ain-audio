//! `ain_dsp.wasm`: one module for every ain DSP device, behind a flat C ABI.
//!
//! **Instance model (plan 1.2).** The main thread compiles the module once and hands the
//! `WebAssembly.Module` to each `AudioWorkletNode`; every processor instantiates its own
//! instance, i.e. its own linear memory and its own single device. That's why the state
//! below is one global: one instance = one device.
//!
//! **Call sequence (the shim contract, see `src/daw/worklets/wasm-device-processor.js`):**
//! 1. `ain_abi_version()` — refuse to run on a mismatch.
//! 2. `ain_init(device, sample_rate, max_block, option)` — allocates *everything*, then seals the
//!    allocator: any later allocation fails and traps instead of growing memory. So the
//!    `memory.buffer` the shim views after init never detaches.
//! 3. `ain_in_ptr(ch)` / `ain_out_ptr(ch)` / `ain_params_ptr()` — the shim builds its
//!    `Float32Array` views once.
//! 4. Per quantum: copy input in, write params, `ain_process(n, flags)`, copy output out.
//! 5. From `port.onmessage` (never from `process`): `ain_set_flag`; for speccomp, write curves
//!    into `ain_curves_ptr()` (`f64`, `CURVE_FIELDS` per curve) then `ain_set_curves(n)`;
//!    for impartialer, `FLAG_KEY` / `FLAG_SCALE` / `FLAG_MODE`; for centinel, `FLAG_KEY` /
//!    `FLAG_SCALE` / `FLAG_MIDI_FOLLOW` / `FLAG_INPUT_TYPE` / `FLAG_RESET`, and the staging area
//!    (`ain_curves_ptr`, `f64`) + `ain_set_custom_pcs(n)` / `ain_set_bypass_pcs(n)` /
//!    `ain_set_midi_notes(n)`.
//! 6. Viz: when `ain_viz_seq()` changed, copy `ain_viz_len()` floats from each `ain_viz_ptr(i)`
//!    (buffers are `ain_viz_cap()` long; the length can change, e.g. speccomp's band count).
//!    impartialer also has `ain_viz_ptr(2..=4)`: dry / wet column positions (`cap` long) and
//!    F0 markers (`ain_impartialer::MAX_TRACKS` long, unused = −1). centinel: 0 / 1 / 2 =
//!    detected / target / output pitch histories.
//!
//! 7. **Export stage** (v6, main thread, its own instance per bounce — never a device
//!    instance): `ain_export_begin(sr, format, dither, seed)`, then per chunk write up to
//!    `ain_export_chunk()` frames into `ain_export_in_ptr(0/1)` and `ain_export_push(n)` →
//!    that many bytes at `ain_export_out_ptr()`; `ain_export_header(frames)` puts the WAVE
//!    header there; `ain_export_finish()` → `REPORT_FIELDS` `f64`s (see [`ExportReport`]).
//!    Memory can grow during these calls: rebuild views after each one.
//!
//! No wasm-bindgen, no imports, no strings across the boundary (decision D2). Built with `std`
//! since ADR-0003 (rustfft needs it): wasm32-unknown-unknown's std has no imports, and with
//! `panic = "abort"` a panic is still a trap.

extern crate alloc;

use ain_centinel::Centinel;
use ain_cliplim::Cliplim;
use ain_impartialer::Impartialer;
use ain_speccomp::{CURVE_FIELDS, Curve, MAX_CURVES, Quality, Speccomp};
use alloc::vec;
use alloc::vec::Vec;
use core::cell::UnsafeCell;

/// Bump when any export's meaning changes. The shim checks it.
/// v2: `ain_init` takes `option`; `ain_viz_cap`; curves exports (speccomp).
/// v3: `ain_viz_axis_ptr` (speccomp band edges in Hz, posted as `e`).
/// v4: impartialer (device 3): `FLAG_KEY` / `FLAG_SCALE` / `FLAG_MODE`, `ain_viz_ptr(2..=4)`.
/// v5: centinel (device 4): `FLAG_MIDI_FOLLOW` / `FLAG_INPUT_TYPE` / `FLAG_RESET`,
/// `ain_set_custom_pcs` / `ain_set_midi_notes` (read the `f64` staging area).
/// v6: export stage (`ain_export_*`): loudness / true peak / dither / WAVE writer.
pub const ABI_VERSION: u32 = 6;

pub const DEVICE_CLIPLIM: u32 = 1;
/// option: 0 = low quality (2048/512), 1 = high (4096/1024)
pub const DEVICE_SPECCOMP: u32 = 2;
/// option: 0 = low quality (2048/512), 1 = high (4096/1024)
pub const DEVICE_IMPARTIALER: u32 = 3;
pub const DEVICE_CENTINEL: u32 = 4;

pub const MAX_PARAMS: usize = 32;
/// Largest block `ain_init` accepts (Web Audio's render quantum is 128; `renderSizeHint`
/// can raise it).
pub const MAX_BLOCK_LIMIT: u32 = 4096;

/// `ain_set_flag` keys.
pub const FLAG_ON: u32 = 0;
pub const FLAG_VIZ: u32 = 1;
/// impartialer: key 0–11
pub const FLAG_KEY: u32 = 2;
/// impartialer: 0 major, 1 minor, 2 dorian, 3 chromatic
pub const FLAG_SCALE: u32 = 3;
/// impartialer: 0 off, 1 snap, 2 remap
pub const FLAG_MODE: u32 = 4;
/// centinel: follow MIDI notes instead of the scale
pub const FLAG_MIDI_FOLLOW: u32 = 5;
/// centinel: 0 soprano, 1 alto/tenor, 2 low male, 3 instrument, 4 bass instrument
pub const FLAG_INPUT_TYPE: u32 = 6;
/// centinel: transport reset (any value)
pub const FLAG_RESET: u32 = 7;

/// `ain_process` flags.
pub const PROC_STEREO_OUT: u32 = 1;

/// Status codes (`ain_init`, `ain_process`).
pub const OK: i32 = 0;
pub const ERR_UNKNOWN_DEVICE: i32 = -1;
pub const ERR_ALREADY_INIT: i32 = -2;
pub const ERR_BAD_ARGS: i32 = -3;
pub const ERR_NOT_INIT: i32 = -4;

// One device per instance, created once in `ain_init`: the size difference between
// variants costs nothing, and boxing would add an indirection to every `process`.
#[allow(clippy::large_enum_variant)]
enum Device {
    None,
    Cliplim(Cliplim),
    Speccomp(Speccomp),
    Impartialer(Impartialer),
    Centinel(Centinel),
}

struct State {
    device: Device,
    max_block: usize,
    in_l: Vec<f32>,
    in_r: Vec<f32>,
    out_l: Vec<f32>,
    out_r: Vec<f32>,
    params: [f32; MAX_PARAMS],
    curves_stage: [f64; MAX_CURVES * CURVE_FIELDS],
}

struct Global(UnsafeCell<State>);
// SAFETY: a wasm instance is single-threaded and the exports below are never re-entered
// (the shim calls them one at a time from one AudioWorkletProcessor). Native tests that
// use the ABI run it from one test function.
unsafe impl Sync for Global {}

static STATE: Global = Global(UnsafeCell::new(State {
    device: Device::None,
    max_block: 0,
    in_l: Vec::new(),
    in_r: Vec::new(),
    out_l: Vec::new(),
    out_r: Vec::new(),
    params: [0.0; MAX_PARAMS],
    curves_stage: [0.0; MAX_CURVES * CURVE_FIELDS],
}));

#[allow(clippy::mut_from_ref)]
fn st() -> &'static mut State {
    // SAFETY: see `Global`; each export takes this borrow once and drops it on return.
    unsafe { &mut *STATE.0.get() }
}

#[unsafe(no_mangle)]
pub extern "C" fn ain_abi_version() -> u32 {
    ABI_VERSION
}

/// Allocate the device and the I/O buffers, then seal the allocator.
#[unsafe(no_mangle)]
pub extern "C" fn ain_init(device: u32, sample_rate: f64, max_block: u32, option: u32) -> i32 {
    let s = st();
    if !matches!(s.device, Device::None) {
        return ERR_ALREADY_INIT;
    }
    if !(8000.0..=768_000.0).contains(&sample_rate) || max_block == 0 || max_block > MAX_BLOCK_LIMIT
    {
        return ERR_BAD_ARGS;
    }
    s.device = match device {
        DEVICE_CLIPLIM => Device::Cliplim(Cliplim::new(sample_rate)),
        DEVICE_SPECCOMP => {
            let q = if option == 1 {
                Quality::High
            } else {
                Quality::Low
            };
            Device::Speccomp(Speccomp::new(sample_rate, q))
        }
        DEVICE_IMPARTIALER => {
            let q = if option == 1 {
                ain_impartialer::Quality::High
            } else {
                ain_impartialer::Quality::Low
            };
            Device::Impartialer(Impartialer::new(sample_rate, q))
        }
        DEVICE_CENTINEL => Device::Centinel(Centinel::new(sample_rate)),
        _ => return ERR_UNKNOWN_DEVICE,
    };
    let n = max_block as usize;
    s.max_block = n;
    s.in_l = vec![0.0; n];
    s.in_r = vec![0.0; n];
    s.out_l = vec![0.0; n];
    s.out_r = vec![0.0; n];
    rt::seal();
    OK
}

#[unsafe(no_mangle)]
pub extern "C" fn ain_in_ptr(ch: u32) -> *mut f32 {
    let s = st();
    if ch == 0 {
        s.in_l.as_mut_ptr()
    } else {
        s.in_r.as_mut_ptr()
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn ain_out_ptr(ch: u32) -> *mut f32 {
    let s = st();
    if ch == 0 {
        s.out_l.as_mut_ptr()
    } else {
        s.out_r.as_mut_ptr()
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn ain_params_ptr() -> *mut f32 {
    st().params.as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn ain_set_flag(key: u32, value: u32) {
    let on = value != 0;
    match &mut st().device {
        Device::Cliplim(d) => match key {
            FLAG_ON => d.on = on,
            FLAG_VIZ => d.viz = on,
            _ => {}
        },
        Device::Speccomp(d) => match key {
            FLAG_ON => d.on = on,
            FLAG_VIZ => d.viz = on,
            _ => {}
        },
        Device::Impartialer(d) => match key {
            FLAG_ON => d.set_on(on),
            FLAG_VIZ => d.viz = on,
            FLAG_KEY => d.set_key(value as i32),
            FLAG_SCALE => d.set_scale(ain_impartialer::Scale::from_index(value)),
            FLAG_MODE => d.set_mode(ain_impartialer::Mode::from_index(value)),
            _ => {}
        },
        Device::Centinel(d) => match key {
            FLAG_ON => d.set_on(on),
            FLAG_VIZ => d.set_viz(on),
            FLAG_KEY => d.set_key(value as f64),
            FLAG_SCALE => d.set_scale(ain_centinel::Scale::from_index(value)),
            FLAG_MIDI_FOLLOW => d.set_midi_follow(on),
            FLAG_INPUT_TYPE => {
                if let Some(t) = ain_centinel::InputType::from_index(value) {
                    d.set_input_type(t);
                }
            }
            FLAG_RESET => d.reset(),
            _ => {}
        },
        Device::None => {}
    }
}

/// Process `n` frames from the input buffers into the output buffers.
/// Without `PROC_STEREO_OUT` only the left output is written (mono output node).
#[unsafe(no_mangle)]
pub extern "C" fn ain_process(n: u32, flags: u32) -> i32 {
    let s = st();
    if matches!(s.device, Device::None) {
        return ERR_NOT_INIT;
    }
    let n = n as usize;
    if n > s.max_block {
        return ERR_BAD_ARGS;
    }
    let stereo = flags & PROC_STEREO_OUT != 0;
    match &mut s.device {
        Device::Cliplim(d) => {
            let p = ain_cliplim::Params::from_slice(&s.params[..ain_cliplim::Params::COUNT]);
            let out_r = if stereo {
                Some(&mut s.out_r[..n])
            } else {
                None
            };
            d.process(&s.in_l[..n], &s.in_r[..n], &mut s.out_l[..n], out_r, &p);
            OK
        }
        Device::Speccomp(d) => {
            let p = ain_speccomp::Params::from_slice(&s.params[..ain_speccomp::Params::COUNT]);
            let out_r = if stereo {
                Some(&mut s.out_r[..n])
            } else {
                None
            };
            d.process(&s.in_l[..n], &s.in_r[..n], &mut s.out_l[..n], out_r, &p);
            OK
        }
        Device::Centinel(d) => {
            let p = ain_centinel::Params::from_slice(&s.params[..ain_centinel::Params::COUNT]);
            let out_r = if stereo {
                Some(&mut s.out_r[..n])
            } else {
                None
            };
            d.process(&s.in_l[..n], &s.in_r[..n], &mut s.out_l[..n], out_r, &p);
            OK
        }
        Device::Impartialer(d) => {
            let p =
                ain_impartialer::Params::from_slice(&s.params[..ain_impartialer::Params::COUNT]);
            let out_r = if stereo {
                Some(&mut s.out_r[..n])
            } else {
                None
            };
            d.process(&s.in_l[..n], &s.in_r[..n], &mut s.out_l[..n], out_r, &p);
            OK
        }
        Device::None => ERR_NOT_INIT,
    }
}

/// Viz buffer `which` (posted as `a` / `b`). cliplim: input / output peak history, oldest
/// first. speccomp: band envelope (0..1 over −60..0 dBFS) / band GR (0..1 over 0..24 dB).
/// impartialer: dry / wet × strength log-frequency columns (0..1); 2 / 3 = their positions
/// (`xa` / `xb`), 4 = F0 markers (`f0`).
/// Fixed address, `ain_viz_cap()` long; the first `ain_viz_len()` are current.
#[unsafe(no_mangle)]
pub extern "C" fn ain_viz_ptr(which: u32) -> *const f32 {
    match &st().device {
        Device::Cliplim(d) => {
            if which == 0 {
                d.viz_in().as_ptr()
            } else {
                d.viz_out().as_ptr()
            }
        }
        Device::Speccomp(d) => {
            if which == 0 {
                d.viz_env().as_ptr()
            } else {
                d.viz_gr().as_ptr()
            }
        }
        Device::Impartialer(d) => match which {
            0 => d.viz_dry().as_ptr(),
            1 => d.viz_wet().as_ptr(),
            2 => d.viz_dry_pos().as_ptr(),
            3 => d.viz_wet_pos().as_ptr(),
            4 => d.viz_f0().as_ptr(),
            _ => core::ptr::null(),
        },
        Device::Centinel(d) => match which {
            0 => d.viz_det().as_ptr(),
            1 => d.viz_tgt().as_ptr(),
            2 => d.viz_out().as_ptr(),
            _ => core::ptr::null(),
        },
        Device::None => core::ptr::null(),
    }
}

/// Optional viz x-axis: `ain_viz_len() + 1` band edges in Hz (speccomp), else null.
#[unsafe(no_mangle)]
pub extern "C" fn ain_viz_axis_ptr() -> *const f32 {
    match &st().device {
        Device::Speccomp(d) => d.viz_edges().as_ptr(),
        _ => core::ptr::null(),
    }
}

/// Length of each viz buffer (the most `ain_viz_len()` can be).
#[unsafe(no_mangle)]
pub extern "C" fn ain_viz_cap() -> u32 {
    match &st().device {
        Device::Cliplim(_) => ain_cliplim::VIZ_BINS as u32,
        Device::Speccomp(_) => ain_speccomp::MAX_BANDS as u32,
        Device::Impartialer(_) => ain_impartialer::VIZ_BINS as u32,
        Device::Centinel(_) => ain_centinel::VIZ_BINS as u32,
        Device::None => 0,
    }
}

/// Valid values in each viz buffer as of the last update.
#[unsafe(no_mangle)]
pub extern "C" fn ain_viz_len() -> u32 {
    match &st().device {
        Device::Cliplim(_) => ain_cliplim::VIZ_BINS as u32,
        Device::Speccomp(d) => d.viz_len() as u32,
        Device::Impartialer(_) => ain_impartialer::VIZ_BINS as u32,
        Device::Centinel(_) => ain_centinel::VIZ_BINS as u32,
        Device::None => 0,
    }
}

/// Changes whenever the viz histories changed; the shim posts only then.
#[unsafe(no_mangle)]
pub extern "C" fn ain_viz_seq() -> u32 {
    match &st().device {
        Device::Cliplim(d) => d.viz_seq(),
        Device::Speccomp(d) => d.viz_seq(),
        Device::Impartialer(d) => d.viz_seq(),
        Device::Centinel(d) => d.viz_seq(),
        Device::None => 0,
    }
}

/// Staging area for speccomp's dynamic nodes: `MAX_CURVES × CURVE_FIELDS` `f64`s,
/// `[on, freq, q, threshold, range, ratio]` per curve (JS values; NaN = undefined).
#[unsafe(no_mangle)]
pub extern "C" fn ain_curves_ptr() -> *mut f64 {
    st().curves_stage.as_mut_ptr()
}

/// Apply the first `n` staged curves (clamped to `MAX_CURVES`). No-op for other devices.
#[unsafe(no_mangle)]
pub extern "C" fn ain_set_curves(n: u32) {
    let s = st();
    if let Device::Speccomp(d) = &mut s.device {
        let n = (n as usize).min(MAX_CURVES);
        let mut tmp = [Curve::from_fields(&[0.0; CURVE_FIELDS]); MAX_CURVES];
        for (i, c) in tmp.iter_mut().enumerate().take(n) {
            *c = Curve::from_fields(&s.curves_stage[i * CURVE_FIELDS..(i + 1) * CURVE_FIELDS]);
        }
        d.set_curves(&tmp[..n]);
    }
}

/// centinel: the first `n` staged `f64`s are the custom scale's pitch classes (JS `customPcs`).
#[unsafe(no_mangle)]
pub extern "C" fn ain_set_custom_pcs(n: u32) {
    let s = st();
    if let Device::Centinel(d) = &mut s.device {
        let n = (n as usize).min(s.curves_stage.len());
        d.set_custom_pcs(&s.curves_stage[..n]);
    }
}

/// centinel: the first `n` staged `f64`s are the Bypass pitch classes (JS `bypassPcs`).
#[unsafe(no_mangle)]
pub extern "C" fn ain_set_bypass_pcs(n: u32) {
    let s = st();
    if let Device::Centinel(d) = &mut s.device {
        let n = (n as usize).min(s.curves_stage.len());
        d.set_bypass_pcs(&s.curves_stage[..n]);
    }
}

/// centinel: the first `n` staged `f64`s are the MIDI-follow notes (JS `{type:"midi"}`).
#[unsafe(no_mangle)]
pub extern "C" fn ain_set_midi_notes(n: u32) {
    let s = st();
    if let Device::Centinel(d) = &mut s.device {
        let n = (n as usize).min(s.curves_stage.len());
        d.set_midi_notes(&s.curves_stage[..n]);
    }
}

/// Most curves `ain_set_curves` keeps.
#[unsafe(no_mangle)]
pub extern "C" fn ain_max_curves() -> u32 {
    MAX_CURVES as u32
}

// ───────────────────────────── export stage (v6) ─────────────────────────────

/// Frames per `ain_export_push`.
pub const EXPORT_CHUNK: usize = 16384;
/// `f64`s `ain_export_finish` returns, in this order.
pub const REPORT_FIELDS: usize = 7;
/// Field order of the report: integrated LUFS, LRA LU, max momentary LUFS, max short-term
/// LUFS, true peak dBTP, sample peak dBFS, clipped samples (integer formats).
pub type ExportReport = [f64; REPORT_FIELDS];

struct Export {
    meter: ain_export::Loudness,
    q: ain_export::Quantizer,
    fmt: ain_export::Format,
    sr: f64,
    in_l: Vec<f32>,
    in_r: Vec<f32>,
    out: Vec<u8>,
    report: ExportReport,
}

struct ExportGlobal(UnsafeCell<Option<Export>>);
// SAFETY: as `Global` — one instance, one thread, exports never re-entered.
unsafe impl Sync for ExportGlobal {}
static EXPORT: ExportGlobal = ExportGlobal(UnsafeCell::new(None));

#[allow(clippy::mut_from_ref)]
fn ex() -> &'static mut Option<Export> {
    // SAFETY: see `ExportGlobal`.
    unsafe { &mut *EXPORT.0.get() }
}

/// Start an export: `format` 0 = 16-bit, 1 = 24-bit, 2 = 32-bit float; `dither` 1 = TPDF
/// (integer formats); `seed` for the dither.
#[unsafe(no_mangle)]
pub extern "C" fn ain_export_begin(sample_rate: f64, format: u32, dither: u32, seed: u32) -> i32 {
    let Some(fmt) = ain_export::Format::from_code(format) else {
        return ERR_BAD_ARGS;
    };
    if !(8000.0..=768_000.0).contains(&sample_rate) {
        return ERR_BAD_ARGS;
    }
    *ex() = Some(Export {
        meter: ain_export::Loudness::new(sample_rate),
        q: ain_export::Quantizer::new(fmt, dither != 0, seed as u64 | ((seed as u64) << 32)),
        fmt,
        sr: sample_rate,
        in_l: vec![0.0; EXPORT_CHUNK],
        in_r: vec![0.0; EXPORT_CHUNK],
        out: Vec::with_capacity(EXPORT_CHUNK * 2 * 4),
        report: [0.0; REPORT_FIELDS],
    });
    OK
}

#[unsafe(no_mangle)]
pub extern "C" fn ain_export_chunk() -> u32 {
    EXPORT_CHUNK as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn ain_export_in_ptr(ch: u32) -> *mut f32 {
    match ex() {
        Some(e) if ch == 0 => e.in_l.as_mut_ptr(),
        Some(e) => e.in_r.as_mut_ptr(),
        None => core::ptr::null_mut(),
    }
}

/// Meter + encode the first `n` frames of the input buffers; returns the byte count now at
/// `ain_export_out_ptr()` (0 on bad args).
#[unsafe(no_mangle)]
pub extern "C" fn ain_export_push(n: u32) -> u32 {
    let Some(e) = ex() else { return 0 };
    let n = n as usize;
    if n > EXPORT_CHUNK {
        return 0;
    }
    e.meter.process(&e.in_l[..n], &e.in_r[..n]);
    e.out.clear();
    e.q.write(&e.in_l[..n], &e.in_r[..n], &mut e.out);
    e.out.len() as u32
}

/// The WAVE header for `frames` stereo frames, at `ain_export_out_ptr()`; returns its length.
#[unsafe(no_mangle)]
pub extern "C" fn ain_export_header(frames: u32) -> u32 {
    let Some(e) = ex() else { return 0 };
    e.out.clear();
    ain_export::wav::header(e.fmt, 2, e.sr as u32, frames, &mut e.out);
    e.out.len() as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn ain_export_out_ptr() -> *const u8 {
    match ex() {
        Some(e) => e.out.as_ptr(),
        None => core::ptr::null(),
    }
}

/// Finish metering → `REPORT_FIELDS` `f64`s (see [`ExportReport`]).
#[unsafe(no_mangle)]
pub extern "C" fn ain_export_finish() -> *const f64 {
    let Some(e) = ex() else {
        return core::ptr::null();
    };
    let r = e.meter.finish();
    e.report = [
        r.integrated,
        r.lra,
        r.max_momentary,
        r.max_short_term,
        r.true_peak,
        r.sample_peak,
        e.q.clipped as f64,
    ];
    e.report.as_ptr()
}

/// Runtime for the wasm build: an init-only bump allocator. (Panics: std + `panic = "abort"`
/// → trap, which the shim turns into silence + `{type:"error"}`.)
#[cfg(target_arch = "wasm32")]
mod rt {
    use core::alloc::{GlobalAlloc, Layout};
    use core::arch::wasm32;
    use core::sync::atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed};

    const PAGE: usize = 65536;
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    static SEALED: AtomicBool = AtomicBool::new(false);

    /// Arena allocator for `ain_init`. Memory past the module's initial size is handed
    /// out in order and never freed (an instance hosts one device for its whole life).
    /// After `seal()` every allocation fails → the Rust alloc-error path panics → trap.
    /// The per-block path therefore *cannot* allocate or grow memory in production;
    /// native tests catch it earlier with `assert_no_alloc`.
    struct InitArena;

    unsafe impl GlobalAlloc for InitArena {
        unsafe fn alloc(&self, l: Layout) -> *mut u8 {
            if SEALED.load(Relaxed) {
                return core::ptr::null_mut();
            }
            let mut next = NEXT.load(Relaxed);
            if next == 0 {
                next = wasm32::memory_size(0) * PAGE; // above stack, data and __heap_base
            }
            let start = (next + l.align() - 1) & !(l.align() - 1);
            let Some(end) = start.checked_add(l.size()) else {
                return core::ptr::null_mut();
            };
            let have = wasm32::memory_size(0) * PAGE;
            if end > have && wasm32::memory_grow(0, (end - have).div_ceil(PAGE)) == usize::MAX {
                return core::ptr::null_mut();
            }
            NEXT.store(end, Relaxed);
            start as *mut u8
        }
        unsafe fn dealloc(&self, _: *mut u8, _: Layout) {}
    }

    #[global_allocator]
    static ALLOC: InitArena = InitArena;

    pub fn seal() {
        SEALED.store(true, Relaxed);
    }
}

/// Native builds (tests) use the system allocator; sealing is a no-op there because
/// `assert_no_alloc` enforces the same rule more strictly.
#[cfg(not(target_arch = "wasm32"))]
mod rt {
    pub fn seal() {}
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The whole ABI in one test: the state is a process-wide global.
    #[test]
    fn abi_roundtrip_matches_direct_device() {
        assert_eq!(ain_process(128, PROC_STEREO_OUT), ERR_NOT_INIT);
        assert_eq!(ain_init(99, 44100.0, 128, 0), ERR_UNKNOWN_DEVICE);
        assert_eq!(ain_init(DEVICE_CLIPLIM, 44100.0, 0, 0), ERR_BAD_ARGS);
        assert_eq!(ain_init(DEVICE_CLIPLIM, 44100.0, 128, 0), OK);
        assert_eq!(ain_init(DEVICE_SPECCOMP, 44100.0, 128, 0), ERR_ALREADY_INIT);
        assert_eq!(ain_viz_len(), 64);

        let p = ain_cliplim::Params::default();
        let block: Vec<f32> = (0..128).map(|i| ((i as f32) * 0.21).sin() * 1.3).collect();
        let mut direct = Cliplim::new(44100.0);
        let (mut dl, mut dr) = (vec![0.0; 128], vec![0.0; 128]);

        // SAFETY: pointers come from the exports above, buffers are 128 long.
        let (inl, inr, outl, outr, prm) = unsafe {
            (
                core::slice::from_raw_parts_mut(ain_in_ptr(0), 128),
                core::slice::from_raw_parts_mut(ain_in_ptr(1), 128),
                core::slice::from_raw_parts(ain_out_ptr(0), 128),
                core::slice::from_raw_parts(ain_out_ptr(1), 128),
                core::slice::from_raw_parts_mut(ain_params_ptr(), MAX_PARAMS),
            )
        };
        prm[..6].copy_from_slice(&[p.ceiling, p.soft, p.preserve, p.lookahead, p.release, p.mix]);
        for _ in 0..20 {
            inl.copy_from_slice(&block);
            inr.copy_from_slice(&block);
            assert_eq!(ain_process(128, PROC_STEREO_OUT), OK);
            direct.process(&block, &block, &mut dl, Some(&mut dr), &p);
            assert_eq!(outl, &dl[..]);
            assert_eq!(outr, &dr[..]);
        }
        assert_eq!(ain_process(129, PROC_STEREO_OUT), ERR_BAD_ARGS);
        ain_set_flag(FLAG_ON, 0);
        assert_eq!(ain_process(128, 0), OK);
    }

    #[test]
    fn export_abi_matches_the_crate() {
        let sr = 48000.0;
        let n = 40_000usize; // > 2 chunks
        let l: Vec<f32> = (0..n).map(|i| ((i as f32) * 0.03).sin() * 0.7).collect();
        let r: Vec<f32> = (0..n).map(|i| ((i as f32) * 0.05).cos() * 0.6).collect();
        assert_eq!(ain_export_begin(sr, 1, 1, 7), OK);
        let mut bytes = Vec::new();
        let hl = ain_export_header(n as u32) as usize;
        // SAFETY: the export owns these buffers; lengths come from the exports.
        bytes.extend_from_slice(unsafe { core::slice::from_raw_parts(ain_export_out_ptr(), hl) });
        for c in (0..n).step_by(EXPORT_CHUNK) {
            let m = EXPORT_CHUNK.min(n - c);
            unsafe {
                core::slice::from_raw_parts_mut(ain_export_in_ptr(0), m)
                    .copy_from_slice(&l[c..c + m]);
                core::slice::from_raw_parts_mut(ain_export_in_ptr(1), m)
                    .copy_from_slice(&r[c..c + m]);
            }
            let b = ain_export_push(m as u32) as usize;
            bytes
                .extend_from_slice(unsafe { core::slice::from_raw_parts(ain_export_out_ptr(), b) });
        }
        let rep = unsafe { core::slice::from_raw_parts(ain_export_finish(), REPORT_FIELDS) };

        let mut meter = ain_export::Loudness::new(sr);
        meter.process(&l, &r);
        let want = meter.finish();
        let mut direct = Vec::new();
        ain_export::wav::header(ain_export::Format::Pcm24, 2, 48000, n as u32, &mut direct);
        let seed = 7u64 | (7u64 << 32);
        ain_export::Quantizer::new(ain_export::Format::Pcm24, true, seed).write(
            &l,
            &r,
            &mut direct,
        );
        assert_eq!(bytes, direct);
        assert_eq!(rep[0].to_bits(), want.integrated.to_bits());
        assert_eq!(rep[4].to_bits(), want.true_peak.to_bits());
        assert_eq!(ain_export_begin(sr, 9, 0, 0), ERR_BAD_ARGS);
    }
}
