# `src/daw/engine/`

Modules moving out of `../engine.ts` (Phase 3, strangler pattern — [02-PLAN](../../../docs/refactor/02-PLAN.md)).
`engine.ts` keeps its public API; each module here owns one piece and its state machine.

| Module | Owns | State machine | Checks |
| --- | --- | --- | --- |
| `context-fsm.ts` | the AudioContext lifecycle transition table — pure, no DOM, runs under Node | [03-STATE-MACHINES §1](../../../docs/refactor/03-STATE-MACHINES.md#1-audiocontext-lifecycle) | `check:context-fsm` |
| `context.ts` | the live `AudioContext`: create, awaited `resume()`, `statechange` / `error` → FSM, `setSinkId` (device switches absorbed) | §1 | `check:context-lifecycle` |
| `record-fsm.ts` | is a take open and where it lands: idle · arming(gen) · taking(midi \| audio, capturing) — `recording` / `recordArming` (+ the private `_recMode` / `_recTrackId` / `_recTarget` / `_recCapturing`) are views of it | [§7](../../../docs/refactor/03-STATE-MACHINES.md#7-recording) | `check:record-fsm`, `check:record-take`, `check:record-arming` |
| `launch-fsm.ts` | the launch-quantize queue: none · queued(target, boundary, due) + the boundary math (`nextQuantBoundary`, `beatsUntil` across the wrap) | [§5](../../../docs/refactor/03-STATE-MACHINES.md#5-launch-quantize-queue) | `check:launch-brace`, `check:launch-live` |
| `brace.ts` | loop brace geometry + what a change does to a running arrangement (`braceAction`: none / reseat / rematerialize) | [§6](../../../docs/refactor/03-STATE-MACHINES.md#6-loop-brace) | `check:launch-brace` |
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
- **A take exists ⇒ the arrangement is playing** (asserted in dev after every record and
  transport move). Open a take only once the arrangement rolls; finish it before it stops.
- **A queued launch fires on the clock** (`due`, measured across the wrap) and is re-aimed
  after every re-anchor — call `reaimLaunch()` from any new code that moves `_seqAnchorTime`.
- the `*-fsm.ts` tables and `brace.ts` stay import-free (type-only imports are fine) and erasable-syntax-only (no enums, no parameter
  properties), so Node can run it directly for the table check.
