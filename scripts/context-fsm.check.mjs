#!/usr/bin/env node
/**
 * AudioContext lifecycle FSM — the full transition table (03-STATE-MACHINES §1).
 *
 * Imports the real `src/daw/engine/context-fsm.ts` (Node ≥ 22.18 strips the types) and checks
 * every phase × event against the table below, written out by hand: "-" = illegal (null),
 * "=" = legal no-op (same object back), otherwise the next phase.
 *
 *   node scripts/context-fsm.check.mjs
 */
import {
  CTX_INITIAL,
  transition,
  clockDown,
  isRunning,
} from "../src/daw/engine/context-fsm.ts";

const PHASES = ["none", "starting", "running", "suspended", "interrupted", "failed", "closed"];
const EVENTS = {
  CREATE: { type: "CREATE" },
  CREATE_FAILED: { type: "CREATE_FAILED", error: "boom" },
  RESUME: { type: "RESUME" },
  RESUME_FAILED: { type: "RESUME_FAILED", error: "nope" },
  "STATE running": { type: "STATE", state: "running" },
  "STATE suspended": { type: "STATE", state: "suspended" },
  "STATE interrupted": { type: "STATE", state: "interrupted" },
  "STATE closed": { type: "STATE", state: "closed" },
  DEVICE_ERROR: { type: "DEVICE_ERROR", error: "unplugged" },
  CLOSE: { type: "CLOSE" },
};

// rows: phase; columns in EVENTS order
// prettier-ignore
const TABLE = {
  //            CREATE      C_FAILED  RESUME      R_FAILED  running    suspended    interrupted    closed    DEV_ERR       CLOSE
  none:        ["starting", "-",      "-",        "-",      "-",       "-",         "-",           "-",      "-",          "-"],
  starting:    ["-",        "failed", "=",        "failed", "running", "=",         "interrupted", "closed", "starting",   "closed"],
  running:     ["-",        "-",      "=",        "=",      "=",       "suspended", "interrupted", "closed", "running",    "closed"],
  suspended:   ["-",        "-",      "starting", "failed", "running", "=",         "interrupted", "closed", "suspended",  "closed"],
  interrupted: ["-",        "-",      "=",        "=",      "running", "suspended", "=",           "closed", "interrupted","closed"],
  failed:      ["starting", "-",      "starting", "-",      "running", "suspended", "interrupted", "closed", "failed",     "closed"],
  closed:      ["-",        "=",      "-",        "=",      "=",       "=",         "=",           "=",      "=",          "="],
};

let fails = 0;
const ok = (c, m) => {
  if (!c) {
    fails++;
    console.error("FAIL:", m);
  }
};

const names = Object.keys(EVENTS);
let cells = 0;
for (const phase of PHASES) {
  const s = { phase, error: phase === "failed" ? "old" : null };
  names.forEach((name, i) => {
    const want = TABLE[phase][i];
    const got = transition(s, EVENTS[name]);
    cells++;
    if (want === "-") ok(got === null, `${phase} × ${name}: want illegal, got ${got?.phase}`);
    else if (want === "=") ok(got === s, `${phase} × ${name}: want no-op, got ${got?.phase ?? "illegal"}`);
    else ok(got && got !== s && got.phase === want, `${phase} × ${name}: want ${want}, got ${got?.phase ?? "illegal"}`);
  });
}

// errors: set on failure, carried through non-running phases, cleared on running / a new attempt
const S = (phase, error = null) => ({ phase, error });
ok(transition(S("starting"), EVENTS.CREATE_FAILED).error === "boom", "CREATE_FAILED records the error");
ok(transition(S("suspended"), EVENTS.RESUME_FAILED).error === "nope", "RESUME_FAILED records the error");
ok(transition(S("running"), EVENTS.DEVICE_ERROR).error === "unplugged", "DEVICE_ERROR records the error");
ok(transition(S("running", "x"), EVENTS["STATE suspended"]).error === "x", "error survives running → suspended");
ok(transition(S("interrupted", "x"), EVENTS["STATE running"]).error === null, "running clears the error");
ok(transition(S("failed", "x"), EVENTS.RESUME).error === null, "a retry clears the error");
ok(transition(S("failed", "x"), EVENTS.CREATE).error === null, "a re-create clears the error");

// predicates
ok(PHASES.filter((p) => clockDown(S(p))).join() === "suspended,interrupted,failed,closed", "clockDown phases");
ok(PHASES.filter((p) => isRunning(S(p))).join() === "running", "isRunning phases");

// the paths that matter, end to end
const run = (events, from = CTX_INITIAL) => events.reduce((s, e) => s && transition(s, e), from);
const E = EVENTS;
ok(run([E.CREATE, E["STATE running"]]).phase === "running", "created inside a gesture → running");
ok(run([E.CREATE, E["STATE suspended"], E.RESUME, E["STATE running"]]).phase === "running",
  "autoplay-blocked → resume in a gesture → running");
ok(run([E.CREATE, E["STATE running"], E["STATE interrupted"], E.RESUME, E.RESUME_FAILED]).phase === "interrupted",
  "play pressed during an interruption: resume rejected → still interrupted (not failed)");
ok(run([E.CREATE, E["STATE running"], E["STATE interrupted"], E["STATE running"]]).phase === "running",
  "the OS gives the device back → running");
ok(run([E.CREATE, E["STATE running"], E["STATE interrupted"], E["STATE suspended"], E.RESUME, E["STATE running"]]).phase === "running",
  "interrupted → suspended (Safari after a call) → play → running");
ok(run([E.CREATE, E["STATE running"], E.DEVICE_ERROR, E["STATE suspended"], E.RESUME, E["STATE running"]]).phase === "running",
  "device error → suspended → recovery resume → running");
ok(run([E.CREATE, E.CREATE_FAILED, E.CREATE, E["STATE running"]]).phase === "running",
  "constructor threw → retry → running");

console.log(fails ? `context-fsm check: ${fails} failure(s)` : `context-fsm check: ok (${cells} table cells + paths)`);
process.exit(fails ? 1 : 0);
