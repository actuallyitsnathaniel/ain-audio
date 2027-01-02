# CLAUDE.md

DAW "session view" audio portfolio for `audio.actuallyitsnathaniel.com` — a dark, near-black,
Ableton-flavored UI with a working Web Audio engine at its center. **React 19 + Vite 8 + React
Router 7 + Tailwind 4 + TypeScript.** Deploys to Vercel. Routing comes from `react-router-dom` (v7); don't add the separate `react-router`
package alongside it.

## Commands

```bash
npm run dev        # Vite dev server, port 3000
npm run build      # Vite/esbuild → build/
npm run check:build-assets  # every worklet + .wasm emitted and referenced (CI, after build)
npm run lint       # eslint — zero errors AND zero warnings (CI runs --max-warnings 0)
npm run typecheck  # tsc --noEmit — zero errors (CI gate)
npm run check:docs # every ```mermaid block in docs/ + src/daw/*.md must parse (CI gate)
npm run check:context-fsm  # AudioContext lifecycle transition table, Node only (CI gate)
npm run check:transport-fsm  # transport transition table, Node only (CI gate)
npm run check:record-fsm     # record transition table, Node only (CI gate)
npm run check:launch-brace   # launch queue + loop brace math, Node only (CI gate)
npm run check:snapshot       # the UI snapshot store's contract, Node only (CI gate)
npm run check:render-reads   # no component reads ANY engine state during render — strict (CI gate)

# DSP regression: render every custom device × preset offline in Chromium, on the implementation
# that ships, compare to scripts/golden/dsp-golden.json (bit-exact). A deliberate DSP change → :update and commit
# the new golden in the same PR, saying why. :perf → ×realtime per device (docs/refactor/PERF.md)
npm run dsp:golden    # / dsp:golden:update / dsp:perf
npm run perf:studio   # studio repaint + MIDI-take main-thread load on generated sessions (needs dev server; PERF.md)

# Rust DSP (dsp/ → src/daw/dsp/ain_dsp.wasm, committed). See dsp/README.md.
npm run dsp:test      # native cargo test (alloc guard, denormal tail, precision specs) + clippy
npm run dsp:build     # rebuild + commit the .wasm with ANY dsp/ change (CI byte-compares)
npm run check:dsp-wasm-live   # WASM devices live + the 404 → passthrough + notice path (needs dev server)

# browser checks: real engine in Chromium, against a running `npm run dev`
# (needs .env.local — copy .env.example; the app throws without Sanity ids)
npm run check:fx-dispose && npm run check:record-arming && npm run check:record-take \
  && npm run check:launch-live && npm run check:ui-snapshots && npm run check:sched-cull \
  && npm run check:arrangement-persist && npm run check:fx-rewire-click \
  && npm run check:monitor-fx && npm run check:offline-bounce && npm run check:context-lifecycle \
  && npm run check:timeline-redraw && npm run check:idle-render && npm run check:fx-rack-ui \
  && npm run check:studio-panels && npm run check:studio-keys
```

CI (`.github/workflows/ci.yml`) runs typecheck, lint, build, `check:docs`, `check:context-fsm`, `check:transport-fsm`, `check:record-fsm`, `check:launch-brace`, `check:snapshot`, `check:render-reads`, the sixteen browser checks
and `dsp:golden` on every push and PR. `check:fx-rewire-click` exits 2 ("inconclusive") when the machine itself
has audio underruns; CI treats that as a warning, any other non-zero as a failure.
Browser checks drive the app's own engine via the dev-only `window.__ainEngine` hook —
never `import("/src/daw/engine.ts")` from a test (Vite can hand back a second instance).

## Architecture

The live site is **`src/daw/`**. Almost everything is there.

- **`engine.ts`** — vanilla Web Audio singleton (`export const engine`). One `AudioContext`, an
  equal-power dry/wet crossfade, level-match, a modular FX device system (`fx-devices.ts` registry +
  `fx-chain.ts` chains, per-track + master — see `src/daw/AUDIO.md`), RMS/peak metering,
  decoded-peak waveform cache, `localStorage` position persistence, and a preset synth. Pub/sub via
  `engine.on(event, fn)` / `engine.off(...)`; events (`EngineEvent`): `state | wet | fx | track |
  ready | synth | preset | transport | clip | midi | patch | arrange | select | save`.
  The arrangement itself persists to IndexedDB via `data/arrangement-persistence.ts` (save FSM,
  `AutosaveBanner` on failure).
- **`engine/`** — modules moving out of `engine.ts` (Phase 3, strangler; see its README).
  `context-fsm.ts` + `context.ts`: the AudioContext lifecycle. Create the context only through
  `ensureCtx()` (never `new AudioContext` / `ctx.resume()` / `setSinkId` directly): a lost clock
  (interruption, browser suspend, refused resume, device error) must stop the transport, and
  only the controller sees those events. `transport-fsm.ts`: one state for what drives the
  graph; `playing` / `sequencePlaying` / `transportMode` / `arrangeMode` / `bouncing` are
  read-only views. Change it only via `engine.tp()`, and gate any new user verb that touches
  the graph with `userVerb()` — mid-bounce the context and nodes are the offline ones.
  `record-fsm.ts`: idle · arming · taking(midi | audio, capturing); `recording` /
  `recordArming` are views, changes go through `engine.rec()`. A take exists ⇒ the
  arrangement is playing (asserted in dev): open a take only once the arrangement rolls, and
  finish it before the transport stops. `launch-fsm.ts` + `brace.ts`: the launch-quantize
  queue fires on the scheduler clock (distance measured across the loop wrap) and is re-aimed
  on every re-anchor — any new code that moves `_seqAnchorTime` calls `reaimLaunch()`.
- **Rust/WASM DSP** (`dsp/`, [dsp/README.md](dsp/README.md)): the custom devices in Rust, one
  `ain_dsp.wasm`. **The Rust is the reference** ([ADR-0003](docs/adr/0003-precision-over-parity.md),
  precision over parity): `f64` throughout, an `f64` real FFT, judged by precision specs against the
  math. cliplim, speccomp, impartialer and centinel exist **only** in Rust (the JS processors
  were retired, plan 2.6). `dsp-wasm.ts` compiles the module once and registers
  `worklets/wasm-device-processor.js` (the generic shim) per AudioContext; if it can't load, the
  devices pass audio through and `DspUnavailableBanner` (top of the studio) says so. Audible design
  changes go in their own PRs with an ear check.
- **Bounce** (`renderMixOffline` / `bounceMix`, `src/daw/AUDIO.md`): offline render on an
  `OfflineAudioContext` (context swapped in, `GRAPH_FIELDS` restored), then the Rust export stage
  `dsp/crates/ain-export` via `export-wav.ts` (BS.1770-4 loudness, true peak, TPDF dither, WAV).
  Anything new that's random, timer-driven or posts to a worklet must stay deterministic offline
  (`rng.ts`, `_offline` guards, acked `postToDevice`) — `check:offline-bounce` catches it.
- **Hooks** (`src/daw/hooks/`): `useTransport()`, `useLab()`, `useArrangement()`, `useEdit()`,
  `useMixer()`, `useTrackFx(id)`, `useSession()`, `useSaveState()`, `useInstrument()`,
  `useKeys()`, `useHeldNotes()`, `useLibrary()` and `useProject()` — snapshots over
  `useSyncExternalStore` (`engine/snapshot.ts`), the ONLY way render reads engine state. A view that reads something drifting on its own
  (`ctx.outputLatency`, a frame-time average) uses `eventStore` — rebuilt once per event, never
  between — because a read-every-time compare would hand React a new object on back-to-back
  reads; values that change every frame don't go in a snapshot at all (write them to the DOM
  from a rAF loop through `dom-write.ts`, like `LiveUiMetrics` in the prefs panel).
  A value-compared snapshot re-reads its view per subscriber per event, so **keep each view
  small**: the mixer is split (master vs one track's chain) because one view of every chain
  cost 0.9 ms a read at 99 devices, ~60 events/s while a knob turns. The arrangement is the engine's
  **live** tree behind a versioned handle (`versionedStore`: a new handle per arrange/clip event,
  never copied — copying it was 8x slower, 01-AUDIT P4), typed `DeepReadonly`: read-only by type
  only, so engine setters that store a UI-provided object `structuredClone` it, and a component
  edits a `mutableCopy()`, never the snapshot. Parameterized reads are precomputed in the view
  (`useLibrary().imports[bufId]`, `laneSeconds["kit:lane"]`, `audioLoops[clipId]`). Also
  `useRafLoop(fn)` (rAF loop with a stall fallback) and `useMediaQuery(q)`. `useEngine` (subscribe
  + re-render) is gone (02-PLAN 3.4). **In render, read the snapshot hooks — never `engine.*`**:
  `check:render-reads` is strict and fails the build on ANY engine member read during render.
  Handlers, effects and rAF callbacks may read the engine — they want the live value. A new piece
  of engine state the UI shows goes into a view (and its event into the store's list).
- **Shell**: `DawShell` (fixed transport bar + audio-reactive bg canvas + sets the default track)
  wraps both the home and the project route.
- **Home sections**: `Hero`, `ContactSection` (hire), `ProjectsSection`, `PressSection` (assembled
  by `DawHome`). There is no Audio Lab section on the home page any more.
- **Lab player** (the phase-locked A/B track player, `engine.play/pause/toggle`): lives on JLM's
  project page (`DawProjectPage` → `ProjectLab`: `PlayButton`, `Waveform`, `ABDial`, `Spectrum`,
  `LabErrorBanner`) and the transport bar's mini transport. The old home-page Audio Lab
  (`AudioLab.tsx`, with its `RollLab` piano-roll demo) was deleted; `components/audio-lab/` now
  holds only what the studio and the project page use (`FxRack`, `Instrument`, `ABDial`, …).
- **Primitives**: `components/{Knob, LevelMeter, Spectrum, Waveform, DeviceShell, SectionHead,
  RoleChip, PlayButton, TimeReadout, TrackSection, Discography}`.
- **Data** (typed, art via Vite imports): `src/daw/data/{projects, discography, site, tracks}.ts`.
- **Shared utils**: `src/daw/lab-utils.ts` (`loadLabEntry`, `scrollToId`, reusable class strings),
  `src/daw/lab-time.ts` (`fmtTime`, `labDuration`).

**Routing** ([src/main.tsx](src/main.tsx), all lazy except `/` and `/secret`): `/` →
[src/routes/root.tsx](src/routes/root.tsx) (DAW home); `/projects/:projectId` →
[src/routes/music/project-page.tsx](src/routes/music/project-page.tsx) (→ `daw/DawProjectPage`);
`/studio` → `routes/studio.tsx` (the arrangement / session DAW, `ArrangementPage`; `/beatmaker`
redirects here); `/events`; `/worship`; `/usage-and-ai-policy`; `/disclaimer`; `/secret`. Every
route except `/secret` renders inside `DawShell`.

**Old code is deleted.** Under `src/components/` only `seo` (every route) and `loader.tsx`
(`main.tsx` Suspense fallback) remain; the old navbar, footer and video background are gone.
The previous home/about/projects-strip and the per-artist `routes/music/projects/*.tsx` pages were
removed. Don't go looking for them or recreate those patterns; build new UI in `src/daw/`.

## Conventions & gotchas

- **Tailwind 4**: design tokens live in `@theme` in [src/index.css](src/index.css). `tailwind.config.js`
  is legacy and ignored — don't add theme values there.
- **Mobile breakpoint is `max-[767px]`** (matches `useMediaQuery("(max-width: 767px)")`). Secondary
  layout breakpoint at 980px.
- **Worklet / WASM URLs: write `new URL("./worklets/x.js", import.meta.url)` literally at the
  call site** (then pass it to `workletModuleUrl`). Vite only emits an asset for that exact
  pattern; a URL built from a variable works in dev and ships a production build without the
  file. `npm run check:build-assets` (CI) fails if any worklet or `.wasm` isn't emitted.
- **Build (esbuild) does not typecheck.** `npm run typecheck` does, and it must stay at zero errors —
  typecheck, lint and build are all CI gates.
- **Lint enforces React purity** (`react-hooks` v7): no `ref.current = x` or `performance.now()`
  *during render*. See `hooks/useRafLoop.ts` and `TransportBar.tsx`'s `CpuMeter` for the accepted
  patterns (assign refs in an effect; lazy-init refs).
- **Effects are for real external sync only** (audit U4). Before writing `useEffect`, use the
  better tool: compute it during render (derived state — e.g. ClipEditor's effective drum lane);
  reset with a `key`; do it in the event handler that causes it; read engine state through a
  snapshot hook; tie a listener / subscription to its element with a React 19 **ref callback that
  returns its cleanup** (stable via `useCallback`) — menus' Esc / outside-click, window key
  handlers, the studio lifecycle on its root `<main>`. A "latest value" ref is set where the value
  is set (FileMenu's `setBusyNow`) or captured when the gesture starts (FxChainRack's drag), never
  synced by an effect. `useRafLoop(fn)` passes `rendered` for "redraw after a re-render".
- **Canvas/SVG read `--accent` at runtime** via `getComputedStyle`, so theme changes are live.
  Meters/waveform/spectrum are **imperative ref-driven**, not React-state-driven — don't convert them.
- **The timeline canvas repaints only when poked** (audit P6): every frame while something moves
  on its own (playing, recording/arming, a drag, a queued launch — the `moving` test in
  `Timeline.tsx`), otherwise on an engine event, canvas input, a key, a resize or a re-render, plus
  a 2 fps idle redraw. If you draw something new that changes without any of those (an
  animation, async data without an event), add it to `moving` or poke `dirty` — or it lags up to
  500 ms. `check:timeline-redraw` guards the rates. The studio has a fixed height on desktop (P5):
  don't let content grow the page — the timeline owns vertical scroll.
- **rAF loops write the DOM through `dom-write.ts`** (audit P8): `writeText` / `writeStyle` skip
  a write when the value is unchanged, and `pct()` rounds meter positions to 0.01%. A bare
  `el.textContent = …` or `el.style.x = …` every frame keeps the stopped studio rendering every
  frame (it was 2480 DOM mutations in 2 s). The background canvas's ambient mode runs at 15 fps;
  only live audio gets 60. `check:idle-render` guards it.
- **Live MIDI in the studio only plays MIDI/drum tracks.** `ArrangementPage` calls
  `engine.setStudioOpen(true)` on mount (`false` on unmount); while open, `noteOn` returns early
  unless the destination (explicit channel → armed → selected) is a midi/drum track, and opening
  panics leftover Audio Lab voices. Outside `/studio` the Lab's global patch is the demo voice.
  Don't add a fallthrough to the Lab synth — that was the "ghost synth" bug.
- **Engine invariant — don't break phase lock.** The JLM mix↔master A/B starts both buffer sources on
  the *same* `AudioContext` sample (`engine` → `startSources`). Re-ordering or re-timing the source
  start will comb-filter the audio. Leave it alone.
- **The scheduler culls clips by window** (audit P7): `schedTick` skips a MIDI / drum clip whose
  events can't reach the lookahead window (`clipMayEmit`: clip start → clip end + 0.25 beat, folded
  through the loop brace). Anything new that makes a clip sound *outside* that range (a pre-roll,
  a negative offset, a wider swing) must widen it — or those notes silently never play.
  `check:sched-cull` bounces a tricky session culled and unculled and requires identical voices.
  A track's voice / strip is resolved once per tick, before culling, so strips are still created
  on the same tick as before.

## Pinned / not yet built

- **Project preview clips** — drop `public/audio/previews/<id>.m4a` and per-project labs come alive.
  Until then they show a graceful "no preview uploaded yet" state. (JLM is the flagship A/B pair and
  already works.)
- **Preset Lab → real sampler** — currently demo synth patches; needs bounced one-shots of real presets.
- **Stem isolation player** — not built; needs stem files.

## More detail

**Refactor (in progress):** [docs/refactor/](docs/refactor/README.md) — `01-AUDIT` (findings +
status), `02-PLAN` (phases; Phase 0 done), `03-STATE-MACHINES` (every FSM, as-is and target),
`PERF` (worklet ×realtime baseline; studio UI and production-profile numbers). Decisions are ADRs in [docs/adr/](docs/adr/). Audio-thread
rules for agents: `.cursor/rules/audio-thread.mdc`. **Update the matching FSM section in
03-STATE-MACHINES.md in the same PR as any change to that machine.**

Design tokens, the accent-color derivation, layout/breakpoint conventions, and the plain-CSS escape
hatches → **[src/daw/DESIGN.md](src/daw/DESIGN.md)**.

Curated external resources (awesome-webaudio etc.) → **[docs/RESOURCES.md](docs/RESOURCES.md)**.
**Anything adopted from an external source gets a linked entry in [CREDITS.md](CREDITS.md) at
adoption time** — that file is the full third-party accounting.
