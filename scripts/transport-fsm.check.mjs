#!/usr/bin/env node
/**
 * Transport FSM — the full transition table (03-STATE-MACHINES §4).
 *
 * Imports the real `src/daw/engine/transport-fsm.ts` (Node ≥ 22.18 strips the types) and checks
 * every state × event against the table below, written out by hand:
 *   "-" illegal (a bug: throws in dev) · "x" rejected (a user verb mid-bounce: ignored)
 *   "=" legal no-op · otherwise the next state.
 *
 *   node scripts/transport-fsm.check.mjs
 */
import {
  TRANSPORT_INITIAL,
  transportTransition,
  labOn,
  seqOn,
  seqSource,
  bounceOn,
} from "../src/daw/engine/transport-fsm.ts";

const STATES = {
  stopped: { tag: "stopped" },
  lab: { tag: "lab" },
  "seq:clip": { tag: "seq", source: "clip" },
  "seq:arrange": { tag: "seq", source: "arrange" },
  "bounce:-": { tag: "bouncing", seq: null },
  "bounce:arrange": { tag: "bouncing", seq: "arrange" },
};
const label = (s) =>
  s.tag === "seq" ? `seq:${s.source}` : s.tag === "bouncing" ? `bounce:${s.seq ?? "-"}` : s.tag;

const EVENTS = [
  ["LAB_PLAY u", { type: "LAB_PLAY", by: "user" }],
  ["LAB_PLAY b", { type: "LAB_PLAY", by: "bounce" }],
  ["LAB_STOP u", { type: "LAB_STOP", by: "user" }],
  ["LAB_STOP b", { type: "LAB_STOP", by: "bounce" }],
  ["SEQ_PLAY clip u", { type: "SEQ_PLAY", source: "clip", by: "user" }],
  ["SEQ_PLAY clip b", { type: "SEQ_PLAY", source: "clip", by: "bounce" }],
  ["SEQ_PLAY arr u", { type: "SEQ_PLAY", source: "arrange", by: "user" }],
  ["SEQ_PLAY arr b", { type: "SEQ_PLAY", source: "arrange", by: "bounce" }],
  ["SEQ_STOP u", { type: "SEQ_STOP", by: "user" }],
  ["SEQ_STOP b", { type: "SEQ_STOP", by: "bounce" }],
  ["BOUNCE_START", { type: "BOUNCE_START" }],
  ["BOUNCE_END", { type: "BOUNCE_END" }],
  ["VERB u", { type: "VERB", by: "user" }],
  ["VERB b", { type: "VERB", by: "bounce" }],
];

// prettier-ignore
const TABLE = {
  //               LAB_PLAY u  b    LAB_STOP u   b    SEQ clip u    b    SEQ arr u        b                SEQ_STOP u   b           BOUNCE_START BOUNCE_END  VERB u  b
  stopped:         ["lab",    "-", "=",        "-", "seq:clip",    "-", "seq:arrange",   "-",             "=",         "-",         "bounce:-",  "-",        "=",    "-"],
  lab:             ["=",      "-", "stopped",  "-", "-",           "-", "-",             "-",             "=",         "-",         "-",         "-",        "=",    "-"],
  "seq:clip":      ["-",      "-", "=",        "-", "=",           "-", "seq:arrange",   "-",             "stopped",   "-",         "-",         "-",        "=",    "-"],
  "seq:arrange":   ["-",      "-", "=",        "-", "seq:clip",    "-", "=",             "-",             "stopped",   "-",         "-",         "-",        "=",    "-"],
  "bounce:-":      ["x",      "-", "x",        "-", "x",           "-", "x",             "bounce:arrange","x",         "=",         "-",         "stopped",  "x",    "="],
  "bounce:arrange":["x",      "-", "x",        "-", "x",           "-", "x",             "=",             "x",         "bounce:-",  "-",         "stopped",  "x",    "="],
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
    const r = transportTransition(s, e);
    const got = r.ok ? (r.next === s ? "=" : label(r.next)) : r.reason === "illegal" ? "-" : "x";
    ok(got === want, `${name} × ${ev}: want ${want}, got ${got}`);
  });
}

// the five old fields, as views — and the combinations they could never be in again
const views = (s) => [labOn(s), seqOn(s), seqSource(s), bounceOn(s)];
for (const [name, s] of Object.entries(STATES)) {
  const [lab, seq, src, bounce] = views(s);
  ok(!(lab && seq), `${name}: lab and sequencer never both drive sum`);
  ok(!(lab && bounce), `${name}: the lab never plays during a bounce`);
  ok((src !== null) === seq, `${name}: a source exactly when the sequencer runs`);
}
ok(seqSource(STATES.stopped) === null, "arrangeMode doesn't linger once stopped");

// the paths that matter
const run = (evs, from = TRANSPORT_INITIAL) =>
  evs.reduce((s, e) => {
    if (!s) return null;
    const r = transportTransition(s, e);
    return r.ok ? r.next : null;
  }, from);
const E = Object.fromEntries(EVENTS);
ok(label(run([E["LAB_PLAY u"], E["LAB_STOP u"], E["SEQ_PLAY arr u"]])) === "seq:arrange",
  "lab → (stop lab) → arrangement");
ok(run([E["LAB_PLAY u"], E["SEQ_PLAY arr u"]]) === null, "arrangement without stopping the lab: refused");
ok(label(run([E.BOUNCE_START, E["SEQ_PLAY arr b"], E["SEQ_STOP b"], E.BOUNCE_END])) === "stopped",
  "a whole bounce, start to end");
for (const v of ["LAB_PLAY u", "SEQ_PLAY clip u", "SEQ_PLAY arr u", "SEQ_STOP u", "VERB u"]) {
  const r = transportTransition(STATES["bounce:arrange"], E[v]);
  ok(!r.ok && r.reason === "rejected", `mid-bounce ${v} is rejected (not illegal, not applied)`);
}

console.log(fails ? `transport-fsm check: ${fails} failure(s)` : `transport-fsm check: ok (${cells} table cells + views + paths)`);
process.exit(fails ? 1 : 0);
