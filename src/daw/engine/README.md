# `src/daw/engine/`

Modules moving out of `../engine.ts` (Phase 3, strangler pattern — [02-PLAN](../../../docs/refactor/02-PLAN.md)).
`engine.ts` keeps its public API; each module here owns one piece and its state machine.

| Module | Owns | State machine | Checks |
| --- | --- | --- | --- |
| `context-fsm.ts` | the AudioContext lifecycle transition table — pure, no DOM, runs under Node | [03-STATE-MACHINES §1](../../../docs/refactor/03-STATE-MACHINES.md#1-audiocontext-lifecycle) | `check:context-fsm` |
| `context.ts` | the live `AudioContext`: create, awaited `resume()`, `statechange` / `error` → FSM, `setSinkId` (device switches absorbed) | §1 | `check:context-lifecycle` |
| `transport-fsm.ts` | what drives the graph: stopped · lab · seq(clip \| arrange) · bouncing — `engine.playing` / `sequencePlaying` / `transportMode` / `arrangeMode` / `bouncing` are views of it | [§4](../../../docs/refactor/03-STATE-MACHINES.md#4-transport) | `check:transport-fsm`, `check:offline-bounce` #11 |

## Invariants

- **The transport never claims to be playing on a stopped clock.** `engine.onContextChange` stops
  everything on the audio clock in any `clockDown` phase (suspended, interrupted, failed, closed)
  and when a resume is refused mid-interruption; a nudge says why.
- **`resume()` is awaited and failure surfaces** (`failed` + nudge; play retries).
- **Only the live context goes through the controller.** An offline bounce swaps its own
  `OfflineAudioContext` into `engine.ctx`; the controller never sees it.
- **Exactly one source drives `sum`, and a bounce owns the transport.** Change transport state
  only through `engine.tp()`; a new user verb that touches the graph starts with
  `if (!this.userVerb()) return;` (mid-bounce, `ensureCtx()` and `nodes` are the offline graph).
- `context-fsm.ts` and `transport-fsm.ts` stay import-free and erasable-syntax-only (no enums, no parameter
  properties), so Node can run it directly for the table check.
