// Launch quantize queue — the pure machine and its boundary math (03-STATE-MACHINES §5).
// No imports, no DOM: `scripts/launch-brace.check.mjs` runs it directly under Node.
//
// A seek while the arrangement plays (with launch quantize on) waits for the next quantum
// boundary, so the musical phase never breaks. The queue holds the boundary twice:
//   - `boundary` — in the *shown* (folded) beat domain, for the timeline's indicator;
//   - `due`      — on the scheduler's clock: the unfolded beat (`anchorBeat + elapsed / beatDur`)
//                  at which the clock reaches it. This is what fires it.
// Comparing the *folded* playhead with the boundary — what the engine used to do — is wrong
// whenever the boundary is the loop wrap: inside a 4–8 brace at beat 7.5 the next boundary is
// "the wrap" (shown as 4), and the folded playhead is always ≥ 4, so the jump fired on the
// next 25 ms tick, half a beat early (audit L1). `due` is a forward distance across the wrap.
//
// Every re-anchor of the clock (tempo change, brace engage / edit, a seek) restarts its beat
// domain, so a queued launch is re-aimed there (`REAIM`), keeping its target.

import type { Brace } from "./brace";

export type LaunchState =
  | { tag: "none" }
  | { tag: "queued"; target: number; boundary: number; due: number };

export type LaunchEvent =
  // a seek while playing: queue it, or re-aim the target of the one already queued (its
  // boundary stays — Ableton clip-launch feel)
  | { type: "QUEUE"; target: number; boundary: number; due: number }
  | { type: "REAIM"; boundary: number; due: number } // the clock re-anchored
  | { type: "FIRE" } // the clock reached `due`: the engine seeks to `target`
  | { type: "CANCEL" }; // stop, a fresh play, quantize switched off

export const LAUNCH_NONE: LaunchState = { tag: "none" };

/** The next state, or null if illegal (firing nothing). */
export function launchTransition(s: LaunchState, e: LaunchEvent): LaunchState | null {
  switch (e.type) {
    case "QUEUE":
      if (s.tag === "queued") return { ...s, target: e.target };
      return { tag: "queued", target: e.target, boundary: e.boundary, due: e.due };
    case "REAIM":
      return s.tag === "queued" ? { ...s, boundary: e.boundary, due: e.due } : s;
    case "FIRE":
      return s.tag === "queued" ? LAUNCH_NONE : null;
    case "CANCEL":
      return s.tag === "queued" ? LAUNCH_NONE : s;
  }
}

/** Has the clock (unfolded beat `clockBeat`) reached the queued boundary? */
export const launchDue = (s: LaunchState, clockBeat: number) =>
  s.tag === "queued" && clockBeat >= s.due - 1e-6;

/**
 * The next quantum boundary strictly after the shown beat `from`, in the shown domain.
 * Boundaries are multiples of `q` from the brace start (or song 0). A multiple at / after the
 * brace end wraps to the brace start — the boundary is the loop point itself. q ≤ 0 → `from`.
 */
export function nextQuantBoundary(from: number, q: number, br: Brace | null): number {
  if (q <= 0) return from;
  const origin = br ? br.start : 0;
  const next = origin + (Math.floor((from - origin) / q + 1e-9) + 1) * q;
  if (br && next >= br.end - 1e-9) return br.start;
  return next;
}

/**
 * How far the clock travels from the shown beat `from` to reach the shown beat `boundary`.
 * Forward, across the wrap: inside a brace, a boundary at or before `from` is reached by
 * running to the end and wrapping round.
 */
export function beatsUntil(from: number, boundary: number, br: Brace | null): number {
  if (boundary > from + 1e-9) return boundary - from;
  if (!br) return 0; // no brace: a boundary behind us is already due
  return br.end - from + (boundary - br.start);
}
