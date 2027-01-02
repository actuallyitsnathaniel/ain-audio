import { useSyncExternalStore } from "react";
import { engine, type LibraryView, type ProjectView } from "../engine";
import { eventStore } from "../engine/snapshot";

// The sample library / imports / drum-lane samples, and the project file + bounce, for render
// (02-PLAN 3.4). Event stores (rebuilt once per event, never between): the project view's
// bounce length walks the arrangement, so recomputing it on every read would cost — per event
// is what `useEngine` re-rendered on anyway. Read these during render, never
// `engine.listLibrary()` / `engine.hasImport()` / `engine.projectFileName()` / …
// (`check:render-reads`).

const library = eventStore(engine, ["arrange", "transport", "clip"], () => engine.libraryView());
const project = eventStore(engine, ["arrange", "transport", "clip"], () => engine.projectView());

export function useLibrary(): LibraryView {
  return useSyncExternalStore(library.subscribe, library.getSnapshot);
}

export function useProject(): ProjectView {
  return useSyncExternalStore(project.subscribe, project.getSnapshot);
}
