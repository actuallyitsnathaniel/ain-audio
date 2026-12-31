import { useSyncExternalStore } from "react";
import { engine, type TransportView } from "../engine";
import { snapshotStore } from "../engine/snapshot";

// The transport as an immutable snapshot (02-PLAN 3.4). Components read transport state from
// here during render — never `engine.sequencePlaying` & co. directly (`check:render-reads`).
// Handlers, effects and rAF callbacks may still read the engine: they want the live value.
//
// Every write to a field in the view is followed by one of these events; the snapshot itself
// is re-read and compared by value on each render, so it can't go stale either way.
const store = snapshotStore(engine, ["transport", "arrange", "state"] as const, () =>
  engine.transportView(),
);

export function useTransport(): TransportView {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
