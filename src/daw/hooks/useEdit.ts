import { useSyncExternalStore } from "react";
import { engine, type EditView } from "../engine";
import { snapshotStore } from "../engine/snapshot";

// The studio's editing state — selected track, armed track, time selection, insert cursor,
// brace focus — as an immutable snapshot (02-PLAN 3.4). Read it during render instead of
// `engine.selTrackId` / `engine.armedChannel` & co. (`check:render-reads`). Separate from
// `useArrangement()` so a selection change doesn't re-copy the song.
const store = snapshotStore(engine, ["select", "clip", "arrange", "transport"] as const, () =>
  engine.editView(),
);

export function useEdit(): EditView {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
