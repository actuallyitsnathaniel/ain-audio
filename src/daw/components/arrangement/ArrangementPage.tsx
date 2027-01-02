// ── ARRANGEMENT PAGE — the linear DAW timeline ───────────────────────────────
// Replaces the loop-based beatmaker body. Layout: a transport bar on top, then
// [ track headers (left) | timeline canvas (right) ], then the selected clip's
// editor below (piano roll for MIDI). Track headers reuse the channel-control
// vocabulary (name/mute/solo/vol/pan/preset). The timeline schedules from the
// engine's arrangement; everything auto-saves to localStorage.

import { useEffect, useRef, useState, useCallback } from "react";
import { engine } from "../../engine";
import { useInstrument } from "../../hooks/useInstrument";
import { useTransport } from "../../hooks/useTransport";
import { useArrangement } from "../../hooks/useArrangement";
import { useMixer, useTrackFx } from "../../hooks/useMixer";
import { useSession } from "../../hooks/useSession";
import { useEdit } from "../../hooks/useEdit";
import { findArrClip } from "../../hooks/useArrangement";
import type { DeepReadonly } from "../../engine/snapshot";
import { useAinFileLaunch } from "../../hooks/useAinFileLaunch";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { Knob } from "../Knob";
import { FxRack } from "../audio-lab/FxRack";
import { FxChainRack } from "../FxChainRack";
import { Instrument } from "../audio-lab/Instrument";
import { PL_KEYMAP } from "../audio-lab/synth-ui";
import { Timeline } from "./Timeline";
import { ClipEditor } from "./ClipEditor";
import { PlaybackPane } from "./PlaybackPane";
import { FileMenu } from "./FileMenu";
import { StudioStatusStrip } from "./StudioStatusStrip";
import { ShortcutsHelp } from "./ShortcutsHelp";
import { TrackFader } from "./TrackFader";
import { AudioAcceptSheet } from "./AudioAcceptSheet";
import { BounceCancelConfirm } from "./BounceCancelConfirm";
import { LibraryPanel } from "./LibraryPanel";
import { openContextMenu } from "../context-menu-bus";
import type { ArrTrack, TrackKind } from "../../data/arrangement";
import {
  importSourceFromFile,
  looksLikeAudioFile,
  type ImportFile,
} from "../../file-source";

const HEAD_H = 38; // must match Timeline
const ROW_H = 80; // must match Timeline ROW_H
const KIND_BAR: Record<TrackKind, string> = {
  midi: "#4a7fd4",
  drum: "#5aa0b8",
  audio: "#7a9a4a",
};
const chip = (active: boolean, danger?: boolean) =>
  "rounded-[3px] border px-1 py-px font-mono text-[10.5px] tracking-[0.04em] transition-colors duration-150 " +
  (active
    ? danger
      ? "border-[color-mix(in_srgb,#e0654f_60%,transparent)] bg-[color-mix(in_srgb,#e0654f_22%,transparent)] text-[#e98c79]"
      : "border-[color-mix(in_srgb,var(--accent)_60%,transparent)] bg-[color-mix(in_srgb,var(--accent)_22%,transparent)] text-accent"
    : "border-line text-faint hover:text-dim");

/** Track arm — same vocabulary as transport ●: square chip + red disk (not a naked circle). */
const armChip = (armed: boolean, arming?: boolean) =>
  "flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[3px] border transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-red-500/60 " +
  (arming
    ? "border-red-500/70 bg-[color-mix(in_srgb,#ef4444_18%,transparent)]"
    : armed
      ? "border-red-500 bg-[color-mix(in_srgb,#ef4444_28%,transparent)] hover:bg-[color-mix(in_srgb,#ef4444_40%,transparent)]"
      : "border-line hover:border-[color-mix(in_srgb,#ef4444_55%,transparent)]");

const armDot = (armed: boolean) =>
  "inline-block size-2 rounded-full transition-[background-color,box-shadow] duration-150 " +
  (armed
    ? "bg-red-500 shadow-[0_0_5px_color-mix(in_srgb,#ef4444_55%,transparent)]"
    : "bg-[color-mix(in_srgb,#ef4444_40%,#5c5c66)]");

