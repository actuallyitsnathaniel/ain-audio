// Recording — the pure transition table (03-STATE-MACHINES §7).
//
// One state for "is a take open, and where does it land", replacing six fields set by hand
// (`recording`, `recordArming`, `_recMode`, `_recTrackId`, `_recTarget`, `_recCapturing`),
// which are read-only views of it in engine.ts. The take's *data* (audio chunks, held MIDI
// notes, live peaks) stays in the engine. No imports, no DOM: `scripts/record-fsm.check.mjs`
// runs this file directly under Node.
//
// Outcomes besides a move:
//   - "stale": an arm that was cancelled (■, ● again, a bounce, a session wipe) resolving
//     late. Expected — the permission prompt can hang for minutes, then answer.
//   - "illegal": a bug (two takes at once, capturing into a MIDI take…). Throws in dev.
//
// No `finishing` state: baking a take is synchronous (persisting it to IndexedDB isn't, but
// nothing waits on that). Count-in is the transport's (its anchor is in the future); an audio
// take records it as `capturing: false` so the first chunk lands on the downbeat.

export type RecordState =
  | { tag: "idle" }
  // waiting on mic permission + the capture graph (audio only; the prompt may never answer)
  | { tag: "arming"; gen: number; trackId: string }
  | { tag: "taking"; mode: "midi"; trackId: string; clipId: string }
  | { tag: "taking"; mode: "audio"; trackId: string; capturing: boolean };

export type RecordEvent =
  | { type: "ARM"; gen: number; trackId: string }
  | { type: "ARM_CANCEL" } // ● again, ■, a bounce, a wipe — or the input was refused
  | { type: "TAKE_AUDIO"; gen: number } // the arm `gen` is ready and the transport rolls
  | { type: "TAKE_MIDI"; trackId: string; clipId: string }
  | { type: "CAPTURE" } // the clock passed the count-in: audio chunks count from here
  | { type: "FINISH" }; // ● again, or the transport stopped: bake / commit, back to idle

export type RecordResult =
  | { ok: true; next: RecordState }
  | { ok: false; reason: "stale" | "illegal" };

export const RECORD_INITIAL: RecordState = { tag: "idle" };

const to = (next: RecordState): RecordResult => ({ ok: true, next });
const STALE: RecordResult = { ok: false, reason: "stale" };
const ILLEGAL: RecordResult = { ok: false, reason: "illegal" };

export function recordTransition(s: RecordState, e: RecordEvent): RecordResult {
  switch (e.type) {
    case "ARM":
      return s.tag === "idle" ? to({ tag: "arming", gen: e.gen, trackId: e.trackId }) : ILLEGAL;
    case "ARM_CANCEL":
      if (s.tag === "arming") return to(RECORD_INITIAL);
      return s.tag === "idle" ? to(s) : ILLEGAL; // a take is finished, not cancelled
    case "TAKE_AUDIO":
      if (s.tag === "arming")
        return s.gen === e.gen
          ? to({ tag: "taking", mode: "audio", trackId: s.trackId, capturing: false })
          : STALE; // an older arm resolving after a newer one started
      if (s.tag === "idle") return STALE; // cancelled while the prompt was up
      return ILLEGAL; // one take at a time
    case "TAKE_MIDI":
      return s.tag === "idle"
        ? to({ tag: "taking", mode: "midi", trackId: e.trackId, clipId: e.clipId })
        : ILLEGAL;
    case "CAPTURE":
      if (s.tag !== "taking" || s.mode !== "audio") return ILLEGAL;
      return s.capturing ? to(s) : to({ ...s, capturing: true });
    case "FINISH":
      if (s.tag === "taking") return to(RECORD_INITIAL);
      return s.tag === "idle" ? to(s) : ILLEGAL; // arming is cancelled, not finished
  }
}

// ── the engine's read-only views (what the six old fields meant) ──

/** a take is open (`engine.recording`) */
export const taking = (s: RecordState) => s.tag === "taking";
/** waiting on input permission / the capture graph (`engine.recordArming`) */
export const arming = (s: RecordState) => s.tag === "arming";
/** `_recMode` */
export const recMode = (s: RecordState): "midi" | "audio" | null =>
  s.tag === "taking" ? s.mode : null;
/** audio takes land on this track (`_recTrackId`) */
export const recAudioTrack = (s: RecordState): string | null =>
  s.tag === "taking" && s.mode === "audio" ? s.trackId : null;
/** where MIDI notes land (`_recTarget`) */
export const recMidiTarget = (s: RecordState): { trackId: string; clipId: string } | null =>
  s.tag === "taking" && s.mode === "midi" ? { trackId: s.trackId, clipId: s.clipId } : null;
/** audio chunks count (`_recCapturing`): an audio take past its count-in */
export const capturing = (s: RecordState) =>
  s.tag === "taking" && s.mode === "audio" && s.capturing;
