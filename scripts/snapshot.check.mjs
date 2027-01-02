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
import { snapshotStore, sameValue, versionedStore, eventStore } from "../src/daw/engine/snapshot.ts";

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

// versioned store (the arrangement): the engine's LIVE tree, edited in place, never copied.
// Each event → one new wrapper around the same live object (however many subscribers);
// reads between events → the same wrapper; a replaced tree → a new wrapper even with no event.
const live = { tracks: [{ id: "t1", clips: [{ id: "c1", startBeat: 0 }] }], bpm: 120 };
let liveRef = live;
const vs = versionedStore(emitter, ["arrange", "clip"], () => liveRef);
const v1 = vs.getSnapshot();
ok(v1.value === live, "versioned: hands out the live tree itself (no copy)");
ok(vs.getSnapshot() === v1, "versioned: same wrapper while nothing happened");
let hits = 0;
const unA = vs.subscribe(() => hits++);
const unB = vs.subscribe(() => hits++);
ok((ls.get("arrange") ?? []).length === 1 && (ls.get("clip") ?? []).length === 1, "versioned: one engine listener per event, not one per subscriber");
live.tracks[0].clips[0].startBeat = 4; // the engine's in-place edit…
emitter.emit("arrange"); // …and its event
const v2 = vs.getSnapshot();
ok(v2 !== v1 && v2.value === live && v2.rev === v1.rev + 1, "versioned: an event → exactly one new wrapper, same live tree");
ok(hits === 2, "versioned: every subscriber is told");
ok(vs.getSnapshot() === v2, "versioned: stable again after the event");
liveRef = { tracks: [], bpm: 90 }; // the engine replaced the tree (load / import)
const v3 = vs.getSnapshot();
ok(v3 !== v2 && v3.value === liveRef, "versioned: a replaced tree is a change even with no event");
unA();
unB();
ok((ls.get("arrange") ?? []).length === 0 && (ls.get("clip") ?? []).length === 0, "versioned: the engine listener goes with the last subscriber");

// event store (session): rebuilt once per event, never between — a view that drifts on its own
// (outputLatency, a frame-time average) must not hand React a new object on back-to-back reads.
let drift = 0;
let esReads = 0;
let evState = { status: "idle" };
const es = eventStore(emitter, ["transport"], () => {
  esReads++;
  return { ...evState, drift: drift++ };
});
const e1 = es.getSnapshot();
ok(es.getSnapshot() === e1 && esReads === 1, "event store: back-to-back reads return the same object (no rebuild between events)");
let eh = 0;
const unE1 = es.subscribe(() => eh++);
const unE2 = es.subscribe(() => eh++);
ok((ls.get("transport") ?? []).length === 1, "event store: one engine listener for all subscribers");
emitter.emit("transport");
const e2 = es.getSnapshot();
ok(eh === 2 && e2 !== e1 && esReads === 2, "event store: an event → subscribers told, one rebuild on the next read");
ok(es.getSnapshot() === e2 && esReads === 2, "event store: stable again until the next event");
// an event that changes nothing this view shows keeps the same object
let calm = { status: "idle" };
const es2 = eventStore(emitter, ["save"], () => ({ ...calm }), true);
const unC = es2.subscribe(() => {});
const c1 = es2.getSnapshot();
emitter.emit("save");
ok(es2.getSnapshot() === c1, "event store: an event that changed nothing → same object (no re-render)");
calm = { status: "error" };
emitter.emit("save");
const c2 = es2.getSnapshot();
ok(c2 !== c1 && c2.status === "error", "event store: a real change → a new object");
ok(Object.isFrozen(c2), "event store: frozen when freeze is on (dev)");
unE1();
unE2();
unC();
ok((ls.get("transport") ?? []).length === 0 && (ls.get("save") ?? []).length === 0, "event store: the engine listener goes with the last subscriber");

console.log(fails ? `snapshot check: ${fails} failure(s)` : "snapshot check: ok");
process.exit(fails ? 1 : 0);
