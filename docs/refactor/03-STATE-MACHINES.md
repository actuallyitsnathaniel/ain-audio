# 03 — State machine catalogue

Every stateful subsystem in the engine, written down. For each machine:

- **As-is** — the fields that encode it *today* (commit `9ab1c82`) and where. Traced from code.
- **Target** — the explicit machine we implement in Phase 3 (a TypeScript discriminated union +
  a pure `transition(state, event) → state | Rejected` function + a side-effect runner).
- **Invariants** — things that must always be true. These become dev-mode assertions and tests.

Conventions for the target machines:

```ts
// one module per machine: src/daw/engine/<area>/fsm.ts
type State = { tag: "idle" } | { tag: "playing"; anchor: Anchor } | …;   // data lives IN the state
type Event = { type: "PLAY"; fromBeat: number } | …;
function transition(s: State, e: Event): State | Rejected;               // pure, table-tested
// effects (start sources, schedule, emit) run in a separate runner after a successful transition
```

Rejected transitions are **no-ops in production and throw in dev**, so the scattered
`if (this.bouncing) return;` guards become one table.

Diagrams are Mermaid (render on GitHub; Zed needs an extension or the GitHub view).

Index:
1. [AudioContext lifecycle](#1-audiocontext-lifecycle)
2. [Lab track loader](#2-lab-track-loader)
3. [Lab A/B playback](#3-lab-ab-playback)
4. [Transport](#4-transport) ← the central one
5. [Launch quantize queue](#5-launch-quantize-queue)
6. [Loop brace](#6-loop-brace)
7. [Recording](#7-recording)
8. [Audio input device](#8-audio-input-device)
9. [Web MIDI access](#9-web-midi-access)
10. [Worklet / WASM module loading](#10-worklet--wasm-module-loading)
11. [Bounce](#11-bounce)
12. [Library preview](#12-library-preview)
13. [Undo / redo](#13-undo--redo)
14. [Synth voice](#14-synth-voice)
15. [FX chain rewire](#15-fx-chain-rewire)
16. [Persistence / save](#16-persistence--save)
17. [Timeline pointer gestures](#17-timeline-pointer-gestures)
18. [Piano roll pointer gestures + lane mode](#18-piano-roll-pointer-gestures--lane-mode)
19. [FX rack device reorder drag](#19-fx-rack-device-reorder-drag)
20. [Smaller UI machines](#20-smaller-ui-machines) (pane focus · floating window · context menu · audio-limits gate · drum editors)

---

## 1. AudioContext lifecycle

**Built (Phase 3.3, the first strangler move):** the transition table is
[`src/daw/engine/context-fsm.ts`](../../src/daw/engine/context-fsm.ts) (pure, no DOM);
[`engine/context.ts`](../../src/daw/engine/context.ts) owns the live `AudioContext` and feeds the
table from the browser's own events; `engine.ts` holds the result in `_life` and reacts in
`onContextChange`. Read-only for UI/checks: `engine.contextState()` → `{ phase, error }`.
Checks: `check:context-fsm` (all 70 phase × event cells against a hand-written table, plus the
paths below) and `check:context-lifecycle` (the real engine in Chromium).

*Was:* `ctx` created lazily in `ensureCtx()`, `resume()` fired and forgotten, no `statechange`
listener — an iOS interruption or a browser suspend left the transport "playing" on a frozen
clock, and a refused `resume()` vanished.

```mermaid
stateDiagram-v2
  [*] --> none
  none --> starting: CREATE (ensureCtx)
  starting --> failed: CREATE_FAILED · RESUME_FAILED
  starting --> running: STATE running
  starting --> interrupted: STATE interrupted
  running --> suspended: STATE suspended (browser paused us)
  running --> interrupted: STATE interrupted (call, Siri, other app, lock)
  suspended --> starting: RESUME (play pressed)
  suspended --> running: STATE running
  interrupted --> running: STATE running (OS gave the device back)
  interrupted --> suspended: STATE suspended
  failed --> starting: RESUME · CREATE (play pressed again)
  failed --> running: STATE running
  running --> closed: STATE closed · CLOSE
  closed --> [*]
```

Not drawn: `DEVICE_ERROR` (Chromium 128+ `error` event) keeps the phase and records the error;
the device leaving `running` arrives as its own `STATE`. `RESUME` while running / starting /
interrupted and `RESUME_FAILED` while interrupted are legal no-ops: Chromium rejects `resume()`
during an interruption, which is waiting, not failure. `closed` absorbs late facts; a new
`CREATE`/`RESUME` there is illegal. Illegal events throw in dev (`import.meta.env.DEV`), warn
in prod.

There is no separate `needsGesture` state (the old target had one): a context made before a
user gesture starts `suspended`, `ensureCtx` asks to resume, and that attempt stays pending
under the autoplay policy until a gesture — the phase reads `starting` meanwhile. Each later
`ensureCtx` calls `resume()` again (inside the gesture is the one that counts) but dispatches
nothing new.

**Device switches:** the spec's `setSinkId()` takes a running context through
`suspended → running`. While a switch is in flight the controller absorbs `statechange` and
`error` (the caller gets any rejection) and dispatches the settled state afterwards; a switch to
the device it's already on is skipped (Chromium would still bounce the context — and the
startup call to the default device did exactly that, which the new check caught).

**Invariants (enforced):**
- **The transport never claims to be playing on a stopped clock.** Any `clockDown` phase
  (`suspended | interrupted | failed | closed`) — or a refused resume while interrupted —
  runs `stopForLostClock()` — on *news* only (a browser `STATE`, `RESUME_FAILED`,
  `DEVICE_ERROR`), never on our own `RESUME` request, which `ensureCtx` dispatches
  synchronously (reacting to it once stopped a play from inside `playSequence`, leaving its
  scheduler running on a stopped transport; `check:context-lifecycle` now asserts the
  scheduler timer runs ⇔ the transport plays): the arrangement stops with the cursor left where the clock froze
  (never behind the start of a play that never took), a running take is finished and kept,
  library preview and the Lab A/B pause.
- **`resume()` is awaited and its failure surfaces:** `failed` + a "couldn't start" nudge;
  pressing play retries.
- Nudges say why playback stopped (`ctxInterrupted`, `ctxPaused`, `ctxFailed`, `outputSink`)
  and clear once the context is running again.
- A device error with a chosen output device falls back to the system default, then makes one
  recovery `resume()` (the page already has user activation).
- An offline bounce never touches the controller: it swaps its own `OfflineAudioContext` into
  `engine.ctx`, and `stopForLostClock` ignores the live context while `_offline`.

## 2. Lab track loader

**As-is** — `loading`, `ready`, `error`, `track`, `buffers`, `duration` (`engine.ts:1021-1083`).
Supersession is handled with `if (this.track !== track) return` after each await (good).

**Bug R3:** retrying a track that failed: `setTrackMeta` early-returns on same id, so `error` is
never cleared → `loading && error` at the same time.

**Target**

```mermaid
stateDiagram-v2
  [*] --> empty
  empty --> meta: SET_TRACK(track)
  meta --> loading: LOAD
  loading --> ready: decoded(track === current)
  loading --> failed: fetch/decode error
  loading --> loading: SET_TRACK(other) / abort + restart
  failed --> loading: RETRY (clears error)
  ready --> meta: SET_TRACK(other)
```

State carries its data: `{tag:"ready", track, buffers, duration}` · `{tag:"failed", track, error}`.

**Invariants:** exactly one of `loading | ready | failed` per track · `buffers` exist iff `ready`.

## 3. Lab A/B playback

**As-is** — `playing`, `_offset`, `_startCtx`, `_srcs` (`play`/`pause`/`seek`,
`engine.ts:1172-1214`). Position persisted per track in `localStorage` (`ain-pos:<id>`).

**Target**

```mermaid
stateDiagram-v2
  [*] --> stopped
  stopped --> playing: PLAY [loader=ready] / startSources(offset)
  playing --> stopped: PAUSE / offset = position; stopSources; savePos
  playing --> playing: SEEK(t) / stopSources; startSources(t)
  stopped --> stopped: SEEK(t) / offset = t
  playing --> stopped: TRACK_CHANGED / CONTEXT_LOST
```

**Invariants (from AUDIO.md, must survive every refactor):** both A/B sources start on the
**same context sample** (phase lock) · start/stop use the declick ramp (`DECLICK = 12 ms`) on the
tap gains, never on source timing.

## 4. Transport

The central machine. Owns "what is driving the graph right now".

**Built (Phase 3):** the table is [`src/daw/engine/transport-fsm.ts`](../../src/daw/engine/transport-fsm.ts)
(pure, import-free); `engine.ts` holds one `_tp` and every change goes through `tp(event)`.
The five fields that used to be set independently are **read-only views** of it:

| View (old field) | Is |
| --- | --- |
| `playing` | `tag = lab` |
| `sequencePlaying` | `tag = seq`, or a bounce whose own sequencer runs |
| `transportMode` | `"sequence"` when the sequencer runs, else `"track"` |
| `arrangeMode` | the sequencer's source is the arrangement (no longer lingers after a stop, a bounce or an abandoned record arm) |
| `bouncing` | `tag = bouncing` |

Checks: `check:transport-fsm` (84 state × event cells against a hand-written table, the views,
the paths); `check:offline-bounce` #11 (user verbs pressed mid-render are rejected, audit B8).

```ts
type TransportState =
  | { tag: "stopped" }
  | { tag: "lab" }                                  // the A/B track player
  | { tag: "seq"; source: "clip" | "arrange" }      // the lookahead scheduler, count-in included
  | { tag: "bouncing"; seq: "arrange" | null };     // a bounce owns it; `seq` = its own sequencer
```

```mermaid
stateDiagram-v2
  [*] --> stopped
  stopped --> lab: LAB_PLAY
  lab --> stopped: LAB_STOP
  stopped --> seq: SEQ_PLAY(clip | arrange)
  seq --> seq: SEQ_PLAY / re-anchor or switch source
  seq --> stopped: SEQ_STOP
  stopped --> bouncing: BOUNCE_START
  bouncing --> bouncing: SEQ_PLAY / SEQ_STOP (by bounce)
  bouncing --> stopped: BOUNCE_END
  note right of bouncing
    every user event is Rejected here
    (replaces the "if bouncing return" guards)
  end note
```

**Who's asking.** Events carry `by: "user" | "bounce"`. The bounce's one call into the transport
(`playSequence(span.start, "arrange")` in `renderMixOffline`) is wrapped in `_byBounce`;
everything else is a user. `_offline` can't tell them apart — it's set for the whole render,
user clicks included, which is how B8 happened.

**Rejected vs illegal.** A user event mid-bounce is *rejected*: expected, ignored (`VERB` is the
permission-only event for preview, seek, record and cursor verbs). *Illegal* is a bug and throws
in dev: `SEQ_PLAY` or `BOUNCE_START` while the lab plays, `LAB_PLAY` while the sequencer runs —
the caller must stop the other source first (that ordering *is* the mutual exclusion), and the
bounce pauses the lab and stops the arrangement before `BOUNCE_START`.

**Deliberately not in this machine** (the old target folded them in; they stay their own):
- **Library preview** (§12) is an audition layer — it plays over the arrangement, as it always
  has; it is only *gated* here (`VERB`, rejected mid-bounce).
- **Recording / arming** (§7) and the **launch queue** (§5). `take ⇒ arrangement playing` is
  §7's invariant.
- **Count-in** is `seq:arrange` with the anchor in the future (`inCountIn()`), not a tag.

**Invariants (enforced):** exactly one source drives `sum` (lab xor sequencer — no state has
both, and reaching one from the other without a stop is illegal) · nothing a user does reaches
a bounce's file · the clock-down handling of §1 stops whatever the views say is playing · the
stopped cursor is `insertBeat`; the playing cursor is `currentBeat()` (one cursor, AUDIO.md).

## 5. Launch quantize queue

**Built (Phase 3):** [`src/daw/engine/launch-fsm.ts`](../../src/daw/engine/launch-fsm.ts) —
the queue and its boundary math, pure. `launchQuant` (beats, 0 = off, persisted
`ain-launch-quant`); the engine holds `_launch` and dispatches through `launch(event)`.
Checks: `check:launch-brace` (the boundary math — every case of the old copied self-check, now
against the real function — the wrap distance, the queue table); `check:launch-live` (the real
scheduler: when each jump fires on the audio clock, and where it lands).

```ts
type LaunchState =
  | { tag: "none" }
  | { tag: "queued"; target: number; boundary: number /* shown beat, for the UI */; due: number /* clock beat */ };
```

```mermaid
stateDiagram-v2
  [*] --> none
  none --> queued: QUEUE(target) [playing, quant>0] / boundary = nextQuantBoundary, due = clock + beatsUntil
  queued --> queued: QUEUE(target2) / replace target, keep boundary
  queued --> queued: REAIM / the clock re-anchored (tempo, brace engage / edit): boundary + due re-derived
  queued --> none: FIRE (clock ≥ due) / doSeek(target)
  queued --> none: CANCEL (stop · fresh play · quantize off)
```

**Fired on the clock, not the folded playhead (audit L1).** `due` is the scheduler clock's
unfolded beat (`anchorBeat + elapsed / beatDur`) at which the boundary arrives: the forward
distance from the playhead, *across the wrap* (`beatsUntil`). Comparing the folded playhead with
a boundary that is the loop wrap (shown as the brace start) was always true inside the brace —
it fired on the next tick, half a beat early.

**Re-aimed on every re-anchor.** A tempo change, brace engage / disengage (`reseatTransport`) and
a brace edit (`rematerializeTransport` → `_doSeek`) all restart the clock's beat domain, so a
queued launch is re-derived there from the shown beat under the new tempo / brace, keeping its
target.

**Invariants:** at most one pending launch · fires in the scheduler tick (T1) or audio thread
(T2), never from UI code · fire happens *before* the window is scheduled (kept) · firing an
empty queue is illegal (throws in dev). **Still open:** it fires on the first 25 ms tick past
its boundary and re-anchors at that tick's `currentTime` — up to one tick late (10–20 ms
measured). Firing *at* the boundary inside the lookahead window is a timing change you'd hear,
so it gets its own PR with an ear check.

## 6. Loop brace

**Built (Phase 3):** [`src/daw/engine/brace.ts`](../../src/daw/engine/brace.ts) — pure geometry
(`normalizeBrace`, `activeBrace`, `foldIntoBrace`) and the hand-off rule, used by both setters
(`setArrangementLoop`, `setLoop`) through `handOverBrace`. The brace is data
(`arrangement.loop {on, start, end}`, persisted) plus the transport's `loopOn`; it folds the
transport only when both are on. Checks: `check:launch-brace`.

```mermaid
stateDiagram-v2
  state "what a brace change does to a running arrangement — braceAction(before, after)" as Brace {
    [*] --> off
    off --> on: engage / reseat (keep the lookahead, hand audio over)
    on --> off: disengage / reseat
    on --> on: geometry moved / rematerialize (flush + re-schedule from the shown beat)
    on --> on: same geometry / none (pointermove that didn't move the snapped brace)
  }
```

**Focus** (`braceFocus`) stays a plain flag: on with Select Loop / a brace keyboard edit / a
click on the brace body, off when something else is clicked. It has no transitions worth a
table.

**Invariants:** `start < end`, both ≥ 0, at least a 16th long (`normalizeBrace`) · geometry edits
that don't move the snapped brace are no-ops · reseat never flushes the lookahead; rematerialize
always does · either one re-aims a queued launch (§5) · a bounce forces brace-off for its
duration and restores it (`loopOn` is a `GRAPH_FIELDS` entry — B3).

## 7. Recording

**Built (Phase 3):** the table is [`src/daw/engine/record-fsm.ts`](../../src/daw/engine/record-fsm.ts)
(pure, import-free); `engine.ts` holds one `_rec` and every change goes through `rec(event)`.
Six fields that were set by hand — `recording`, `recordArming`, `_recMode`, `_recTrackId`,
`_recTarget`, `_recCapturing` — are **read-only views** of it. The take's *data* stays in the
engine: `_recChunks`, `_recOpen` (held MIDI notes), `_recStartBeat`, `_punchStarted`, the live
peaks. Count-in → capture still happens in `schedTick` via `maybeStartAudioCapture()`
(clock-accurate), now as the `CAPTURE` event.

Checks: `check:record-fsm` (35 state × event cells against a hand-written table, the views, the
R1 paths); `check:record-take` (takes end to end on Chromium's fake mic, with the invariant
sampled every 10 ms); `check:record-arming` (the arming paths through the real UI).

```ts
type RecordState =
  | { tag: "idle" }
  | { tag: "arming"; gen: number; trackId: string }            // audio: awaiting mic + capture graph
  | { tag: "taking"; mode: "midi"; trackId: string; clipId: string }
  | { tag: "taking"; mode: "audio"; trackId: string; capturing: boolean }; // false = count-in
```

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> arming: ARM (● on an audio track)
  arming --> idle: ARM_CANCEL (● / ■ / bounce / wipe / input refused)
  arming --> takingAudio: TAKE_AUDIO(gen) [same arm, transport rolling]
  idle --> takingMidi: TAKE_MIDI [transport rolling]
  takingAudio --> takingAudio: CAPTURE (clock passed the count-in)
  takingAudio --> idle: FINISH (● / transport stop) / bake clip
  takingMidi --> idle: FINISH / commit held notes at the stop beat
  note right of arming
    the request may never resolve —
    ● and ■ must always cancel (R1);
    a late answer is "stale", not a take
  end note
```

**Bug R1 (fixed, then corrected, now structural):** `beginRecord()` awaited `enableInput()` and
`ensureAudioCaptureGraph()` with no arming state, so ■ / a bounce during the permission prompt
couldn't cancel it; the first fix disabled the button, which left a hung prompt with no way out.
Now ● **and** ■ while arming cancel it, the button is never disabled — and the arm's `gen` lives
*in the state*: an answer from a cancelled (or older) arm is `stale` by construction, where it
used to depend on comparing a counter by hand after each await.

**Rejected vs illegal.** `stale` is expected (the prompt can hang for minutes, then answer).
*Illegal* throws in dev: a second take while one is open, capturing into a MIDI take, finishing
an arm (it's cancelled) or cancelling a take (it's finished).

**No `finishing` state** (the old target had one): baking is synchronous — chunks arrive as port
messages on the main thread, so none can land mid-bake; persisting the take to IndexedDB is
async but nothing waits on it.

**Invariants (enforced):**
- **A take exists ⇒ the arrangement is playing.** Asserted in dev after every record *and*
  transport move. `beginRecord` starts the arrangement first and opens the take only once it
  rolls; `stopSequence` finishes the take *before* the transport stops (it used to stop first);
  switching the sequencer to the piano-roll clip, the lab player's play (via `stopSequence`)
  and a bounce (via `stopArrangement`) all end the take first.
- One take at a time · `pushUndo` once, on `arming → taking` / `idle → taking` · audio chunks
  only count while `capturing` · held MIDI notes are committed at the stop beat (notes aren't
  opened during the count-in) · capture never allocates on the audio thread (Phase 2 ring).
- A device or buffer-size change mid-take rebuilds the capture graph and the take carries on:
  the worklet's `capturing` flag is derived from the state, not saved and restored.

## 8. Audio input device

**As-is** — `inputStatus: "idle" | "pending" | "live" | "denied" | "unsupported"`
(`engine.ts:2467`), `_inputStream`, `_inputOpenGen` (generation counter cancels stale opens —
good), auto-retry once without a pinned device on `NotFoundError`/`OverconstrainedError`
(`openInput`, `engine.ts:2937-3000`). Monitor path is separate (`syncInputMonitor`): off · dry (monitorBus) · through fx (a
monitor-only copy of the armed track's chain → monitorBus); rebuilt on arm/prefs change, not a
state of the input machine.

**Target** — keep the shape (it's already nearly an FSM), make it a union and add `lost`:

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> unsupported: no getUserMedia
  idle --> pending: OPEN
  pending --> live: stream [gen current]
  pending --> pending: device gone / retry with default (once)
  pending --> denied: NotAllowedError
  pending --> unsupported: NotSupportedError / TypeError
  live --> lost: track ended / devicechange removed it
  lost --> pending: REOPEN
  live --> idle: CLOSE / teardown
  denied --> pending: OPEN (user retries after fixing permission)
```

**Invariants:** at most one live `MediaStream` · stale opens stop their tracks · `lost` forces
Recording to `finishing` (don't keep "recording" silence).

## 9. Web MIDI access

**As-is** — `midiStatus` (string, `engine.ts:2048`), `_midiAccess`, `_midiEnable` (in-flight
promise dedupe — good), `onstatechange` rewires inputs (`engine.ts:2067-2104`).

**Target:** `idle → requesting → granted(inputs) | denied | unsupported`; `granted` self-loops on
`statechange`. Type `midiStatus` as a union (it's a bare `string` today).

## 10. Worklet / WASM module loading

**As-is** — memoized promises `_captureWorkletReady`, `_spectralWorkletsReady` that reset to
`null` on failure to allow retry (`engine.ts:3241-3284`). Dev cache-busting via
`workletModuleUrl`. Four spectral modules load as one all-or-nothing `Promise.all`.

**Target** (Phase 1 adds the WASM module):

```mermaid
stateDiagram-v2
  [*] --> unloaded
  unloaded --> loading: ENSURE
  loading --> ready: addModule ok + WASM compiled
  loading --> failed: error
  failed --> loading: ENSURE (retry)
  ready --> unloaded: CONTEXT_CLOSED (modules die with the ctx)
```

Per module, not all-or-nothing: a failed `centinel` shouldn't take `cliplim` down.
**Invariants:** a device node is only constructed when its module is `ready` · `ready` is per
`AudioContext` (a new context starts `unloaded`).

### 10a. Rust/WASM DSP loading (plan 2.6, as built)

`src/daw/dsp-wasm.ts`. The custom devices exist only as Rust/WASM (the JS processors and the
`?dsp=` switch were retired in plan 2.6). Two layers: the **module** (compiled once per page) and
the **shim** registration (per `AudioContext`). `ensureSpectralWorklets()` awaits
`ensureWasmDsp(ctx)`, so by the time FxChain builds a device it's settled.

```mermaid
stateDiagram-v2
  direction LR
  [*] --> compiling: loadDspModule() — compileStreaming, else fetch+compile (once per page)
  compiling --> shimLoading: module ok
  shimLoading --> ready: addModule(wasm-device-processor.js) ok (once per ctx, WeakMap)
  compiling --> unavailable: fetch/compile failed / failure recorded, listeners notified
  shimLoading --> unavailable: addModule failed / failure recorded, listeners notified
  unavailable --> compiling: a later ensureSpectralWorklets() retries
  ready --> ready: build device → wasmProcessorFor() → "ain-<device>-wasm" + {module}
  unavailable --> unavailable: build device → passthrough (in → out)
```

`dspStatus()` / `onDspStatus()` expose the state; `DspUnavailableBanner` (top of the studio) shows while
it's `unavailable` and clears if a retry succeeds.

Per node, inside the worklet (`wasm-device-processor.js`): `instantiating → running → (silent
on trap or non-zero status) | retired (dispose → process returns false)`.

**Invariants:** a WASM node is only constructed with a compiled module in hand **and** the shim
registered in that node's context (`wasmProcessorFor(device, ctx)` returns null otherwise →
passthrough) · a *loading* failure degrades to passthrough **with the notice shown**, never to
silence and never silently; a *runtime* trap silences only that node and reports `{type:"error"}` (it can't be
swapped mid-stream without a click) · the shim never throws from `process()` · after `ain_init` the instance's memory never
grows (sealed allocator), so the shim's views stay valid.

## 11. Bounce

**Implemented (Phase 5, offline)** — `bouncing`, `bounceId`, `bounceProgress`, `bouncePhase`
(`idle | rendering | writing`), `_bounceCancelled`, `_offline`, `lastBounceReport`
(`renderMixOffline`, `bounceMix`, `cancelBounce` in `engine.ts`; the export stage in
`export-wav.ts` → `dsp/crates/ain-export`). The runner swapped; the states are the target's.

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> idle: BOUNCE [no span] / error "turn on the brace"
  idle --> preparing: BOUNCE(range, format) [span valid] / stash live graph, seed rng, collect acks
  preparing --> rendering: WASM registered → graph + strips built → kits / presets / warps ready
  preparing --> idle: CANCEL / restore live graph
  rendering --> rendering: suspend step / schedTick + fxTick, await worklet acks, resume
  rendering --> cancelling: CANCEL
  cancelling --> idle: next step / leave the context suspended (dropped), restore, write nothing
  rendering --> writing: render complete (audio clock) / restore live graph, trim latency
  writing --> done: Rust export: meter + encode → download, cache .ain preview
  writing --> failed: export error (module unavailable — no JS fallback)
  done --> idle: report shown
  failed --> idle: error shown
```

**Invariants:** every live field the render touches (`GRAPH_FIELDS`) is stashed and restored on
every exit path — the live context, master node and FX ticker come back unchanged · count-in,
metronome and loop brace are only ever set on the offline copy, so they can't leak · cancelled
bounces write nothing · `bounceId` scopes UI to its own bounce · while rendering, nothing
outside the bounce moves its transport (`stopArrangement` / `stopSequence` no-op, `noteOn`
ignored) · lossless end-to-end: float render → Rust export (fixes B1) · the file starts on the
downbeat (chain latency rendered extra and trimmed).

## 12. Library preview

**As-is** — `_libPreview: { bufId, src, gain, startedAt } | null`; stopped by arrangement play,
toggle, and explicit stop (`previewLibrary` / `stopLibraryPreview`, `engine.ts:5970-6014`).

**Target:** folded into Transport as `previewing` (§4). Ended naturally → `PREVIEW_END`.

## 13. Undo / redo

**As-is** — `_undo`, `_redo` stacks of `{a: structuredClone(arrangement), masterVol, scope}`,
`UNDO_MAX = 60`; coalescing via `_coalesceKey` + `_coalesceAt` with a 1.2 s window
(`engine.ts:6964-7037`). Scopes (`"arrange"`, `"content:<clipId>"`) let the editor pane prefer
content undos.

**Coalescing machine (keep the semantics, document them):**

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> gesture: pushUndoCoalesced(k) / push snapshot, key=k
  gesture --> gesture: pushUndoCoalesced(k) [<1.2s since last] / refresh time only
  gesture --> gesture: pushUndoCoalesced(k2≠k) / push snapshot, key=k2
  gesture --> idle: pushUndo (discrete) / UNDO / REDO / >1.2s gap
```

**Target (D5):** stack of **patches** (inverse ops), same scopes and coalescing rules.
**Invariants:** any new edit clears redo · undo restores arrangement **and** master volume
together · a coalesced gesture is exactly one undo step.

## 14. Synth voice

**As-is** — `VoiceHandle {vg, r, oscs, vf, noiseSrc?, sampleSrc?, lfos?, oneShot?}`;
`startVoiceAt(midi, vel, when)` / `releaseVoice(h, when, instant?)`; live voices keyed
`"<channel|_>:<midi>"` in `_liveVoices`; scheduler voices in `_seqVoices`.

```mermaid
stateDiagram-v2
  [*] --> scheduled: startVoiceAt(when > now)
  scheduled --> sounding: ctx time reaches when
  sounding --> releasing: releaseVoice(t) [!oneShot] / cancelAndHold + exp decay (r/3)
  sounding --> releasing: oneShot end reached
  releasing --> stopped: ~6 time constants / sources stop
  sounding --> stopped: releaseVoice(instant) / hard stop (transport stop, panic)
  scheduled --> stopped: releaseVoice(instant)
```

**Invariants:** every started voice is in exactly one registry (live or sequenced) until stopped ·
note-off for a `oneShot` is ignored · hard stops still use the declick ramp.

### 14a. Live-MIDI destination (studio gate)

Added 2026-12-11 (`7fd41a5`). Before a live `noteOn` reaches §14, the engine resolves a
destination channel and decides whether anything sounds at all. `studioOpen` is a two-state flag
owned by `ArrangementPage` (`engine.setStudioOpen(true)` on mount, `false` on unmount); it's in
the debug snapshot.

```mermaid
stateDiagram-v2
  direction LR
  [*] --> lab
  lab --> studio: setStudioOpen(true) / panicGlobalLabVoices() (instant-release every "_:" voice)
  studio --> lab: setStudioOpen(false)
  state lab {
    [*] --> labNote
    labNote: noteOn → liveCid() → track voice if any, else Audio Lab global patch
  }
  state studio {
    [*] --> resolve
    resolve: cid = explicit channel ?? armed midi/drum ?? selected midi/drum
    resolve --> plays: studioMidiDest(cid) — track exists and kind is midi | drum
    resolve --> silent: no cid, or not midi/drum — noteOn returns before ensureCtx()
  }
```

**Invariants:** in the studio a live note never falls through to the Lab patch (that fallthrough
was the empty-session "ghost synth") · an armed **audio** track never takes keys — `liveCid` skips
it, so selection or nothing decides · selected-but-unarmed midi/drum still plays (Live behaviour) ·
entering the studio leaves no Lab voice sounding.

**Target:** folds into the Phase 3 input-routing module as an explicit `LiveMidiRoute`
(`lab | studio`) owned by the router, not a flag set from a component effect.

## 15. FX chain rewire

**Implemented (R2 fix)** — `FxChain.wire()` schedules a 12 ms raised-cosine fade-out on the
ducker, then `scheduleRewire()` waits until `ctx.currentTime` has passed the fade's end (re-arming
the timer if the main-thread timer beat the audio clock), runs `connectAll()` from the current
`live` order, retires removed devices (`_retiring`), and fades in over 20 ms. Edits during a
pending rewire only mutate `live` / `_retiring` and join that rewire. `instant` (load, dispose)
or a non-running context rewires synchronously. Previously the disconnect ran in the same call
that scheduled the duck.

**Target**

```mermaid
stateDiagram-v2
  [*] --> stable
  stable --> ducking: ADD / REMOVE / MOVE / SET_DEVICES / duck → 0 over ~8 ms
  ducking --> rewiring: duck complete (timer ≥ ramp time)
  rewiring --> restoring: connections rebuilt
  restoring --> stable: un-duck → 1
  ducking --> ducking: another edit / coalesce into one rewire
```

**Device instance lifecycle** (R6 — missing today: removed devices are never disconnected or
released, and worklet processors run forever):

```mermaid
stateDiagram-v2
  [*] --> live: build(ctx)
  live --> detaching: REMOVE / SET_DEVICES (dropped)
  detaching --> disposed: after duck / disconnect in + out, post "dispose" → process() returns false
  disposed --> [*]
```

**Invariants:** the graph is never cut while the chain output is audible · every removed device
reaches `disposed` (no orphans still connected downstream) · a disposed worklet processor returns
`false` so the browser can collect it · bypass never rewires (in place via `apply`) and off is the
dry signal exactly (exact dry/wet ramps where a device has no dry path of its own — audit B4) ·
bursts of edits produce one rewire.

## 16. Persistence / save

**Implemented (R4 fix)** — `data/arrangement-persistence.ts` (`ArrangementPersistence`), owned by
the engine as `_persist`; `saveArr()` → `markDirty()` (400 ms debounce) → IndexedDB `ain-studio/docs`.
Boot copy still loads synchronously from legacy `localStorage`; `hydrate()` (kicked off in the
engine constructor) swaps in the IndexedDB doc unless an edit already happened, and the first
successful save deletes the legacy key. Writes are held while `hydrating`. `pagehide` /
`visibilitychange:hidden` flush. UI: `AutosaveBanner` (retry · save .ain). *Previously:* one
JSON blob in `localStorage`, quota errors swallowed. Audio lives in IndexedDB
(`data/audio-store.ts`). `.ain` files can be bound to a `FileSystemFileHandle` for save-in-place
(`_projectFile`).

**Target (D4)**

```mermaid
stateDiagram-v2
  [*] --> hydrating
  hydrating --> clean: IDB read done [no edits, nothing to migrate]
  hydrating --> dirty: edited meanwhile / legacy LS doc to migrate
  clean --> dirty: EDIT
  dirty --> saving: debounce elapsed / write IndexedDB
  saving --> clean: ok
  saving --> dirty: EDIT during save / save again after
  saving --> failed: quota / IO error
  failed --> saving: RETRY / user frees space
  note right of failed
    UI shows a persistent banner;
    offer "Save .ain to disk" as escape hatch
  end note
```

**Invariants:** no write before hydration resolves · a failed save is never silent · the UI can always tell clean / dirty / failed ·
`.ain` save-in-place uses the same machine with a file-handle writer.

## 17. Timeline pointer gestures

**As-is** — already an explicit machine: `type Drag` (discriminated union on `mode`) in
`components/arrangement/Timeline.tsx:47-65`, held in `drag: useRef<Drag>(null)`. Traced at commit
`9d5a259`. This is the pattern the engine machines are moving toward; keep it.

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> pan: middle button · or ⌘/Ctrl+⌥ + left
  idle --> braceEdge: ruler · on a brace grip
  idle --> braceMove: ruler · on the brace body (no ⇧/⌘)
  idle --> braceDraw: ruler · ⇧
  idle --> seek: ruler · otherwise
  idle --> slip: clip body · ⇧+⌥
  idle --> resize: clip right edge
  idle --> move: clip body (⌥ = duplicate on first move)
  idle --> marquee: empty lane · left button
  pan --> idle: up / cancel
  seek --> idle: up / cancel
  braceDraw --> idle: up / cancel
  braceEdge --> idle: up / cancel
  braceMove --> idle: up / cancel
  slip --> idle: up / cancel
  resize --> idle: up / cancel
  move --> idle: up / cancel
  marquee --> idle: up / cancel
```

| Mode | Entered when (pointer-down) | On move | On up | Undo |
| --- | --- | --- | --- | --- |
| `pan` | middle button, or ⌘/Ctrl+⌥+left | scrolls view | — | — |
| `brace-edge` | ruler, within `BRACE_GRIP` px of start/end | `setArrangementLoop` | — | not undoable (loop edits aren't in undo) |
| `brace-move` | ruler, on brace body, no ⇧/⌘ | slides brace once `moved` | if never moved → `selectLoopContents()` | not undoable |
| `brace-draw` | ruler + ⇧ | draws anchor→pointer, focuses brace | — | not undoable |
| `seek` | ruler, otherwise (⌘ = unquantized) | `seekArrangement` (respects launch quantize) | — | — |
| `slip` | clip body + ⇧⌥ (not an edge) | `setClipSlip` | — | `pushUndoCoalesced("slip:<clip>")` inside the engine |
| `resize` | clip right edge (⌥ = stretch for audio) | resize/stretch | — | `pushUndo()` once on first move |
| `move` | clip body; `multi` when part of a selection; `dup` if ⌥ | duplicates on first move if `dup`; moves clip or whole selection, across tracks | — | `pushUndo()` once on first move |
| `marquee` | empty lane, left button | time selection + clip marquee | if never moved → set insert marker + clear selection | — |

**Invariants:** at most one gesture (`drag` is a single slot) · right-click never starts a gesture
(context menu owns it) · move/resize snapshot undo exactly once per gesture.
**Note:** `onPointerCancel={onPointerUp}` — a cancelled gesture keeps what it already applied (edits
are live during the drag) rather than reverting. Revisit if that ever bites (e.g. touch cancel).

## 18. Piano roll pointer gestures + lane mode

**As-is** — explicit union `type Drag` in `components/piano-roll/PianoRoll.tsx:62-73`.

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> pan: Space held · or middle button
  idle --> play: key gutter · left (⇧ = select pitch row instead)
  idle --> vel: velocity lane open
  idle --> auto: vibrato lane · on/at a breakpoint (adds one if empty)
  idle --> autoDraw: vibrato lane · ⌘/Ctrl
  idle --> resize: note right edge (selected) · or draw-mode click (creates the note first)
  idle --> move: note body (⌥ = duplicate)
  idle --> marquee: empty grid · left (⇧ = add to selection)
  autoDraw --> autoDraw: sweep paints breakpoints
  auto --> auto: re-locate index after sort
  pan --> idle: up
  play --> idle: up / auditioned note stops
  vel --> idle: up
  auto --> idle: up
  autoDraw --> idle: up
  resize --> idle: up / commit
  move --> idle: up / commit
  marquee --> idle: up
```

| Mode | Commit path | Notes |
| --- | --- | --- |
| `move` / `resize` | `commit()` → `onCommit(clip)` → `engine.setClipContent()` → `pushUndoCoalesced("content:<clip>")` | a press that never moved (`!moved`) is a click: selection only |
| `vel` | `commit()` | sweeping paints a velocity ramp |
| `auto` / `autoDraw` | `commit()` | right-click or ⌥ on a breakpoint deletes it |
| `play` | — | audition while held (gutter keyboard) |
| `pan` / `marquee` | — | — |

**Lane mode** (separate small machine): `lane: { mode: "vel" | "vib"; open: boolean }`, switched by
the VEL / VIB / collapse tab buttons. The vibrato knobs render from `vibUi` state, synced in
`loadClip` and `setVibField` (see the lint fix in #36).

**Finding:** the union declares `{ mode: "create"; id }` but nothing ever assigns it — draw-mode
creation goes straight to `resize` with `moved: true`. Dead variant; delete when this file is next
touched.

## 19. FX rack device reorder drag

**As-is** — `DragState` + `dragRef` / `dragUi` in `components/FxChainRack.tsx:2090-2300`.

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> dragging: pointerdown on a device's drag handle (left button) / snapshot FLIP positions
  dragging --> dragging: pointermove / ghost follows, drop slot recomputed, FLIP siblings on slot change, edge auto-scroll
  dragging --> idle: pointerup / moveDevice(id, drop) only if drop ≠ from
  dragging --> idle: pointercancel / Escape / abort (no move)
```

**Invariants:** a new pointerdown tears down any orphaned session first (lost `pointerup`) · `from`
and `drop` share one coordinate system (index among the other devices), so `drop === from` is the
no-op slot · body `user-select` is restored on every exit. The actual graph change goes through
`FxChain.moveDevice` → the rewire machine in §15.

## 20. Smaller UI machines

**Pane focus** — `ArrangementPage.tsx:375-380`: `"timeline" | "editor"`, mirrored in `paneRef` for
key handlers. `onPointerDownCapture` on each pane sets it; opening an editor (double-click, fx chip)
focuses `"editor"`. It drives ⌘Z scope: in the editor pane, undo prefers that clip's
`content:` / slip / swing steps (§13).

**Floating window** — `audio-lab/FloatingWindow.tsx`: `idle → move | resize → idle` on the title bar
/ corner grip; rect persisted per window `id`. (Plain handlers since #36.)

**Context menu** — `components/ContextMenu.tsx` + `context-menu-bus.ts`, one host in `DawShell`:
`closed ⇄ open(request, activeIndex)`. Opens via `openContextMenu`; re-opening with the same
`anchor` toggles closed; closes on outside pointerdown, Escape, scroll or resize; arrows / typeahead
/ Enter move `activeIndex`. ⇧+right-click bypasses it (native menu).

**Audio-limits gate** — `ArrangementPage.tsx:309-345`: arming an **audio** track before
`engine.hasAudioAccepted()` stores the arm as a continuation (`acceptContinue`) and opens
`AudioAcceptSheet`; "done" saves acceptance (`acceptAudioLimits`) and runs the continuation. The
same sheet opens from the file menu in "reread" mode, which doesn't touch acceptance.

**Drum editors** — `DrumClipGrid.tsx` has no gesture state: click toggles a step, ⇧-click its accent,
each a commit. `DrumLaneEditor.tsx` has one small machine: the sample-trim handles,
`drag: null | "a" | "b"` (nearest handle on pointerdown → `onTrim` on move → null on up).
