import { useSyncExternalStore } from "react";
import { engine, type InstrumentView, type KeysView } from "../engine";
import { eventStore } from "../engine/snapshot";

// The instrument, the computer keyboard / grid settings, and the held notes, for render
// (02-PLAN 3.4). Event stores: rebuilt once per event — the events `useEngine` re-rendered on —
// and the old object kept when nothing this view shows changed. Read these during render, never
// `engine.synthPatch` / `engine.midiKeys` / `engine.activeNotes()` / … (`check:render-reads`).

const instrument = eventStore(engine, ["patch", "synth", "preset", "midi", "transport"], () => engine.instrumentView());
const keys = eventStore(engine, ["transport", "clip"], () => engine.keysView());
// keys held on the keyboard / MIDI, for the preset lab's on-screen keys
const held = eventStore(engine, ["synth", "midi"], () => engine.activeNotes().sort((a, b) => a - b));

export function useInstrument(): InstrumentView {
  return useSyncExternalStore(instrument.subscribe, instrument.getSnapshot);
}

export function useKeys(): KeysView {
  return useSyncExternalStore(keys.subscribe, keys.getSnapshot);
}

export function useHeldNotes(): number[] {
  return useSyncExternalStore(held.subscribe, held.getSnapshot);
}
