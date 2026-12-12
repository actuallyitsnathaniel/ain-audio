# Refactor docs

The plan to move custom DSP off JS, make timing robust, and turn the engine's implicit state
into explicit, tested state machines.

| Doc | What it is |
| --- | --- |
| [01-AUDIT.md](01-AUDIT.md) | What was wrong at the audit, with file:line evidence and severity — §0 tracks status |
| [02-PLAN.md](02-PLAN.md) | Phases 0–5, exit gates, decisions D1–D5, testing, risks |
| [03-STATE-MACHINES.md](03-STATE-MACHINES.md) | Every state machine: as-is → target, invariants |
| [PERF.md](PERF.md) | Worklet ×realtime baseline (`npm run dsp:perf`) — the bar Phase 1+ ports must beat |
| [../adr/0001-engine-topology.md](../adr/0001-engine-topology.md) | D1 — engine topology (Accepted) |
| [../adr/0002-cross-origin-isolation.md](../adr/0002-cross-origin-isolation.md) | D3 — site-wide COOP/COEP (Accepted) |
| [../adr/0003-precision-over-parity.md](../adr/0003-precision-over-parity.md) | Rust DSP is the reference: `f64`, real FFT, precision specs over JS parity (Accepted) |
| [../../.cursor/rules/audio-thread.mdc](../../.cursor/rules/audio-thread.mdc) | Agent rules for audio-thread code |

Still to be written (owned by plan phases): `docs/THREADING.md` (Phase 2),
`dsp/README.md` (Phase 1), per-module READMEs under `src/daw/engine/` (Phase 3).
