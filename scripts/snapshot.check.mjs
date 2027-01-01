#!/usr/bin/env node
/**
 * Snapshot store check (02-PLAN 3.4) — `src/daw/engine/snapshot.ts` under Node.
 *
 * useSyncExternalStore's contract, and ours on top of it:
 *   - getSnapshot returns the SAME object while nothing changed (else React loops forever)
 *   - a NEW object as soon as anything in the view changed, nested values included
 *   - never stale: a change with no event is still seen on the next read
 *   - snapshots are frozen (dev), so a component can't write through one
 *   - subscribe wires every event and unsubscribe removes every one
 *
 *   node scripts/snapshot.check.mjs
 */
import { snapshotStore, sameValue } from "../src/daw/engine/snapshot.ts";

let fails = 0;
const ok = (c, m) => {
  if (!c) {
    fails++;
    console.error("FAIL:", m);
  }
};

// sameValue
ok(sameValue(1, 1) && sameValue("a", "a") && sameValue(null, null), "primitives");
ok(sameValue(NaN, NaN), "NaN equals NaN (Object.is)");
ok(!sameValue(0, -0), "0 and -0 differ (Object.is), harmless either way");
ok(sameValue({ a: 1, b: { c: [1, 2] } }, { a: 1, b: { c: [1, 2] } }), "nested plain data");
ok(!sameValue({ a: 1, b: { c: [1, 2] } }, { a: 1, b: { c: [1, 3] } }), "a nested change");
ok(!sameValue({ a: 1 }, { a: 1, b: undefined }), "an added key, even undefined");
ok(!sameValue([1], { 0: 1 }), "array vs object");
ok(!sameValue(null, {}), "null vs object");
const cls = new (class X { a = 1 })();
ok(!sameValue(cls, { a: 1 }), "class instances are not plain data");

// a fake engine
const ls = new Map();
const emitter = {
  on: (e, fn) => ls.set(e, [...(ls.get(e) ?? []), fn]),
  off: (e, fn) => ls.set(e, (ls.get(e) ?? []).filter((f) => f !== fn)),
  emit: (e) => (ls.get(e) ?? []).forEach((f) => f()),
};
const state = { playing: false, brace: { on: true, start: 4, end: 8 }, pending: null };
let reads = 0;
const store = snapshotStore(emitter, ["transport", "arrange"], () => {
  reads++;
  return { playing: state.playing, brace: { ...state.brace }, pending: state.pending && { ...state.pending } };
}, true);

const a = store.getSnapshot();
const b = store.getSnapshot();
ok(a === b, "unchanged → the same object (no render loop)");
ok(reads === 2, "every read re-reads the engine (so it can't go stale)");
ok(Object.isFrozen(a) && Object.isFrozen(a.brace), "frozen, nested too");
let threw = false;
try {
  a.playing = true; // module code is strict: writing a frozen property throws
} catch {
  threw = true;
}
ok(threw && a.playing === false, "a write through a snapshot throws");

state.playing = true;
const c = store.getSnapshot();
ok(c !== a && c.playing === true, "a change → a new object");
state.brace.end = 12;
const d = store.getSnapshot();
ok(d !== c && d.brace.end === 12, "a nested change → a new object");
ok(store.getSnapshot() === d, "and stable again after");
state.pending = { target: 0, atBeat: 8 };
ok(store.getSnapshot().pending?.atBeat === 8, "null → object is a change");

// subscribe / unsubscribe
let calls = 0;
const un = store.subscribe(() => calls++);
emitter.emit("transport");
emitter.emit("arrange");
emitter.emit("clip"); // not ours
ok(calls === 2, "notified on each subscribed event only");
un();
emitter.emit("transport");
ok(calls === 2 && (ls.get("transport") ?? []).length === 0 && (ls.get("arrange") ?? []).length === 0, "unsubscribe removes every listener");

// unfrozen in production
const prod = snapshotStore(emitter, ["transport"], () => ({ x: 1 }), false);
ok(!Object.isFrozen(prod.getSnapshot()), "not frozen when freeze is off (production)");

// copy mode (the arrangement): read returns the engine's LIVE tree, mutated in place.
// The snapshot must be a private copy — never the live object — re-copied only when the
// live value differs, and never frozen (a frozen copy ingested back into the engine
// would throw on its next in-place edit).
const live = { tracks: [{ id: "t1", clips: [{ id: "c1", startBeat: 0 }] }], bpm: 120 };
const copied = snapshotStore(emitter, ["arrange"], () => live, false, (v) => structuredClone(v));
const s1 = copied.getSnapshot();
ok(s1 !== live && s1.tracks[0] !== live.tracks[0], "copy mode: snapshot is a private copy, not the live tree");
ok(copied.getSnapshot() === s1, "copy mode: same snapshot while the live tree is unchanged");
live.tracks[0].clips[0].startBeat = 4; // the engine's in-place edit
const s2 = copied.getSnapshot();
ok(s2 !== s1 && s2.tracks[0].clips[0].startBeat === 4, "copy mode: an in-place edit yields a new snapshot");
ok(s1.tracks[0].clips[0].startBeat === 0, "copy mode: the old snapshot keeps its values (render stays consistent)");
ok(!Object.isFrozen(s2), "copy mode: copies are not frozen");

console.log(fails ? `snapshot check: ${fails} failure(s)` : "snapshot check: ok");
process.exit(fails ? 1 : 0);
