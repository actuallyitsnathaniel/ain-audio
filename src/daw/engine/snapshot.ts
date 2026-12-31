// Immutable snapshots of engine state for React (Phase 3.4, 02-PLAN).
//
// `useSyncExternalStore` needs `getSnapshot` to return the SAME object until something really
// changed, or React re-renders forever. So `getSnapshot` reads the module's current view,
// compares it by value with the last snapshot, and hands back the old object when nothing
// moved. The comparison happens on every read, so a snapshot can never go stale even if some
// engine path forgot to emit: the events only decide WHEN React re-reads, never WHAT it sees.
//
// Snapshots are frozen in dev, so a component that tries to write through one throws.
// No imports, no DOM: `scripts/snapshot.check.mjs` runs this file directly under Node.

export interface Emitter<E extends string> {
  on(event: E, fn: () => void): void;
  off(event: E, fn: () => void): void;
}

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
 * A store over one module's view. `read` must build a fresh plain object from engine state
 * and never return engine internals (a live array, a node) — the view is copied data.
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
