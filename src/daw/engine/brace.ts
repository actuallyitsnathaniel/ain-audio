// Loop brace — pure geometry and the transport hand-off rule (03-STATE-MACHINES §6).
// No imports, no DOM: `scripts/launch-brace.check.mjs` runs it directly under Node.
//
// The brace is data (`arrangement.loop {on, start, end}`, persisted) plus the transport's
// `loopOn` (a bounce forces it off and restores it). It *folds* the transport only when both
// are on — `activeBrace`. What a change means for a running transport is `braceAction`.

export interface Brace {
  start: number;
  end: number;
}

/** Shortest brace: a 16th at 4/4. */
export const MIN_BRACE = 0.25;

/** Ordered, ≥ 0, at least MIN_BRACE long (drag handles can cross). */
export function normalizeBrace(start: number, end: number): Brace {
  const a = Math.max(0, Math.min(start, end));
  return { start: a, end: Math.max(a + MIN_BRACE, Math.max(start, end)) };
}

/** The brace while it's actually folding the transport, else null. */
export function activeBrace(
  loop: { on: boolean; start: number; end: number } | null | undefined,
  loopOn: boolean,
): Brace | null {
  return loopOn && loop?.on && loop.end > loop.start ? loop : null;
}

/** Fold a beat into the brace (Ableton: shrink past the playhead → wrap). The lead-in before
 * the brace start stays where it is only for the *clock*; a shown beat folds to the start. */
export function foldIntoBrace(beat: number, br: Brace | null): number {
  if (!br) return Math.max(0, beat);
  if (beat < br.start) return br.start;
  const len = br.end - br.start;
  if (len <= 1e-9) return br.start;
  if (beat >= br.end) return br.start + ((((beat - br.start) % len) + len) % len);
  return beat;
}

const same = (a: Brace, b: Brace) =>
  Math.abs(a.start - b.start) < 1e-9 && Math.abs(a.end - b.end) < 1e-9;

/**
 * What a brace change means for a running transport, from the active brace before and after:
 *   - "none"           nothing folds differently (off → off, or the same brace)
 *   - "reseat"         engage / disengage: the wrap period doesn't change, so keep the queued
 *                      lookahead and only hand audio over (`reseatTransport`)
 *   - "rematerialize"  the geometry moved while folding: every queued wrap / hard stop is
 *                      stale, flush and re-schedule from the shown beat (`rematerializeTransport`)
 */
export function braceAction(
  prev: Brace | null,
  next: Brace | null,
): "none" | "reseat" | "rematerialize" {
  if (!prev && !next) return "none";
  if (!prev || !next) return "reseat";
  return same(prev, next) ? "none" : "rematerialize";
}
