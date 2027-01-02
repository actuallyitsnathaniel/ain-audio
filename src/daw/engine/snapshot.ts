// Immutable snapshots of engine state for React (Phase 3.4, 02-PLAN).
//
// `useSyncExternalStore` needs `getSnapshot` to return the SAME object until something really
// changed, or React re-renders forever. So `getSnapshot` reads the module's current view,
// compares it by value with the last snapshot, and hands back the old object when nothing
// moved. The comparison happens on every read, so a snapshot can never go stale even if some
// engine path forgot to emit: the events only decide WHEN React re-reads, never WHAT it sees.
//
// Snapshots are frozen in dev, so a component that tries to write through one throws.
// Live data the engine edits in place (the arrangement) goes through `versionedStore` instead.
// No imports, no DOM: `scripts/snapshot.check.mjs` runs this file directly under Node.

export interface Emitter<E extends string> {
  on(event: E, fn: () => void): void;
  off(event: E, fn: () => void): void;
}

/** What a component gets: the compiler refuses writes anywhere in it, and refuses handing a
 * piece of it to an engine method that takes a mutable object (copy it first). */
export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? readonly DeepReadonly<U>[]
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

/** A private, writable working copy of a snapshot piece (to edit, then hand to the engine). */
export const mutableCopy = <T>(v: DeepReadonly<T>): T => structuredClone(v) as T;

export interface SnapshotStore<T> {
  subscribe(onChange: () => void): () => void;
  getSnapshot(): T;
}

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && (Object.getPrototypeOf(v) === Object.prototype || Array.isArray(v));

/** Deep equality for the plain data a view is made of (objects, arrays, primitives). */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!isPlain(a) || !isPlain(b)) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if (!(k in b) || !sameValue(a[k], b[k])) return false;
  return true;
}

function deepFreeze<T>(v: T): T {
  if (isPlain(v) && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}

const DEV = !!(import.meta as { env?: { DEV?: boolean } }).env?.DEV;

/**
 * A store over one module's view. `read` must build a fresh plain object from engine state (a
 * view) and never return engine internals — for live engine data use `versionedStore`.
 */
export function snapshotStore<T extends object, E extends string>(
  emitter: Emitter<E>,
  events: readonly E[],
  read: () => T,
  freeze = DEV,
): SnapshotStore<T> {
  let current: T | null = null;
  return {
    subscribe(onChange) {
      events.forEach((e) => emitter.on(e, onChange));
      return () => events.forEach((e) => emitter.off(e, onChange));
    },
    getSnapshot() {
      const next = read();
      if (current !== null && sameValue(current, next)) return current;
      current = freeze ? deepFreeze(next) : next;
      return current;
    },
  };
}

/**
 * A store whose view is rebuilt once per event, never between events. For views that read
 * something that drifts on its own — `ctx.outputLatency`, a frame-time average — where
 * `snapshotStore`'s read-every-time compare would hand React a different object on back-to-back
 * reads ("getSnapshot should be cached") and can loop.
 *
 * On an event: mark dirty and tell subscribers (one shared engine listener, however many
 * components). On the next read: rebuild, and keep the previous object if the new view is
 * equal by value — so an event that changed nothing here doesn't re-render. Frozen in dev.
 * Freshness is the events': exactly what `useEngine` (which this replaces) re-rendered on.
 */
export function eventStore<T, E extends string>(
  emitter: Emitter<E>,
  events: readonly E[],
  read: () => T,
  freeze = DEV,
): SnapshotStore<T> {
  let current: T | undefined;
  let dirty = true;
  const listeners = new Set<() => void>();
  const on = () => {
    dirty = true;
    listeners.forEach((fn) => fn());
  };
  return {
    subscribe(onChange) {
      if (listeners.size === 0) events.forEach((e) => emitter.on(e, on));
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
        if (listeners.size === 0) {
          events.forEach((e) => emitter.off(e, on));
          dirty = true; // unobserved from here on: the next reader rebuilds
        }
      };
    },
    getSnapshot() {
      if (!dirty && current !== undefined) return current;
      dirty = false;
      const next = read();
      if (current !== undefined && sameValue(current, next)) return current;
      current = freeze ? deepFreeze(next) : next;
      return current;
    },
  };
}

/** A versioned handle on live engine data: a new wrapper per change, the same `value` inside. */
export interface Versioned<T> {
  readonly rev: number;
  readonly value: T;
}

/**
 * A store over LIVE engine data that the engine edits in place (the arrangement tree), where
 * copying or comparing the whole thing per read is too slow (01-AUDIT P4: a deep compare +
 * `structuredClone` per read made a 51k-note session 8x slower to repaint and kept the main
 * thread ~87% busy during a MIDI take).
 *
 * Every listed event bumps `rev` and hands out a NEW wrapper around the same live object, so
 * React re-renders; reads between events return the same wrapper, so it doesn't loop. If
 * `read()` returns a different object (the engine replaced the tree), that's a change too.
 *
 * Nothing is copied, so the guarantees are narrower than `snapshotStore`'s:
 *  - it's only as fresh as the events: an engine edit that emits nothing isn't seen until the
 *    next event (same as `useEngine`, which it replaces);
 *  - read-only is the TYPE's (DeepReadonly), not enforced at runtime — a cast that writes
 *    through it writes the engine's tree. Engine setters still copy what they're handed, and
 *    a component edits a `mutableCopy()`.
 * No tearing: React re-renders external-store updates synchronously, and the engine only
 * edits outside render.
 */
export function versionedStore<T extends object, E extends string>(
  emitter: Emitter<E>,
  events: readonly E[],
  read: () => T,
): SnapshotStore<Versioned<T>> {
  let current: Versioned<T> = { rev: 0, value: read() };
  const bump = () => {
    current = { rev: current.rev + 1, value: read() };
  };
  // one engine listener for all subscribers: one bump per event, however many components
  const listeners = new Set<() => void>();
  const on = () => {
    bump();
    listeners.forEach((fn) => fn());
  };
  return {
    subscribe(onChange) {
      if (listeners.size === 0) events.forEach((e) => emitter.on(e, on));
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
        if (listeners.size === 0) events.forEach((e) => emitter.off(e, on));
      };
    },
    getSnapshot() {
      if (read() !== current.value) bump();
      return current;
    },
  };
}
