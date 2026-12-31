#!/usr/bin/env node
/**
 * Record FSM — the full transition table (03-STATE-MACHINES §7).
 *
 * Imports the real `src/daw/engine/record-fsm.ts` (Node ≥ 22.18 strips the types) and checks
 * every state × event against the table below, written out by hand:
 *   "-" illegal (a bug: throws in dev) · "s" stale (a cancelled arm answering late: ignored)
 *   "=" legal no-op · otherwise the next state.
 *
 *   node scripts/record-fsm.check.mjs
 */
import {
  RECORD_INITIAL,
  recordTransition,
  taking,
  arming,
  recMode,
  recAudioTrack,
  recMidiTarget,
  capturing,
} from "../src/daw/engine/record-fsm.ts";

const STATES = {
  idle: { tag: "idle" },
  arming: { tag: "arming", gen: 1, trackId: "a1" },
  midi: { tag: "taking", mode: "midi", trackId: "m1", clipId: "c1" },
  "audio:wait": { tag: "taking", mode: "audio", trackId: "a1", capturing: false },
  "audio:cap": { tag: "taking", mode: "audio", trackId: "a1", capturing: true },
};
const label = (s) =>
  s.tag === "taking" ? (s.mode === "midi" ? "midi" : s.capturing ? "audio:cap" : "audio:wait") : s.tag;

const EVENTS = [
  ["ARM", { type: "ARM", gen: 1, trackId: "a1" }],
  ["ARM_CANCEL", { type: "ARM_CANCEL" }],
  ["TAKE_AUDIO g1", { type: "TAKE_AUDIO", gen: 1 }],
  ["TAKE_AUDIO g2", { type: "TAKE_AUDIO", gen: 2 }],
  ["TAKE_MIDI", { type: "TAKE_MIDI", trackId: "m1", clipId: "c1" }],
  ["CAPTURE", { type: "CAPTURE" }],
  ["FINISH", { type: "FINISH" }],
];

// prettier-ignore
const TABLE = {
  //             ARM       ARM_CANCEL  TAKE_AUDIO g1  g2    TAKE_MIDI  CAPTURE      FINISH
  idle:         ["arming", "=",        "s",          "s",  "midi",    "-",         "="],
  arming:       ["-",      "idle",     "audio:wait", "s",  "-",       "-",         "-"],
  midi:         ["-",      "-",        "-",          "-",  "-",       "-",         "idle"],
  "audio:wait": ["-",      "-",        "-",          "-",  "-",       "audio:cap", "idle"],
  "audio:cap":  ["-",      "-",        "-",          "-",  "-",       "=",         "idle"],
};

let fails = 0;
const ok = (c, m) => {
  if (!c) {
    fails++;
    console.error("FAIL:", m);
  }
};

let cells = 0;
for (const [name, s] of Object.entries(STATES)) {
  EVENTS.forEach(([ev, e], i) => {
    cells++;
    const want = TABLE[name][i];
    const r = recordTransition(s, e);
    const got = r.ok ? (r.next === s ? "=" : label(r.next)) : r.reason === "illegal" ? "-" : "s";
    ok(got === want, `${name} × ${ev}: want ${want}, got ${got}`);
  });
}

// the views (what the six old fields meant) — and the combinations they can't be in any more
for (const [name, s] of Object.entries(STATES)) {
  ok(!(taking(s) && arming(s)), `${name}: never arming and taking at once`);
  ok((recMode(s) !== null) === taking(s), `${name}: a mode exactly when a take is open`);
  ok(!(recAudioTrack(s) && recMidiTarget(s)), `${name}: one destination`);
  ok(!capturing(s) || recMode(s) === "audio", `${name}: only audio takes capture`);
}
ok(recAudioTrack(STATES["audio:wait"]) === "a1", "the audio track comes from the arm");
ok(recMidiTarget(STATES.midi)?.clipId === "c1", "the MIDI target");
ok(!capturing(STATES["audio:wait"]) && capturing(STATES["audio:cap"]), "count-in doesn't capture");

// the paths that matter
const run = (evs, from = RECORD_INITIAL) =>
  evs.reduce((s, e) => {
    if (!s) return null;
    const r = recordTransition(s, e);
    return r.ok ? r.next : null;
  }, from);
const E = Object.fromEntries(EVENTS);
ok(label(run([E.ARM, E["TAKE_AUDIO g1"], E.CAPTURE, E.FINISH])) === "idle", "audio: arm → take → capture → finish");
ok(label(run([E.TAKE_MIDI, E.FINISH])) === "idle", "MIDI: take → finish (no arming)");
// R1: the prompt answers after the user cancelled — and after they armed again
const cancelled = run([E.ARM, E.ARM_CANCEL]);
const late = recordTransition(cancelled, E["TAKE_AUDIO g1"]);
ok(!late.ok && late.reason === "stale", "R1: a cancelled arm answering late is stale, not a take");
const rearmed = run([E.ARM, E.ARM_CANCEL, { type: "ARM", gen: 2, trackId: "a1" }]);
const older = recordTransition(rearmed, E["TAKE_AUDIO g1"]);
ok(!older.ok && older.reason === "stale", "R1: an older arm can't open the newer one's take");
ok(label(recordTransition(rearmed, E["TAKE_AUDIO g2"]).next) === "audio:wait", "the newer arm still can");

console.log(fails ? `record-fsm check: ${fails} failure(s)` : `record-fsm check: ok (${cells} table cells + views + paths)`);
process.exit(fails ? 1 : 0);
