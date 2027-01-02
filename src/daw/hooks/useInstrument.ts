import { useSyncExternalStore } from "react";
import { engine, type InstrumentView, type KeysView, type TrackPatchView } from "../engine";
import { eventStore, snapshotStore, type SnapshotStore } from "../engine/snapshot";

// The instrument, the computer keyboard / grid settings, and the held notes, for render
// (02-PLAN 3.4). Event stores: rebuilt once per event — the events `useEngine` re-rendered on —
// and the old object kept when nothing this view shows changed. Read these during render, never
// `engine.patches` / `engine.midiKeys` / `engine.activeNotes()` / … (`check:render-reads`).

const instrument = eventStore(engine, ["patch", "synth", "preset", "midi", "transport"], () => engine.instrumentView());
// one small store per MIDI track, made on first use (like useTrackFx): the Instrument panel
// shows and edits THAT track's patch, so a read copies one patch, not the whole store
const trackPatchStores = new Map<string, SnapshotStore<{ v: TrackPatchView | null }>>();
function trackPatchStore(id: string): SnapshotStore<{ v: TrackPatchView | null }> {
  let s = trackPatchStores.get(id);
  if (!s) trackPatchStores.set(id, (s = snapshotStore(engine, ["patch", "preset", "arrange"], () => ({ v: engine.trackPatchView(id) }))));
  return s;
}
const keys = eventStore(engine, ["transport", "clip"], () => engine.keysView());
// keys held on the keyboard / MIDI, for the preset lab's on-screen keys
const held = eventStore(engine, ["synth", "midi"], () => engine.activeNotes().sort((a, b) => a - b));

export function useInstrument(): InstrumentView {
  return useSyncExternalStore(instrument.subscribe, instrument.getSnapshot);
}

/** A MIDI track's patch: its key and sound (null if the track is gone or not MIDI). */
export function useTrackPatch(trackId: string): TrackPatchView | null {
  const s = trackPatchStore(trackId);
  return useSyncExternalStore(s.subscribe, s.getSnapshot).v;
}

export function useKeys(): KeysView {
  return useSyncExternalStore(keys.subscribe, keys.getSnapshot);
}

export function useHeldNotes(): number[] {
  return useSyncExternalStore(held.subscribe, held.getSnapshot);
}