function TrackHeader({
  t,
  armed,
  arming,
  selected,
  fxOpen,
  onArm,
  onFx,
}: {
  t: DeepReadonly<ArrTrack>;
  armed: boolean;
  arming?: boolean;
  selected: boolean;
  fxOpen: boolean;
  onArm: (id: string) => void;
  onFx: (id: string) => void;
}) {
  const ins = useInstrument();
  const [editing, setEditing] = useState(false);
  const hasFx = !!t.devices?.length;
  return (
    <div
      className={
        "relative flex flex-col justify-center gap-1 border-b border-line py-1.25 pr-2 pl-3 transition-colors " +
        (selected ? "bg-[color-mix(in_srgb,var(--accent)_10%,transparent)]" : "")
      }
      style={{ height: ROW_H }}
      onPointerDown={(e) => {
        // click the header background (not a button/input/knob/fader) → select the track
        const el = e.target as HTMLElement;
        if (el.closest("button,input,select,svg,[data-fader]")) return;
        engine.selectTrack(t.id);
      }}
      onContextMenu={(e) => {
        if (e.shiftKey) return;
        e.preventDefault();
        engine.selectTrack(t.id);
        openContextMenu({
          x: e.clientX,
          y: e.clientY,
          title: t.name,
          items: [
            { label: "select all clips", onClick: () => engine.selectTrack(t.id) },
            { label: t.mute ? "unmute" : "mute", onClick: () => engine.toggleTrackMute(t.id) },
            { label: t.solo ? "unsolo" : "solo", onClick: () => engine.toggleTrackSolo(t.id) },
            { label: fxOpen ? "hide track fx" : "track fx…", onClick: () => onFx(t.id) },
            { separator: true },
            { label: "delete track", danger: true, onClick: () => engine.removeTrack(t.id) },
          ],
        });
      }}
    >
      {/* kind color rail */}
      <span
        className="absolute inset-y-1 left-0 w-0.75 rounded-r-[1px]"
        style={{ background: KIND_BAR[t.kind] }}
        aria-hidden
      />
      <div className="flex items-center gap-1">
        {editing ? (
          <input
            autoFocus
            defaultValue={t.name}
            onBlur={(e) => {
              engine.renameTrack(t.id, e.target.value.trim() || t.name);
              setEditing(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") setEditing(false);
            }}
            className="w-18 rounded-xs border border-accent bg-panel2 px-1 py-px font-mono text-[11.5px] text-daw-text focus:outline-none"
          />
        ) : (
          <button
            onClick={() => setEditing(true)}
            className="min-w-0 flex-1 truncate text-left font-mono text-[11.5px] tracking-[0.03em] text-dim transition-colors hover:text-daw-text"
            title="rename"
          >
            {t.name}
          </button>
        )}
        <span className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            aria-pressed={armed}
            aria-busy={arming || undefined}
            aria-label={
              arming ? "opening audio input…" : armed ? "disarm track" : "arm track for record"
            }
            onClick={() => onArm(t.id)}
            title={
              arming
                ? "opening input…"
                : t.kind === "audio"
                  ? armed
                    ? "armed — click to disarm"
                    : "arm for audio input (mic/interface) · ● to record"
                  : armed
                    ? "armed — click to disarm"
                    : t.kind === "drum"
                      ? "arm for pads / MIDI · ● records into a drum clip"
                      : "arm for keyboard / MIDI · M for computer keys"
            }
            className={armChip(armed, arming)}
          >
            {arming ? (
              <span
                className="size-2 shrink-0 animate-spin rounded-full border-[1.5px] border-red-500/35 border-t-red-500"
                aria-hidden
              />
            ) : (
              <span className={armDot(armed)} aria-hidden />
            )}
          </button>
          <button className={chip(t.mute, true)} onClick={() => engine.toggleTrackMute(t.id)} title="mute">
            M
          </button>
          <button className={chip(t.solo)} onClick={() => engine.toggleTrackSolo(t.id)} title="solo">
            S
          </button>
          <button
            className="rounded-[3px] border border-line px-1 py-px font-mono text-[10.5px] text-faint transition-colors duration-150 hover:border-[#e0654f] hover:text-[#e98c79]"
            onClick={() => engine.removeTrack(t.id)}
            title="remove track"
          >
            ✕
          </button>
        </span>
      </div>
      {/* fader row: pan · fader · fx · instrument/kind */}
      <div className="flex min-w-0 items-center gap-1">
        <Knob
          value={t.pan}
          min={-1}
          max={1}
          defaultValue={0}
          size={23}
          bipolar
          onChange={(v) => engine.setTrackPan(t.id, v)}
          label=""
          fmt={() => ""}
        />
        <TrackFader
          gain={t.vol}
          getLevel={() => engine.trackLevel(t.id)}
          onChange={(g) => engine.setTrackVol(t.id, g)}
          className="min-w-0 flex-1"
        />
        <button
          className={chip(fxOpen)}
          onClick={() => onFx(t.id)}
          title={
            hasFx
              ? "track fx (" +
                t.devices!.length +
                " device" +
                (t.devices!.length > 1 ? "s" : "") +
                ")"
              : "track fx"
          }
        >
          fx
        </button>
        {t.kind === "midi" ? (
          <select
            value={t.presetId}
            onChange={(e) => engine.setTrackPreset(t.id, e.target.value)}
            className="max-w-22 min-w-0 flex-1 cursor-pointer appearance-none truncate rounded-xs border border-line2 bg-panel2 px-0.75 py-px font-mono text-[10px] text-daw-text hover:border-accent focus:outline-none"
            aria-label="instrument"
            title={t.presetId}
          >
            {ins.patches.map((key) => (
              <option key={key} value={key} className="bg-panel2">
                {key}
              </option>
            ))}
          </select>
        ) : (
          <span className="shrink-0 font-mono text-[10px] text-faint">{t.kind}</span>
        )}
      </div>
    </div>
  );
}

// the master row's fx-panel key in fxTrackId (can't collide with newTrackId ids)
const MASTER_ID = "__master__";

// The MASTER track's header — denser 2-row strip matching TrackHeader.
// pre/post meter tap lives on StudioStatusStrip (don't duplicate here).
function MasterHeader({ fxOpen, onFx }: { fxOpen: boolean; onFx: () => void }) {
  const mix = useMixer();
  return (
    <div className="flex flex-col justify-center gap-0.5 px-2 py-1" style={{ height: ROW_H }}>
      <div className="flex items-center gap-1">
        <span className="font-mono text-[11.5px] tracking-[0.03em] text-accent">master</span>
        <span className="font-mono text-[10px] text-faint">bus</span>
        <button className={"ml-auto " + chip(fxOpen)} onClick={onFx} title="master fx">
          fx
        </button>
      </div>
      <TrackFader
        gain={mix.masterVol}
        getLevel={() => engine.masterLevel()}
        onChange={(g) => engine.setMasterVol(g)}
        className="w-full"
      />
    </div>
  );
}

// The selected track's FX chain, bound to the engine's per-track device API.
function TrackFxPanel({ t }: { t: DeepReadonly<ArrTrack> }) {
  const mix = useMixer();
  const devices = useTrackFx(t.id);
  return (
    <div className="border-t border-line pt-3.5">
      <div className="mb-2.5 font-mono text-[13px] tracking-[0.06em] text-faint">
        track fx — <span className="text-dim">{t.name}</span> · inserted between the track's volume and pan
      </div>
      <FxChainRack
        devices={devices}
        onAdd={(ty) => engine.addTrackDevice(t.id, ty)}
        onRemove={(id) => engine.removeTrackDevice(t.id, id)}
        onMove={(id, to) => engine.moveTrackDevice(t.id, id, to)}
        onSetParams={(id, p) => engine.setTrackDeviceParams(t.id, id, p)}
        onCopy={(id) => engine.copyTrackDevice(t.id, id)}
        onPaste={() => engine.pasteTrackDevice(t.id)}
        onDuplicate={(id) => engine.duplicateTrackDevice(t.id, id)}
        canPaste={mix.clipboard !== null}
        pasteLabel={mix.clipboard}
        readViz={(id) => engine.readTrackFxViz(t.id, id)}
      />
    </div>
  );
}

export function ArrangementPage() {
  const ins = useInstrument();
  const ses = useSession();
  const tp = useTransport();
  useAinFileLaunch();
  const arr = useArrangement();
  const ed = useEdit();
  const tracks = arr.tracks;
  // which track's FX panel is open (toggled from the track header's fx chip)
  const [fxTrackId, setFxTrackId] = useState<string | null>(null);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [acceptOpen, setAcceptOpen] = useState(false);
  // Space during a realtime bounce asks before binning it (see BounceCancelConfirm).
  // Keyed by bounce id rather than a boolean, so the question dies with its bounce
  // and a stale "yes" can't greet the next one.
  const [confirmBounceId, setConfirmBounceId] = useState<number | null>(null);
  const askCancelBounce = tp.bouncing && confirmBounceId === tp.bounceId;
  const mobile = useMediaQuery("(max-width: 767px)");
  const [libOpen, setLibOpen] = useState(() => {
    try {
      const v = localStorage.getItem("ain-library-open");
      if (v === "0") return false;
      if (v === "1") return true;
    } catch {
      /* private mode */
    }
    return typeof window !== "undefined"
      ? !window.matchMedia("(max-width: 767px)").matches
      : true;
  });
  const setLibraryOpen = (open: boolean) => {
    setLibOpen(open);
    try {
      localStorage.setItem("ain-library-open", open ? "1" : "0");
    } catch {
      /* fine */
    }
  };
  const acceptContinue = useRef<(() => void) | null>(null);
  const requestAccept = (after: () => void) => {
    acceptContinue.current = after;
    setAcceptOpen(true);
  };
  const finishAccept = () => {
    setAcceptOpen(false);
    const fn = acceptContinue.current;
    acceptContinue.current = null;
    fn?.();
  };
  const tryArm = (id: string) => {
    const next = engine.armedChannel === id ? null : id;
    const t = next ? tracks.find((x) => x.id === next) : null;
    if (t?.kind === "audio" && !engine.hasAudioAccepted()) {
      requestAccept(() => engine.armChannel(next));
      return;
    }
    engine.armChannel(next);
  };
  const fxTrack = fxTrackId ? tracks.find((t) => t.id === fxTrackId) : undefined; // auto-hides if deleted
  const toggleFx = (id: string) => {
    if (id !== MASTER_ID) engine.selectTrack(id);
    setFxTrackId((cur) => (cur === id ? null : id));
  };
  // timeline zoom / scroll API, filled by <Timeline> — the page key handler drives zoom;
  // the header column forwards plain-wheel vertical scroll into the same view.
  const zoomApiRef = useRef<{
    zoom: (factor: number) => void;
    scrollByY: (dy: number) => void;
    revealBeat: (beat: number, trackIndex: number) => void;
  } | null>(null);
  const headerTracksRef = useRef<HTMLDivElement>(null);
  const onTimelineScrollY = (scrollY: number) => {
    if (headerTracksRef.current)
      headerTracksRef.current.style.transform = `translateY(${-scrollY}px)`;
  };
  // ── pane KEY FOCUS (Ableton-style last-clicked area): edit keys go exclusively to
  // the focused pane. Ref for the (stable) key handler, state for the visual ring.
  const [pane, setPane] = useState<"timeline" | "editor">("timeline");
  const paneRef = useRef<"timeline" | "editor">("timeline");
  const focusPane = (p: "timeline" | "editor") => {
    paneRef.current = p;
    setPane(p);
    // taking focus back to the timeline must also drop the piano roll's DOM focus,
    // or its canvas onKeyDown would double-fire alongside the timeline keys
    if (p === "timeline" && document.activeElement instanceof HTMLElement && document.activeElement.tagName === "CANVAS") document.activeElement.blur();
  };
  // The bottom editor follows the SELECTION: whenever exactly one clip is selected (click,
  // arrow-key, split result…), it edits that clip. A multi-selection keeps the last single
  // editor open. `editSel` is a local fallback (e.g. a double-clicked clip within a multi).
  const [editSel, setEditSel] = useState<{ trackId: string; clipId: string } | null>(null);
  const primary = ed.primaryClip;
  const sel = primary ?? (editSel && findArrClip(arr, editSel.trackId, editSel.clipId) ? editSel : null);
  // Instrument panel: Ableton — the armed MIDI track is what you play/edit.
  // Fall back to the selected MIDI clip's track, then the selected MIDI track.
  const selTrack = sel ? tracks.find((t) => t.id === sel.trackId) : undefined;
  const armedTrack = ed.armedChannel
    ? tracks.find((t) => t.id === ed.armedChannel)
    : undefined;
  const focusedTrack = ed.selTrackId
    ? tracks.find((t) => t.id === ed.selTrackId)
    : undefined;
  const instrumentTrack =
    (armedTrack?.kind === "midi" ? armedTrack : undefined) ||
    (selTrack?.kind === "midi" ? selTrack : undefined) ||
    (focusedTrack?.kind === "midi" ? focusedTrack : undefined);
  const selMidiTrack = instrumentTrack;

  // Everything the studio sets up for as long as it's on screen hangs off its root element — a
  // React 19 ref callback with cleanup, not three mount effects (audit U4). Each block returns its
  // own cleanup: (1) the studio lifecycle (live MIDI → tracks, persisted audio, instrument warm-up;
  // leaving stops the arrangement), (2) the computer MIDI keyboard, (3) the global shortcuts + paste.
  const studioRef = useCallback((el: HTMLElement | null) => {
    if (!el) return;
    const cleanups = [
      (() => {
        engine.setStudioOpen(true); // live MIDI belongs to tracks; Lab patch stays on `/`
        void engine.loadPersistedAudio(); // re-hydrate imported audio clips from IndexedDB
        engine.warmArrangement(); // decode restored tracks' instruments up front
        return () => {
          engine.setStudioOpen(false);
          if (engine.arrangeMode) engine.stopArrangement();
        };
      })(),
      (() => {
        const held: Record<string, number> = {};
        const typing = (t: EventTarget | null) => {
          const el = t as HTMLElement | null;
          const tag = (el?.tagName || "").toLowerCase();
          return tag === "input" || tag === "textarea" || !!el?.isContentEditable;
        };
        const inLibrary = (t: EventTarget | null) =>
          !!(t as HTMLElement | null)?.closest?.("[data-library-panel]");
        const releaseAll = () => {
          for (const k of Object.keys(held)) {
            engine.noteOff(held[k]);
            delete held[k];
          }
        };
        const dn = (e: KeyboardEvent) => {
          if (!engine.midiKeys) return;
          if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
          if (typing(e.target) || inLibrary(e.target)) return;
          const key = e.key.toLowerCase();
          if (key === "z") {
            e.preventDefault();
            engine.setMidiOctave(engine.midiOctave - 1);
            return;
          }
          if (key === "x") {
            e.preventDefault();
            engine.setMidiOctave(engine.midiOctave + 1);
            return;
          }
          if (key === "c") {
            e.preventDefault();
            engine.setMidiVel(engine.midiVel - 0.1);
            return;
          }
          if (key === "v") {
            e.preventDefault();
            engine.setMidiVel(engine.midiVel + 0.1);
            return;
          }
          const base = PL_KEYMAP[key];
          if (base === undefined || held[key] !== undefined) return;
          e.preventDefault();
          const m = base + engine.midiOctave * 12;
          held[key] = m;
          engine.noteOn(m, engine.midiVel);
        };
        const up = (e: KeyboardEvent) => {
          const key = e.key.toLowerCase();
          if (held[key] !== undefined) {
            engine.noteOff(held[key]);
            delete held[key];
          }
          // toggling M off mid-hold: release everything
          if (key === "m" && !engine.midiKeys) releaseAll();
        };
        window.addEventListener("keydown", dn);
        window.addEventListener("keyup", up);
        return () => {
          releaseAll();
          window.removeEventListener("keydown", dn);
          window.removeEventListener("keyup", up);
        };
      })(),
      (() => {
        const typing = (t: EventTarget | null) => {
          const el = t as HTMLElement | null;
          const tag = (el?.tagName || "").toLowerCase();
          return tag === "input" || tag === "textarea" || !!el?.isContentEditable;
        };
        const inLibrary = (t: EventTarget | null) =>
          !!(t as HTMLElement | null)?.closest?.("[data-library-panel]");
        const onKey = (e: KeyboardEvent) => {
          if (typing(e.target)) return;
          const lib = inLibrary(e.target);
          const meta = e.metaKey || e.ctrlKey;
          const key = e.key.toLowerCase();
          // Ableton M — Computer MIDI Keyboard on/off (before other letter shortcuts)
          if (key === "m" && !meta && !e.shiftKey && !e.altKey) {
            if (lib) return;
            e.preventDefault();
            engine.toggleMidiKeys();
            return;
          }
          // when MIDI keys are on, letter-row pitches + Z/X/C/V are owned by the play
          // handler above — don't steal them for L-loop / etc.
          if (engine.midiKeys && !meta) {
            if (PL_KEYMAP[key] !== undefined || key === "z" || key === "x" || key === "c" || key === "v") return;
          }
          // ── a realtime bounce owns the transport ──
          // Space asks to cancel (the reflex when you want the noise to stop); the other
          // transport keys are swallowed, since moving the playhead mid-capture would
          // record the jump into the file.
          if (engine.bouncing) {
            if (e.code === "Space" || e.code === "Home" || e.code === "End" || key === "l") {
              e.preventDefault();
              if (e.code === "Space") setConfirmBounceId(engine.bounceId);
              return;
            }
          }
          if (meta && key === "s") {
            e.preventDefault();
            if (!engine.bouncing)
              window.dispatchEvent(
                new CustomEvent("ain-file-cmd", {
                  detail: e.shiftKey ? "saveAs" : "save",
                }),
              );
            return;
          }
          if (meta && key === "o") {
            e.preventDefault();
            if (!engine.bouncing)
              window.dispatchEvent(
                new CustomEvent("ain-file-cmd", { detail: "open" }),
              );
            return;
          }
          // ── GLOBAL: transport + undo, whatever pane is focused ──
          if (e.code === "Space") { e.preventDefault(); if (e.shiftKey) engine.playArrangementFromCursor(); else engine.toggleArrangement(); return; }
          if (e.code === "Home") { if (lib) return; e.preventDefault(); engine.cursorToStart(); return; }
          if (e.code === "End") { if (lib) return; e.preventDefault(); engine.cursorToEnd(); return; }
          if (key === "l" && !meta) {
            if (lib) return;
            e.preventDefault();
            const l = engine.arrangement.loop;
            if (l) engine.setArrangementLoop(l.start, l.end, !l.on);
            else engine.setArrangementLoop(0, engine.arrangement.beatsPerBar * 4, true);
            return;
          }
          // ⌘L — set loop brace from the time / clip selection (and turn it on)
          // ⌘⇧L — Ableton Select Loop: select everything inside the brace + focus it
          if (key === "l" && meta) {
            e.preventDefault();
            if (e.shiftKey) {
              engine.selectLoopContents();
              return;
            }
            if (!engine.loopFromSelection()) {
              const l = engine.arrangement.loop;
              if (l) engine.setArrangementLoop(l.start, l.end, !l.on);
              else engine.setArrangementLoop(0, engine.arrangement.beatsPerBar * 4, true);
            }
            return;
          }
          // MIDI record (first slice) — Shift+R so bare R keeps reverse-selection
          if (key === "r" && e.shiftKey && !meta) {
            e.preventDefault();
            engine.toggleRecord();
            return;
          }
          // (undo keeps the surviving selection, so the editor stays open — the ClipEditor
          // remounts its roll/grid via engine.undoStamp to show the restored content).
          // Editor pane: scope ⌘Z to that clip's content/slip/swing edits (roll-local) —
          // timeline focus undoes anything on the shared stack. Read clip id live from the
          // engine (this effect has [] deps — don't close over React `sel`).
          if (meta && e.key.toLowerCase() === "z") {
            e.preventDefault();
            const clip = engine.selClips.size === 1 ? engine.primaryClip() : null;
            const scope =
              paneRef.current === "editor" && clip ? "content:" + clip.clipId : undefined;
            if (e.shiftKey) engine.redo(scope);
            else engine.undo(scope);
            return;
          }
          if (meta && e.key.toLowerCase() === "y") {
            e.preventDefault();
            const clip = engine.selClips.size === 1 ? engine.primaryClip() : null;
            const scope =
              paneRef.current === "editor" && clip ? "content:" + clip.clipId : undefined;
            engine.redo(scope);
            return;
          }
          // grid size: ⌘1 finer · ⌘2 coarser (Ableton) — PANE-AWARE: steps the timeline's
          // snap ladder or the piano roll's own grid, whichever pane has key focus
          if (meta && (e.key === "1" || e.key === "2")) {
            e.preventDefault();
            if (paneRef.current === "timeline") {
              const grid = [engine.arrangement.beatsPerBar, 1, 0.5, 0.25, 0.125]; // bar → 1/32
              const i = grid.findIndex((g) => Math.abs(g - engine.snapBeats) < 1e-6);
              engine.setSnapBeats(e.key === "1" ? (i < 0 ? 0.25 : grid[Math.min(grid.length - 1, i + 1)]) : i < 0 ? 1 : grid[Math.max(0, i - 1)]);
            } else {
              const grid = [1, 0.5, 0.25, 0.125]; // 1/4 → 1/32
              const i = grid.findIndex((g) => Math.abs(g - engine.rollSnapBeats) < 1e-6);
              const at = i < 0 ? 2 : i; // unknown value → treat as 1/16
              engine.setRollSnapBeats(e.key === "1" ? grid[Math.min(grid.length - 1, at + 1)] : grid[Math.max(0, at - 1)]);
            }
            return;
          }
          // ── everything below is TIMELINE-scoped: skip when the editor pane has focus
          // (the piano roll / editors handle their own keys there) or the library list
          // (Finder-style select / arrows / ⌫ / ⌘A live on the panel) ──
          if (paneRef.current !== "timeline" || lib) return;
          // timeline zoom: + / − Ableton-style, and ⌘+/− (intercepted — this page's zoom,
          // not the browser's). "=" is the unshifted + key.
          if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomApiRef.current?.zoom(1.25); return; }
          if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomApiRef.current?.zoom(1 / 1.25); return; }
          // select-all
          if (meta && e.key.toLowerCase() === "a") { e.preventDefault(); engine.selectAllClips(); return; }
          // delete every selected clip
          if (e.key === "Delete" || e.key === "Backspace") {
            const ids = [...engine.selClips];
            if (!ids.length) return;
            e.preventDefault();
            engine.deleteSelectedClips();
            setEditSel(null);
            return;
          }
          // duplicate every selected clip (⌘D)
          if (meta && e.key.toLowerCase() === "d") {
            if (!engine.selClips.size) return;
            e.preventDefault();
            engine.duplicateSelectedClips();
            return;
          }
          // time-editing: ⌘E split · ⌘J consolidate · ⌘I insert silence (at the insert marker)
          if (meta && e.key.toLowerCase() === "e") { e.preventDefault(); engine.splitAtInsert(); return; }
          if (meta && e.key.toLowerCase() === "j") { e.preventDefault(); void engine.consolidateSelection(); return; }
          if (meta && e.key.toLowerCase() === "i") { e.preventDefault(); engine.insertSilence(); return; }
          // clipboard: ⌘C copy · ⌘X cut · ⌘V paste (at the insert marker)
          if (meta && e.key.toLowerCase() === "c") { if (engine.selClips.size) { e.preventDefault(); engine.copySelection(); } return; }
          if (meta && e.key.toLowerCase() === "x") { if (engine.selClips.size) { e.preventDefault(); engine.cutSelection(); setEditSel(null); } return; }
          // ⌘V: OS file paste is the `paste` listener (Finder files → down tracks).
          // In-app clip clipboard is handled there too so Finder files can win.
          // arrow keys — brace focus wins (Ableton), then selection, then cursor
          if (engine.braceFocus && engine.arrangement.loop) {
            const grid = engine.snapBeats > 0 ? engine.snapBeats : 1;
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              if (meta) engine.resizeLoopBrace(-grid);
              else engine.nudgeLoopBrace(-grid);
              return;
            }
            if (e.key === "ArrowRight") {
              e.preventDefault();
              if (meta) engine.resizeLoopBrace(grid);
              else engine.nudgeLoopBrace(grid);
              return;
            }
            if (e.key === "ArrowUp") {
              e.preventDefault();
              if (meta) engine.scaleLoopBrace(0.5);
              else engine.nudgeLoopBraceByLength(-1);
              return;
            }
            if (e.key === "ArrowDown") {
              e.preventDefault();
              if (meta) engine.scaleLoopBrace(2);
              else engine.nudgeLoopBraceByLength(1);
              return;
            }
          }
          if (engine.selClips.size) {
            // "0" — deactivate/reactivate the selected clips (Ableton)
            if (e.key === "0" && !meta) { e.preventDefault(); engine.toggleMuteSelection(); return; }
            const step = meta ? 0.25 : engine.snapBeats > 0 ? engine.snapBeats : 1; // ⌘ = fine (1/16)
            if (e.key === "ArrowLeft") { e.preventDefault(); if (e.shiftKey) engine.resizeSelection(-step); else engine.nudgeSelection(-step); return; }
            if (e.key === "ArrowRight") { e.preventDefault(); if (e.shiftKey) engine.resizeSelection(step); else engine.nudgeSelection(step); return; }
            if (e.key === "ArrowUp") { e.preventDefault(); engine.moveSelectionTracks(-1); return; }
            if (e.key === "ArrowDown") { e.preventDefault(); engine.moveSelectionTracks(1); return; }
            if (e.key.toLowerCase() === "r" && !meta) { e.preventDefault(); engine.reverseSelection(); return; }
          } else {
            // no selection → arrows move the merged cursor. ⌘⇧←/→ jumps to the prev/next
            // clip edge; ⌘←/→ steps fine (1/16); plain ←/→ steps the grid.
            if (e.key === "ArrowLeft") { e.preventDefault(); if (meta && e.shiftKey) engine.cursorToClipEdge(-1); else engine.moveCursor(-1, meta); return; }
            if (e.key === "ArrowRight") { e.preventDefault(); if (meta && e.shiftKey) engine.cursorToClipEdge(1); else engine.moveCursor(1, meta); return; }
          }
          if (e.key === "Escape") { engine.clearSelection(); setEditSel(null); return; }
        };
        const onPaste = (e: ClipboardEvent) => {
          if (typing(e.target)) return;
          if (inLibrary(e.target)) return;
          const list = e.clipboardData?.files;
          const audio: ImportFile[] = [];
          const seen = new Set<string>();
          const add = (f: File) => {
            const k = `${f.name}|${f.size}|${f.lastModified}`;
            if (seen.has(k) || !looksLikeAudioFile(f)) return;
            seen.add(k);
            audio.push({ file: f, ...importSourceFromFile(f) });
          };
          if (list) for (const f of Array.from(list)) add(f);
          const items = e.clipboardData?.items;
          if (items) {
            for (const it of Array.from(items)) {
              if (it.kind !== "file") continue;
              const f = it.getAsFile();
              if (f) add(f);
            }
          }
          if (audio.length) {
            e.preventDefault();
            void engine.importAudioBatch(audio).then((ids) => {
              if (!ids.length) return;
              engine.placeLibraryClips(ids, { acrossTracks: true });
            });
            return;
          }
          if (paneRef.current !== "timeline") return;
          if (!engine.hasClipboard()) return;
          e.preventDefault();
          engine.pasteClipboard();
        };
        window.addEventListener("keydown", onKey);
        window.addEventListener("paste", onPaste);
        return () => {
          window.removeEventListener("keydown", onKey);
          window.removeEventListener("paste", onPaste);
        };
      })(),
    ];
    return () => cleanups.forEach((c) => c?.());
  }, []);

  // Ableton Computer MIDI Keyboard (M): when on, letter keys play the armed/selected
  // track via noteOn — independent of whether Instrument is mounted (that was the bug).

  // ── the arrangement is the KEYBOARD AUTHORITY (not DOM focus) — with PANE FOCUS ──
  // A single page-level handler routes keys. TRANSPORT + UNDO are global (Space always
  // plays, like Ableton). EDIT keys go exclusively to the pane that has KEY FOCUS —
  // "timeline" (default) or "editor" (the bottom instrument/clip/fx region) — set by
  // the last pointer-down (Ableton/Logic's last-clicked-area model). The piano roll's
  // own note keys live on its DOM-focused canvas, so they're exclusive by nature; when
  // the timeline takes focus back we blur that canvas so keys can't double-fire.

  // load the track's patch into the shared Instrument (armed / selected MIDI track)
  useEffect(() => {
    if (selMidiTrack?.presetId) engine.setSynthPatch(selMidiTrack.presetId);
  }, [selMidiTrack?.id, selMidiTrack?.presetId]);

  // write Instrument selector changes back onto the live MIDI destination only —
  // do NOT depend on the track object, or arming another track can clobber its preset
  // with the previous track's patch in the same effect flush.
  useEffect(() => {
    const dest =
      engine.arrangement.tracks.find(
        (x) => x.id === engine.armedChannel && x.kind === "midi",
      ) ||
      engine.arrangement.tracks.find(
        (x) => x.id === engine.selTrackId && x.kind === "midi",
      );
    if (dest && dest.presetId !== engine.synthPatch)
      engine.setTrackPreset(dest.id, engine.synthPatch);
    // (follow-up, audit U4: this "state changed → write it back" effect belongs where the patch
    // changes, not after a render)
  }, [ins.patchId]);

  const addTrack = (kind: TrackKind) => {
    engine.addTrack(kind);
  };

  // when nothing renders in the editor region, key focus falls back to the timeline.
  // The VISIBLE pane derives; the key handler's ref resets when the editor pane unmounts — its
  // ref callback's cleanup, however it closed (no effect, audit U4). Any editor reopening path
  // (double-click, fx chip) calls focusPane itself.
  const editorOpen = !!(selMidiTrack || sel || fxTrack || fxTrackId === MASTER_ID);
  const editorPaneRef = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    return () => {
      paneRef.current = "timeline";
    };
  }, []);
  const paneShown = editorOpen ? pane : "timeline";
  // the focused pane's cue (box-shadow ring — no layout shift)
  const focusRing = " ring-1 ring-[color-mix(in_srgb,var(--accent)_30%,transparent)]";

  return (
    <main
      ref={studioRef}
      id="studio"
      data-screen-label="studio"
      // Desktop: a real height, not just a minimum. The timeline owns vertical scroll, so the
      // page must not grow with the track list (it did — the canvas was sized to every track,
      // 2600 px at 32 tracks, and repainted whole; 01-AUDIT P5). Below 560 px tall the page
      // scrolls instead of crushing the timeline. Mobile keeps page scroll: the pre-tabs
      // layout leaves the timeline a sliver, so the page is how you reach the tracks.
      className="relative z-1 flex min-h-[calc(100vh-3.5rem)] flex-col pt-14 min-[768px]:h-dvh min-[768px]:min-h-[560px]"
    >
      {/* Studio app chrome — full-bleed DAW, not a numbered portfolio section.
          Padding matches the site transport bar (px-4) so File lines up under AIN·STUDIO. */}
      <div className="mx-auto flex min-h-0 w-full max-w-400 flex-1 flex-col px-4 pb-3 max-[767px]:px-3">
        {/* toolbar — File flush left; no redundant "studio" title (lives in the nav mark) */}
        <header className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line py-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <FileMenu
              prefsOpen={prefsOpen}
              onPrefsOpenChange={setPrefsOpen}
              onRequestAccept={requestAccept}
              onNewProject={() => {
                if (
                  window.confirm(
                    "New project — this clears the arrangement (tracks, clips, undo). Your audio library stays in this browser. Continue?",
                  )
                ) {
                  void engine.newProject();
                  setEditSel(null);
                }
              }}
            />
            <span className="mx-0.5 hidden h-4 w-px bg-line sm:block" aria-hidden />
            <span className="font-mono text-[11.5px] tracking-widest text-faint">
              +
            </span>
            <button
              type="button"
              className="flex h-9 items-center rounded-sm border border-line2 px-2.5 font-mono text-[12.5px] text-dim transition-colors hover:border-accent hover:text-accent"
              onClick={() => addTrack("midi")}
            >
              midi
            </button>
            <button
              type="button"
              className="flex h-9 items-center rounded-sm border border-line2 px-2.5 font-mono text-[12.5px] text-dim transition-colors hover:border-accent hover:text-accent"
              onClick={() => addTrack("drum")}
            >
              drum
            </button>
            <button
              type="button"
              className="flex h-9 items-center rounded-sm border border-line2 px-2.5 font-mono text-[12.5px] text-dim transition-colors hover:border-accent hover:text-accent"
              onClick={() => addTrack("audio")}
            >
              audio
            </button>
            <span className="mx-0.5 hidden h-5 w-px bg-line sm:block" aria-hidden />
            <button
              type="button"
              className={
                "flex h-9 items-center rounded-sm border px-2.5 font-mono text-[12.5px] transition-colors " +
                (libOpen
                  ? "border-accent text-accent"
                  : "border-line2 text-dim hover:border-accent hover:text-accent")
              }
              aria-pressed={libOpen}
              onClick={() => setLibraryOpen(!libOpen)}
              title="User audio library"
            >
              library
            </button>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <ShortcutsHelp />
          </div>
        </header>

        {/* workspace */}
        <div
          className="mt-2 flex min-h-0 flex-1 flex-col overflow-hidden rounded-sm border border-line bg-[#0c0c10]"
          onPointerDownCapture={() => focusPane("timeline")}
        >
          <PlaybackPane />

          <div className="px-2 pt-1.5 pb-1">
            <StudioStatusStrip
              onOpenIo={() => {
                if (!engine.hasAudioAccepted()) {
                  requestAccept(() => setPrefsOpen(true));
                  return;
                }
                setPrefsOpen(true);
              }}
            />
          </div>

          {/* library (left) + track headers + timeline, MASTER pinned below.
              Timeline owns vertical scroll (Ableton plain-wheel); headers follow via onScrollY. */}
          <div
            className={
              "relative mx-2 mb-2 flex min-h-0 flex-1 overflow-hidden rounded-sm border border-line min-[768px]:min-h-[260px]" +
              (editorOpen && paneShown === "timeline" ? focusRing : "")
            }
          >
            {libOpen && !mobile && (
              <LibraryPanel
                onReveal={(hit) => {
                  setEditSel({ trackId: hit.trackId, clipId: hit.clipId });
                  focusPane("timeline");
                  zoomApiRef.current?.revealBeat(hit.startBeat, hit.trackIndex);
                }}
                onClose={() => setLibraryOpen(false)}
              />
            )}
            {libOpen && mobile && (
              <div className="absolute inset-0 z-20 flex bg-[#0c0c10]/80">
                <LibraryPanel
                  onReveal={(hit) => {
                    setEditSel({ trackId: hit.trackId, clipId: hit.clipId });
                    focusPane("timeline");
                    zoomApiRef.current?.revealBeat(hit.startBeat, hit.trackIndex);
                    setLibraryOpen(false);
                  }}
                  onClose={() => setLibraryOpen(false)}
                />
                <button
                  type="button"
                  className="min-w-0 flex-1"
                  aria-label="Close library"
                  onClick={() => setLibraryOpen(false)}
                />
              </div>
            )}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <div className="flex min-h-0 flex-1 overflow-hidden">
              <div
                className="flex w-75 shrink-0 flex-col overflow-hidden border-r border-line bg-[#0e0e12]"
                onWheel={(e) => {
                  // headers: plain wheel scrolls tracks (same axis as timeline). Shift does
                  // NOT pan time here — horizontal scroll only when the pointer is over
                  // the timeline canvas (Ableton + the requested gesture).
                  if (e.metaKey || e.ctrlKey || e.shiftKey) return;
                  e.preventDefault();
                  zoomApiRef.current?.scrollByY(e.deltaY);
                }}
              >
                <div className="shrink-0 border-b border-line" style={{ height: HEAD_H }} />
                <div className="min-h-0 flex-1 overflow-hidden">
                  <div ref={headerTracksRef} className="will-change-transform">
                    {tracks.map((t) => (
                      <TrackHeader
                        key={t.id}
                        t={t}
                        armed={ed.armedChannel === t.id}
                        arming={
                          ed.armedChannel === t.id &&
                          t.kind === "audio" &&
                          ses.inputStatus === "pending"
                        }
                        selected={ed.selTrackId === t.id}
                        fxOpen={fxTrackId === t.id}
                        onArm={tryArm}
                        onFx={toggleFx}
                      />
                    ))}
                    {tracks.length === 0 && (
                      <div className="px-2.5 py-3 font-mono text-[11.5px] leading-snug text-faint">
                        no tracks — add midi / drum / audio above, then double-click a
                        lane.
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <div className="min-h-0 min-w-0 flex-1">
                <Timeline
                  onEditClip={(trackId, clipId) => {
                    setEditSel({ trackId, clipId });
                    focusPane("editor");
                  }}
                  zoomApiRef={zoomApiRef}
                  onScrollY={onTimelineScrollY}
                />
              </div>
            </div>
            <div className="flex border-t border-line">
              <div className="w-75 shrink-0 border-r border-line bg-[color-mix(in_srgb,var(--accent)_7%,#0e0e12)]">
                <MasterHeader
                  fxOpen={fxTrackId === MASTER_ID}
                  onFx={() => toggleFx(MASTER_ID)}
                />
              </div>
              <div className="flex min-w-0 flex-1 items-center bg-[#0a0a0e] px-3">
                <span className="font-mono text-[11.5px] tracking-[0.08em] text-faint">
                  sum bus · all tracks → master fx → out
                </span>
              </div>
            </div>
            </div>
          </div>

          {editorOpen && (
            <div
              ref={editorPaneRef}
              className={
                // desktop: the studio has a fixed height now, so the editor takes at most half
                // of the workspace and scrolls inside past that — the timeline keeps the rest
                "mx-2 mb-2 flex shrink-0 flex-col gap-2.5 rounded-sm border border-line2 bg-[#0a0a0e] p-2.5 min-[768px]:max-h-[50%] min-[768px]:overflow-y-auto " +
                (paneShown === "editor" ? focusRing : "")
              }
              onPointerDownCapture={() => focusPane("editor")}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-mono text-[11.5px] tracking-widest text-faint">
                  EDITOR
                </span>
                <span className="min-w-0 truncate font-mono text-[12px] text-dim">
                  {[
                    sel &&
                      (findArrClip(arr, sel.trackId, sel.clipId)?.name ||
                        selTrack?.name ||
                        "clip"),
                    selMidiTrack && `${selMidiTrack.name} · instrument`,
                    fxTrack && `${fxTrack.name} fx`,
                    fxTrackId === MASTER_ID && "master fx",
                  ]
                    .filter(Boolean)
                    .join(" · ") || "select a clip or open fx"}
                </span>
              </div>
              {sel && <ClipEditor trackId={sel.trackId} clipId={sel.clipId} />}
              {selMidiTrack && <Instrument />}
              {fxTrack && <TrackFxPanel t={fxTrack} />}
              {fxTrackId === MASTER_ID && (
                <FxRack hint="master fx — every track sums into this chain · add devices, drag ⠿ to reorder" />
              )}
            </div>
          )}
        </div>
      </div>

      {acceptOpen && (
        <div data-audio-accept>
          <AudioAcceptSheet onDone={finishAccept} />
        </div>
      )}

      {askCancelBounce && (
        <BounceCancelConfirm
          onKeep={() => setConfirmBounceId(null)}
          onCancelBounce={() => {
            engine.cancelBounce();
            setConfirmBounceId(null);
          }}
        />
      )}
    </main>
  );
}
