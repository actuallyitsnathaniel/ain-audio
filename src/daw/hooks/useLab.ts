import { useSyncExternalStore } from "react";
import { engine, type LabView } from "../engine";
import { snapshotStore } from "../engine/snapshot";

// The lab player (home / project-page A/B track player) as an immutable snapshot (02-PLAN 3.4).
// Read it during render instead of `engine.track` / `engine.wet` & co. (`check:render-reads`).
// Whether it's playing lives in the transport: `useTransport().labPlaying`.
const store = snapshotStore(engine, ["state", "track", "ready", "wet"] as const, () =>
  engine.labView(),
);

export function useLab(): LabView {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
