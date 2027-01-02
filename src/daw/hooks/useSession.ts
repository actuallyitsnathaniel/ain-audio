import { useSyncExternalStore } from "react";
import { engine, type SaveView, type SessionView } from "../engine";
import { eventStore } from "../engine/snapshot";

// The audio session and autosave state for render (02-PLAN 3.4). Read these during render,
// never `engine.inputStatus` / `engine.audioPrefs` / `engine.saveStatus` / …
// (`check:render-reads`).
//
// Event stores, not read-every-time snapshots: the session view includes the latency
// estimate, which reads `ctx.outputLatency` — Chromium updates that on its own, so two reads a
// moment apart can differ, and a store that compares on every read would hand React a new
// object each time. These rebuild once per event (the same events `useEngine` re-rendered
// on) and keep the old object when nothing this view shows changed. The capability report's
// live metrics (frame time, load, heap) aren't in the view at all — `LiveUiMetrics` writes
// them straight to the DOM.

const session = eventStore(engine, ["transport", "midi", "clip", "fx", "arrange"], () => engine.sessionView());
const save = eventStore(engine, ["save"], () => engine.saveView());

export function useSession(): SessionView {
  return useSyncExternalStore(session.subscribe, session.getSnapshot);
}

export function useSaveState(): SaveView {
  return useSyncExternalStore(save.subscribe, save.getSnapshot);
}
