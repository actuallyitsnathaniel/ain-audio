#!/usr/bin/env node
/**
 * Launch queue + loop brace — the pure parts (03-STATE-MACHINES §5–§6), imported for real
 * (Node ≥ 22.18 strips the types). Replaces `src/daw/launch-quant.check.mjs`, which copied the
 * boundary math into the test (so it couldn't drift-detect) and never covered *firing* — where
 * audit L1 was: a boundary that is the loop wrap fired on the next tick, half a beat early.
 *
 *   node scripts/launch-brace.check.mjs
 */
import {
  LAUNCH_NONE,
  launchTransition,
  launchDue,
  nextQuantBoundary,
  beatsUntil,
} from "../src/daw/engine/launch-fsm.ts";
import { normalizeBrace, activeBrace, foldIntoBrace, braceAction, MIN_BRACE } from "../src/daw/engine/brace.ts";

let fails = 0;
let n = 0;
const ok = (c, m) => {
  n++;
  if (!c) {
    fails++;
    console.error("FAIL:", m);
  }
};
const near = (a, b, e = 1e-6) => Math.abs(a - b) < e;

// ── boundary math (every case the old self-check had, now against the real function) ──
const nqb = nextQuantBoundary;
ok(near(nqb(0, 4, null), 4), "from 0, q=4 → 4");
ok(near(nqb(1.5, 4, null), 4), "from 1.5, q=4 → 4");
ok(near(nqb(4, 4, null), 8), "from exactly 4, q=4 → 8 (strictly after)");
ok(near(nqb(3.9, 1, null), 4), "from 3.9, q=1 → 4");
ok(near(nqb(0.1, 0.5, null), 0.5), "from 0.1, q=0.5 → 0.5");
ok(near(nqb(7.2, 2, null), 8), "from 7.2, q=2 → 8");
ok(nqb(5.3, 0, null) === 5.3, "q=0 → from unchanged");
const br = { start: 4, end: 12 };
ok(near(nqb(4, 4, br), 8), "brace [4,12): from 4, q=4 → 8");
ok(near(nqb(5, 4, br), 8), "brace: from 5, q=4 → 8");
ok(near(nqb(9, 4, br), 4), "brace: from 9, q=4 → the wrap (12 = end → brace start)");
ok(near(nqb(8, 4, br), 4), "brace: from 8, q=4 → the wrap");
ok(near(nqb(11.5, 1, br), 4), "brace: from 11.5, q=1 → the wrap");
ok(near(nqb(6.5, 1, br), 7), "brace: from 6.5, q=1 → 7");
const br2 = { start: 3, end: 11 };
ok(near(nqb(3, 2, br2), 5), "brace [3,11): from 3, q=2 → 5");
ok(near(nqb(8.5, 2, br2), 9), "brace [3,11): from 8.5, q=2 → 9");
ok(near(nqb(9.5, 2, br2), 3), "brace [3,11): from 9.5, q=2 → the wrap");
ok(near(nqb(1.5, 2, br2), 3), "lead-in before the brace: boundaries continue the brace grid (→ 3)");

// ── distance to the boundary, across the wrap (L1) ──
const b48 = { start: 4, end: 8 };
ok(near(beatsUntil(7.5, nqb(7.5, 1, b48), b48), 0.5), "L1: brace [4,8) at 7.5, q=1 → the wrap is 0.5 beats away (not 0)");
ok(near(beatsUntil(9, 4, br), 3), "brace [4,12) at 9 → the wrap is 3 beats away");
ok(near(beatsUntil(5, 8, br), 3), "forward boundary: plain difference");
ok(near(beatsUntil(4, 4, { start: 4, end: 5 }), 1), "brace shorter than q: a whole pass to come round");
ok(beatsUntil(9, 4, null) === 0, "no brace: a boundary behind us is due now");
for (const [from, q, b] of [[7.99, 1, b48], [4, 4, br], [10.2, 2, br2], [0.4, 1, null], [6, 8, br]]) {
  const bd = nqb(from, q, b);
  const d = beatsUntil(from, bd, b);
  ok(d > 0 && d <= Math.max(q, b ? b.end - b.start : q) + 1e-9, `distance from ${from} (q ${q}) is in (0, q]: ${d}`);
  // and landing there by the clock really shows the boundary
  ok(near(foldIntoBrace(from + d, b), bd) || (!b && near(from + d, bd)), `from ${from} + ${d} shows the boundary ${bd}`);
}

// ── the queue ──
const Q = (target, boundary = 8, due = 108) => ({ type: "QUEUE", target, boundary, due });
const q1 = launchTransition(LAUNCH_NONE, Q(0));
ok(q1.tag === "queued" && q1.target === 0 && q1.boundary === 8 && q1.due === 108, "none → queued");
const q2 = launchTransition(q1, Q(16, 12, 200));
ok(q2.target === 16 && q2.boundary === 8 && q2.due === 108, "re-aim: new target, SAME boundary");
const q3 = launchTransition(q2, { type: "REAIM", boundary: 5, due: 7 });
ok(q3.target === 16 && q3.boundary === 5 && q3.due === 7, "REAIM (clock re-anchored): boundary re-derived, target kept");
ok(launchTransition(LAUNCH_NONE, { type: "REAIM", boundary: 1, due: 1 }) === LAUNCH_NONE, "REAIM with nothing queued: no-op");
ok(launchTransition(q3, { type: "FIRE" }).tag === "none", "FIRE → none");
ok(launchTransition(LAUNCH_NONE, { type: "FIRE" }) === null, "FIRE with nothing queued: illegal");
ok(launchTransition(q3, { type: "CANCEL" }).tag === "none", "CANCEL → none");
ok(launchTransition(LAUNCH_NONE, { type: "CANCEL" }) === LAUNCH_NONE, "CANCEL when empty: no-op");
ok(!launchDue(q1, 107.9) && launchDue(q1, 108) && !launchDue(LAUNCH_NONE, 1e9), "due on the clock beat, never when empty");

// ── brace ──
const nb = normalizeBrace(8, 4);
ok(nb.start === 4 && nb.end === 8, "handles crossed: ordered");
ok(normalizeBrace(-2, 3).start === 0, "never below 0");
ok(near(normalizeBrace(5, 5).end - 5, MIN_BRACE), "never shorter than MIN_BRACE");
ok(activeBrace({ on: true, start: 4, end: 8 }, true) !== null, "on + loopOn → folding");
ok(activeBrace({ on: true, start: 4, end: 8 }, false) === null, "loopOn off (a bounce) → not folding");
ok(activeBrace({ on: false, start: 4, end: 8 }, true) === null, "brace off → not folding");
ok(foldIntoBrace(9, b48) === 5 && foldIntoBrace(2, b48) === 4 && foldIntoBrace(6, b48) === 6, "fold");
ok(foldIntoBrace(-1, null) === 0 && foldIntoBrace(9, null) === 9, "no brace: clamp at 0 only");
ok(braceAction(null, null) === "none", "off → off: none");
ok(braceAction(null, b48) === "reseat" && braceAction(b48, null) === "reseat", "engage / disengage: reseat");
ok(braceAction(b48, { start: 4, end: 8 }) === "none", "same geometry: none (no flush per pointermove)");
ok(braceAction(b48, { start: 4, end: 12 }) === "rematerialize", "geometry moved while folding: rematerialize");

console.log(fails ? `launch-brace check: ${fails} failure(s)` : `launch-brace check: ok (${n} assertions)`);
process.exit(fails ? 1 : 0);
