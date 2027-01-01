import { useSyncExternalStore } from "react";
import { engine } from "../engine";
import type { Arrangement } from "../data/arrangement";
import { snapshotStore, type DeepReadonly } from "../engine/snapshot";

// The arrangement (tracks, clips, tempo, meter, loop brace) as an immutable snapshot
// (02-PLAN 3.4). The engine edits its tree in place, so this store hands out a deep COPY:
// compared with the live tree on every read, copied again only when it changed. The copy
// is typed DeepReadonly — components can't write to it, and handing a piece of it to an
// engine method that stores objects means copying it first (the engine copies on the way
// in too). Read this during render, never `engine.arrangement` (`check:render-reads`).
const store = snapshotStore(
  engine,
  ["arrange", "clip"] as const,
  () => engine.arrangement,
  false,
  (live) => structuredClone(live),
);

export function useArrangement(): DeepReadonly<Arrangement> {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/** A clip in a snapshot, by id (the snapshot twin of `engine.getArrClip`). */
export function findArrClip(arr: DeepReadonly<Arrangement>, trackId: string, clipId: string) {
  return arr.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
}
