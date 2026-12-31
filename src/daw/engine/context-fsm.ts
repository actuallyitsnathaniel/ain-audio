// AudioContext lifecycle — the pure transition table (03-STATE-MACHINES §1).
//
// No imports and no DOM: `scripts/context-fsm.check.mjs` runs this file directly under Node
// (type stripping) and walks the whole table. The controller that owns the real AudioContext
// and feeds it events is `context.ts`.
//
// Two kinds of event:
//   - facts from the browser (`STATE` from `statechange`, `DEVICE_ERROR` from `error`) — always
//     accepted from any live phase, because the context is already in that state whether we
//     like it or not;
//   - requests from the app (`CREATE`, `RESUME`, `CLOSE`) and their outcomes
//     (`CREATE_FAILED`, `RESUME_FAILED`) — these can be illegal, and `transition` returns
//     `null` for an illegal one (the controller throws in dev, ignores in prod).

/** `AudioContextState` plus "interrupted" (Web Audio spec, 2025: Safari/iOS ship it, Chromium
 * behind an origin trial). TypeScript's lib.dom doesn't list it yet. */
export type BrowserCtxState = "suspended" | "running" | "closed" | "interrupted";

export type CtxPhase =
  | "none" // no context yet
  | "starting" // created or resume() in flight
  | "running"
  | "suspended" // autoplay-blocked (needs a gesture) or paused by the browser
  | "interrupted" // the OS took the audio device (call, Siri, another app, screen lock)
  | "failed" // constructor or resume() threw
  | "closed"; // terminal

export type CtxEvent =
  | { type: "CREATE" }
  | { type: "CREATE_FAILED"; error: string }
  | { type: "RESUME" }
  | { type: "RESUME_FAILED"; error: string }
  | { type: "STATE"; state: BrowserCtxState }
  | { type: "DEVICE_ERROR"; error: string }
  | { type: "CLOSE" };

export interface CtxState {
  phase: CtxPhase;
  /** why we're `failed`, or the last device error (cleared once running again) */
  error: string | null;
}

export const CTX_INITIAL: CtxState = { phase: "none", error: null };

const PHASE_OF: Record<BrowserCtxState, CtxPhase> = {
  running: "running",
  suspended: "suspended",
  interrupted: "interrupted",
  closed: "closed",
};

/** The next state, or `null` if `e` is illegal in `s`. Returns `s` itself for a legal no-op. */
export function transition(s: CtxState, e: CtxEvent): CtxState | null {
  const p = s.phase;
  // closed is terminal: late facts and outcomes are absorbed, new requests are illegal
  if (p === "closed") return e.type === "CREATE" || e.type === "RESUME" ? null : s;
  switch (e.type) {
    case "CREATE":
      return p === "none" || p === "failed" ? { phase: "starting", error: null } : null;
    case "CREATE_FAILED":
      return p === "starting" ? { phase: "failed", error: e.error } : null;
    case "RESUME":
      // suspended / failed → try again; already running or mid-start → nothing to do;
      // interrupted → we still call resume() (Safari may honour it), but only the browser's
      // statechange can end an interruption
      if (p === "suspended" || p === "failed") return { phase: "starting", error: null };
      if (p === "running" || p === "starting" || p === "interrupted") return s;
      return null; // none: create first
    case "RESUME_FAILED":
      // Chromium rejects resume() while interrupted: that is not a failure, it's still waiting
      if (p === "interrupted" || p === "running") return s;
      if (p === "starting" || p === "suspended") return { phase: "failed", error: e.error };
      return null;
    case "STATE": {
      if (p === "none") return null; // no context to have a state
      const next = PHASE_OF[e.state];
      // the initial / interim "suspended" while our resume() is still in flight
      if (p === "starting" && next === "suspended") return s;
      if (next === p) return s;
      return { phase: next, error: next === "running" ? null : s.error };
    }
    case "DEVICE_ERROR":
      return p === "none" ? null : { phase: p, error: e.error };
    case "CLOSE":
      return p === "none" ? null : { phase: "closed", error: s.error };
  }
}

/** Audio is actually being rendered. Nothing should be scheduled as audible otherwise. */
export const isRunning = (s: CtxState) => s.phase === "running";

/** A phase in which the audio clock is stopped or dead: the transport must not claim to be
 * playing. `starting` doesn't count (the clock is about to run). */
export const clockDown = (s: CtxState) =>
  s.phase === "suspended" ||
  s.phase === "interrupted" ||
  s.phase === "failed" ||
  s.phase === "closed";
