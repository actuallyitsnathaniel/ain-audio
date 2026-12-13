//! Dev-only: `exp`/`log`/`pow`/`sin`/`cos` exactly as the Rust DSP computes them (`ain-dsp-core::m`,
//! pure-Rust libm), exported for `scripts/centinel-lockstep.mjs`, which binds them over the JS
//! processor's `Math`. With identical math on both sides, any output difference is a port bug.
use ain_dsp_core::m;

#[unsafe(no_mangle)]
pub extern "C" fn m_exp(x: f64) -> f64 {
    m::exp(x)
}
#[unsafe(no_mangle)]
pub extern "C" fn m_log(x: f64) -> f64 {
    m::log(x)
}
#[unsafe(no_mangle)]
pub extern "C" fn m_pow(x: f64, y: f64) -> f64 {
    m::pow(x, y)
}
#[unsafe(no_mangle)]
pub extern "C" fn m_sin(x: f64) -> f64 {
    m::sin(x)
}
#[unsafe(no_mangle)]
pub extern "C" fn m_cos(x: f64) -> f64 {
    m::cos(x)
}
