import { useSyncExternalStore } from "react";
import { engine } from "../engine";
import type { Arrangement } from "../data/arrangement";
import { versionedStore, type DeepReadonly } from "../engine/snapshot";

// The arrangement (tracks, clips, tempo, meter, loop brace) for render (02-PLAN 3.4).
// The engine edits this tree in place, and it's big, so it isn't copied: every arrange /
// clip event hands React a new versioned handle on the LIVE tree (engine/snapshot.ts
// `versionedStore`; why: 01-AUDIT P4). It's typed DeepReadonly — components can't write to
// it, and handing a piece of it to an engine method that stores objects means copying it
// first (the engine copies on the way in too). Read this during render, never
// `engine.arrangement` (`check:render-reads`).
const store = versionedStore(engine, ["arrange", "clip"] as const, () => engine.arrangement);

export function useArrangement(): DeepReadonly<Arrangement> {
  return useSyncExternalStore(store.subscribe, store.getSnapshot).value;
}

/** A clip in a snapshot, by id (the snapshot twin of `engine.getArrClip`). */
export function findArrClip(arr: DeepReadonly<Arrangement>, trackId: string, clipId: string) {
  return arr.tracks.find((t) => t.id === trackId)?.clips.find((c) => c.id === clipId);
}
