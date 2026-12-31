// Transport — the pure transition table (03-STATE-MACHINES §4).
//
// One state answers "what is driving the graph right now", replacing five independent fields
// (`playing`, `sequencePlaying`, `transportMode`, `arrangeMode`, `bouncing`), which are now
// read-only views of it in engine.ts. No imports, no DOM: `scripts/transport-fsm.check.mjs`
// runs this file directly under Node and walks the whole table.
//
// Two outcomes besides a move:
//   - "rejected": a user verb while a bounce owns the transport. Expected — the engine just
//     ignores it (it used to leak into the bounced file: audit B8).
//   - "illegal": a programming error, e.g. starting the sequencer without stopping the lab
//     first (the double-sum `transportMode` exists to prevent). Throws in dev.
//
// Not in here (their own machines): the library preview is an audition layer that may play
// over the transport (§12); recording / arming (§7); the launch queue (§5).

/** What the sequencer plays: the Audio Lab's piano-roll clip, or the arrangement. */
export type SeqSource = "clip" | "arrange";

export type TransportState =
  | { tag: "stopped" }
  | { tag: "lab" } // the A/B track player
  | { tag: "seq"; source: SeqSource } // the lookahead scheduler (count-in included)
  // a bounce owns the transport; `seq` is its own offline sequencer
  | { tag: "bouncing"; seq: SeqSource | null };

/** Who is asking. The bounce's own calls into the transport are "bounce"; everything else
 * (UI, keyboard, MIDI, the engine reacting to them) is "user". */
export type By = "user" | "bounce";

export type TransportEvent =
  | { type: "LAB_PLAY"; by: By }
  | { type: "LAB_STOP"; by: By }
  | { type: "SEQ_PLAY"; source: SeqSource; by: By }
  | { type: "SEQ_STOP"; by: By }
  | { type: "BOUNCE_START" }
  | { type: "BOUNCE_END" }
  // permission only — preview, seek, record, cursor verbs: no move, but rejected mid-bounce
  | { type: "VERB"; by: By };

export type TransportResult =
  | { ok: true; next: TransportState }
  | { ok: false; reason: "rejected" | "illegal" };

export const TRANSPORT_INITIAL: TransportState = { tag: "stopped" };

const to = (next: TransportState): TransportResult => ({ ok: true, next });
const REJECTED: TransportResult = { ok: false, reason: "rejected" };
const ILLEGAL: TransportResult = { ok: false, reason: "illegal" };

export function transportTransition(s: TransportState, e: TransportEvent): TransportResult {
  const by = "by" in e ? e.by : null;

  if (s.tag === "bouncing") {
    if (e.type === "BOUNCE_END") return to(TRANSPORT_INITIAL);
    if (e.type === "BOUNCE_START") return ILLEGAL;
    if (by === "user") return REJECTED; // every user verb, stops included
    switch (e.type) {
      case "SEQ_PLAY":
        if (e.source !== "arrange") return ILLEGAL; // a bounce renders the arrangement
        return s.seq === "arrange" ? to(s) : to({ tag: "bouncing", seq: "arrange" });
      case "SEQ_STOP":
        return s.seq ? to({ tag: "bouncing", seq: null }) : to(s);
      case "VERB":
        return to(s);
      default:
        return ILLEGAL; // the bounce never touches the lab player
    }
  }

  // outside a bounce nothing may claim to be the bounce
  if (by === "bounce" || e.type === "BOUNCE_END") return ILLEGAL;

  switch (s.tag) {
    case "stopped":
      switch (e.type) {
        case "LAB_PLAY":
          return to({ tag: "lab" });
        case "SEQ_PLAY":
          return to({ tag: "seq", source: e.source });
        case "BOUNCE_START":
          return to({ tag: "bouncing", seq: null });
        default:
          return to(s); // LAB_STOP · SEQ_STOP · VERB
      }
    case "lab":
      switch (e.type) {
        case "LAB_STOP":
          return to(TRANSPORT_INITIAL);
        case "LAB_PLAY":
        case "SEQ_STOP":
        case "VERB":
          return to(s);
        default:
          return ILLEGAL; // SEQ_PLAY / BOUNCE_START: stop the lab first (exactly one source)
      }
    case "seq":
      switch (e.type) {
        case "SEQ_PLAY": // re-anchor, or switch clip ↔ arrangement (the scheduler restarts)
          return e.source === s.source ? to(s) : to({ tag: "seq", source: e.source });
        case "SEQ_STOP":
          return to(TRANSPORT_INITIAL);
        case "LAB_STOP":
        case "VERB":
          return to(s);
        default:
          return ILLEGAL; // LAB_PLAY / BOUNCE_START: stop the sequencer first
      }
  }
}

// ── the engine's read-only views (what the five old fields meant) ──

/** the A/B track player is playing (`engine.playing`) */
export const labOn = (s: TransportState) => s.tag === "lab";
/** the sequencer's clock is running, the bounce's included (`engine.sequencePlaying`) */
export const seqOn = (s: TransportState) =>
  s.tag === "seq" || (s.tag === "bouncing" && s.seq !== null);
/** what the sequencer is playing, if it's running */
export const seqSource = (s: TransportState): SeqSource | null =>
  s.tag === "seq" ? s.source : s.tag === "bouncing" ? s.seq : null;
/** a bounce owns the transport (`engine.bouncing`) */
export const bounceOn = (s: TransportState) => s.tag === "bouncing";
