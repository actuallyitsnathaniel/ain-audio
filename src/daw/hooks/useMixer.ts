import { useSyncExternalStore } from "react";
import { engine, type MixerView } from "../engine";
import type { FxDeviceState } from "../fx-chain";
import { snapshotStore, type SnapshotStore } from "../engine/snapshot";

// The mixer for render (02-PLAN 3.4). Read these during render, never `engine.masterVol` /
// `engine.masterDevices()` / `engine.trackDevices()` (`check:render-reads`).
//
// Both are ordinary snapshots — fresh plain views, compared by value, the same object while
// nothing changed, frozen in dev — kept SMALL on purpose: a snapshot re-reads its view per
// subscriber per event, and a turning knob fires ~60 "fx" events a second. One view with every
// track's chain measured 0.9 ms per read at 99 devices; split, a read copies only the chain on
// screen.

const mixer = snapshotStore(engine, ["fx"], () => engine.mixerView());

/** Master fader, the safety limiter, the master chain, the FX clipboard. */
export function useMixer(): MixerView {
  return useSyncExternalStore(mixer.subscribe, mixer.getSnapshot);
}

// one small store per track id, made on first use (a deleted track's store just idles)
const trackStores = new Map<string, SnapshotStore<FxDeviceState[]>>();
function trackStore(id: string): SnapshotStore<FxDeviceState[]> {
  let s = trackStores.get(id);
  if (!s) trackStores.set(id, (s = snapshotStore(engine, ["fx", "arrange"], () => engine.trackFxView(id))));
  return s;
}

/** One track's insert chain, in order. */
export function useTrackFx(trackId: string): FxDeviceState[] {
  const s = trackStore(trackId);
  return useSyncExternalStore(s.subscribe, s.getSnapshot);
}
