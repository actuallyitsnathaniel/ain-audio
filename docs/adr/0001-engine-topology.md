# ADR-0001 — Engine topology: native graph + WASM devices, audio-thread clock decided by measurement

- Status: **Accepted** 2026-12-10 (decision D1 in `docs/refactor/02-PLAN.md`)
- Date: 2026-12-10
- Amends: `src/daw/AUDIO.md` § "Architecture principle — native nodes as the engine, WASM per-device"

## Context

AUDIO.md deliberately rejects the "monolithic C++/Rust→WASM mixer inside one AudioWorklet + SAB"
blueprint. Its argument: native Web Audio nodes already run in the browser's C++ audio thread,
so re-implementing gain/biquad/compressor/convolver in WASM is equal at best and loses free
denormal handling, block scheduling and `AudioParam` ramps; SAB adds the COOP/COEP tax.

That argument holds for **native-equivalent DSP**. It doesn't cover the problems the audit found
now that the site is a real DAW (arrangement, recording, MIDI, bounce):

1. **Custom DSP runs as JS on the audio thread** (centinel, impartialer, speccomp, cliplim —
   ~4,900 lines), with per-sample allocation in the worst case (audit A1). That's not
   "native vs WASM", it's "JS vs anything compiled".
2. **The clock lives on the main thread** (`setInterval` 25 ms / 120 ms lookahead). Native nodes
   can only be created and scheduled from the main thread, so as long as instruments and clips
   are native nodes, timing depends on main-thread health (audit T1).

## Options

| | T1 Hardened hybrid | T2 Audio-thread transport | T3 Monolith |
| --- | --- | --- | --- |
| Custom DSP | WASM per device | WASM | WASM |
| Native-equivalent FX + mixer | native | native (downstream of engine node) | WASM |
| Clock, voices, clip playback | main thread → native nodes | **WASM in one engine worklet** | WASM |
| Survives main-thread stalls | no — mitigated (bigger adaptive lookahead, fewer stalls) | **yes** | yes |
| COOP/COEP needed | for SAB telemetry/capture only | yes (command + streaming rings) | yes |
| Effort | low | high | very high |
| Keeps AUDIO.md principle | fully | for FX/mixer | no |

## Decision

1. **Adopt T1 now.** Port all custom DSP to a Rust→WASM crate (one module, one instance per
   device node, zero allocation in `process`). Keep native nodes for native-equivalent DSP and
   the mixer, as AUDIO.md says.
2. **Defer T2 to a measured gate** (plan Phase 3.7). If the reference session shows late events
   or underruns under realistic UI load after Phase 3's main-thread cleanup, move the clock,
   voices and clip playback into an engine worklet (T2). Otherwise stay on T1.
3. **Reject T3** for now: it rewrites the strongest part of the codebase (native FX/mixer) to fix
   problems that T1+T2 fix without it.

## Consequences

- AUDIO.md's principle section gets one amendment: "custom DSP is WASM, never JS; the clock's
  home is decided by ADR-0001's gate".
- SAB via site-wide COOP/COEP (D3, ADR-0002), used for telemetry and capture rings first.
- DSP language is Rust (D2).
- If T2 happens, the A/B phase-lock invariant gets *easier* (one engine renders both sources)
  but must be re-proven with a null test.
- The earlier chat recommendation to go full monolith (T3) is withdrawn for this codebase. It
  was generic advice that didn't account for the native-graph investment documented in AUDIO.md.
