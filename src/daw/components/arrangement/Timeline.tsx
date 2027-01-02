// ── TIMELINE — the arrangement canvas (tracks × time, clips as blocks) ───────
// Models the PianoRoll canvas pattern: one useRafLoop render, beatToX/xToBeat time
// axis, but the vertical axis is a track index (not pitch). Clips are colored
// blocks placed at [beatToX(startBeat), trackY]; drag to move (snap, ⌘=free),
// drag the right edge to resize, ⌥-drag/⌘D to duplicate, double-click a MIDI clip
// to edit it below, right-click for the menu. The top ruler shows bars + the loop
// brace + playhead; click/drag seeks, drag brace grips/body to edit the loop,
// Shift-drag paints a new brace. Double-click ruler → zoom to selection (Ableton).
//
// Wheel (Ableton Arrangement): plain = vertical track scroll · Shift = horizontal
// time scroll · ⌘/Ctrl = zoom around cursor. Trackpad deltaX always pans time.
// ⌘⌥-drag (Ctrl+Alt) pans both axes (hand tool).

import { useCallback, useEffect, useRef } from "react";
import type { MutableRefObject, PointerEvent as ReactPointerEvent } from "react";
import { engine, type EngineEvent } from "../../engine";
import { useRafLoop } from "../../hooks/useRafLoop";
import { openContextMenu } from "../context-menu-bus";
import { clipBeats } from "../../data/clips";
import { DRUM_BASE } from "../../data/drum-midi";
import { type ArrClip, type ArrTrack, slippedLocals } from "../../data/arrangement";
import {
  clearLibraryDrag,
  dragHasAudioIntake,
  dragHasOsFiles,
  libraryBufIdsFromDrag,
  peekLibraryDragIds,
} from "../../library-drag";
import {
  filesFromDataTransfer,
  peekOsAudioDragNames,
} from "../../file-source";

const HEAD_H = 38; // ruler height (must match ArrangementPage) — tall enough for brace grips
const ROW_H = 80; // track lane height (must match ArrangementPage ROW_H)
const IDLE_MS = 500; // idle safety redraw (nothing live, no poke)
const KEY_W = 0; // no gutter (headers are a separate column)
const MIN_PPB = 4;
const MAX_PPB = 64;
/** Hit radius (px) for loop-brace start/end grips — generous so they aren't finicky. */
const BRACE_GRIP = 13;

const accent = () => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#54adbd";
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const cmd = (e: { metaKey: boolean; ctrlKey: boolean }) => e.metaKey || e.ctrlKey;
const CLIP_COLOR: Record<string, string> = { midi: "#4a7fd4", drum: "#5aa0b8", audio: "#7a9a4a" };

type Drag =
  // `multi` (set when the grabbed clip is part of a multi-selection) carries every
  // selected clip's gesture-start position → the whole selection drags as one unit
  | { mode: "move"; trackId: string; clipId: string; grabBeat: number; base: number; moved: boolean; dup: boolean; multi?: { trackId: string; clipId: string; base: number }[] }
  | { mode: "resize"; trackId: string; clipId: string; moved?: boolean }
  // Shift+⌥ drag: slip content under fixed clip bounds (does NOT move startBeat)
  | { mode: "slip"; trackId: string; clipId: string; grabBeat: number; baseSlip: number; moved: boolean }
  | { mode: "seek"; last: number }
  /** Draw a new brace from anchor→pointer (Shift/⌘ on empty ruler). */
  | { mode: "brace-draw"; anchor: number }
  /** Resize existing brace start / end grip. */
  | { mode: "brace-edge"; which: "start" | "end" }
  /** Slide the whole brace; `grab` is pointer beat at drag start. */
  | { mode: "brace-move"; grab: number; baseStart: number; baseEnd: number; moved: boolean }
  // ⌘⌥ / middle-button pan (Ableton hand tool)
  | { mode: "pan"; startX: number; startY: number; baseX: number; baseY: number }
  // drag over empty lane space: paint a time selection + marquee-select intersecting clips
  | { mode: "marquee"; x0: number; y0: number; anchorBeat: number; anchorTrack: number; moved: boolean }
  | null;

type DropGhost = {
  beat: number;
  clips: {
    trackIndex: number;
    lengthBeats: number;
    name: string;
    bufId?: string;
  }[];
};

export function Timeline({
  height,
  onEditClip,
  zoomApiRef,
  onScrollY,
}: {
  /** Fixed px height; omit to fill the parent (`h-full`). */
  height?: number;
  onEditClip: (trackId: string, clipId: string) => void;
  // filled by Timeline for the page's keyboard authority (+/− zoom lives up there)
  zoomApiRef?: MutableRefObject<{
    zoom: (factor: number) => void;
    scrollByY: (dy: number) => void;
    revealBeat: (beat: number, trackIndex: number) => void;
  } | null>;
  /** Fires when vertical track-scroll changes so the header column can stay locked. */
  onScrollY?: (scrollY: number) => void;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const drag = useRef<Drag>(null);
  const dropGhost = useRef<DropGhost | null>(null);
  const view = useRef({ scrollX: 0, scrollY: 0, ppb: 24 });
  const onScrollYRef = useRef(onScrollY);
  useEffect(() => {
    onScrollYRef.current = onScrollY;
  }, [onScrollY]);

  const tracks = () => engine.arrangement.tracks;
  const contentH = () => HEAD_H + tracks().length * ROW_H;
  const maxScrollY = (h: number) => Math.max(0, contentH() - h);
  const setScrollY = (y: number, h: number) => {
    const next = clamp(y, 0, maxScrollY(h));
    if (Math.abs(next - view.current.scrollY) < 0.5) return;
    view.current.scrollY = next;
    onScrollYRef.current?.(next);
  };
  const beatToX = (b: number) => KEY_W + b * view.current.ppb - view.current.scrollX;
  const xToBeat = (x: number) => (x - KEY_W + view.current.scrollX) / view.current.ppb;
  const trackYOf = (i: number) => HEAD_H + i * ROW_H - view.current.scrollY;
  const yToTrackIndex = (y: number) =>
    Math.floor((y - HEAD_H + view.current.scrollY) / ROW_H);
  // snap grid from the playback pane (engine.snapBeats; 0 or ⌘ = free)
  const snapBeat = (b: number, free: boolean) => {
    const g = engine.snapBeats;
    return free || g <= 0 ? b : Math.round(b / g) * g;
  };
  // scrub quantum: the snap grid, falling back to whole beats when snap is off —
  // ruler scrubbing always lands on a gridline
  const scrubQuantize = (b: number) => {
    const q = engine.snapBeats || 1;
    return Math.round(b / q) * q;
  };

  // hit-test a clip at (x,y): returns {track, clip, edge} or null
  const hitClip = (x: number, y: number): { t: ArrTrack; c: ArrClip; edge: boolean } | null => {
    const ti = yToTrackIndex(y);
    const t = tracks()[ti];
    if (!t) return null;
    const beat = xToBeat(x);
    for (let i = t.clips.length - 1; i >= 0; i--) {
      const c = t.clips[i];
      if (beat >= c.startBeat && beat <= c.startBeat + c.lengthBeats) {
        const edge = x >= beatToX(c.startBeat + c.lengthBeats) - 7;
        return { t, c, edge };
      }
    }
    return null;
  };

  const localXY = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const r = ref.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  // hit-test the loop brace in the ruler: start grip · end grip · body (move)
  const hitBrace = (
    x: number,
  ): "start" | "end" | "body" | null => {
    const loop = engine.arrangement.loop;
    if (!loop?.on) return null;
    const lx = beatToX(loop.start);
    const rx = beatToX(loop.end);
    if (Math.abs(x - lx) <= BRACE_GRIP) return "start";
    if (Math.abs(x - rx) <= BRACE_GRIP) return "end";
    if (x > lx + BRACE_GRIP && x < rx - BRACE_GRIP) return "body";
    return null;
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const cv = ref.current!;
    cv.setPointerCapture(e.pointerId);
    const { x, y } = localXY(e);

    // Ableton hand tool: ⌘⌥-drag (Ctrl+Alt) or middle mouse pans the view
    if (e.button === 1 || (e.button === 0 && cmd(e) && e.altKey)) {
      drag.current = {
        mode: "pan",
        startX: e.clientX,
        startY: e.clientY,
        baseX: view.current.scrollX,
        baseY: view.current.scrollY,
      };
      return;
    }

    // ruler: brace grips first (no modifier), then Shift-drag draws a new brace,
    // bare click/drag seeks. Scrubbing QUANTIZES to the grid (⌘ = free).
    if (y < HEAD_H) {
      const raw = Math.max(0, xToBeat(x));
      const beat = Math.max(0, cmd(e) ? raw : scrubQuantize(raw));
      const grip = hitBrace(x);
      if (grip === "start" || grip === "end") {
        engine.focusLoopBrace(true);
        drag.current = { mode: "brace-edge", which: grip };
        return;
      }
      if (grip === "body" && !e.shiftKey && !cmd(e)) {
        const loop = engine.arrangement.loop!;
        engine.focusLoopBrace(true);
        drag.current = {
          mode: "brace-move",
          grab: beat,
          baseStart: loop.start,
          baseEnd: loop.end,
          moved: false,
        };
        return;
      }
      if (e.shiftKey) {
        // Shift-drag paints a fresh brace
        drag.current = { mode: "brace-draw", anchor: beat };
        return;
      }
      engine.focusLoopBrace(false);
      engine.seekArrangement(beat);
      drag.current = { mode: "seek", last: beat };
      return;
    }

    if (e.button === 2) return; // right-click handled by onContextMenu

    const hit = hitClip(x, y);
    if (hit) {
      // Shift+⌥ on the clip body = SLIP (content slides; bounds stay). Must beat
      // shift-toggle and ⌥-dup so the modifiers compose into one dedicated gesture.
      if (e.shiftKey && e.altKey && !hit.edge) {
        if (!engine.isClipSelected(hit.c.id)) engine.selectClip(hit.c.id);
        drag.current = {
          mode: "slip",
          trackId: hit.t.id,
          clipId: hit.c.id,
          grabBeat: xToBeat(x),
          baseSlip: hit.c.slip ?? 0,
          moved: false,
        };
        return;
      }
      // shift+click toggles in the multi-selection; a bare click selects just this clip
      if (e.shiftKey) engine.toggleClipInSel(hit.c.id);
      else if (!engine.isClipSelected(hit.c.id)) engine.selectClip(hit.c.id);
      if (hit.edge) {
        drag.current = { mode: "resize", trackId: hit.t.id, clipId: hit.c.id };
      } else {
        // grabbed a clip inside a multi-selection → snapshot every selected clip's
        // position so the move handler drags them as one unit
        const multi =
          engine.isClipSelected(hit.c.id) && engine.selClips.size > 1
            ? tracks().flatMap((t) => t.clips.filter((c) => engine.isClipSelected(c.id)).map((c) => ({ trackId: t.id, clipId: c.id, base: c.startBeat })))
            : undefined;
        drag.current = { mode: "move", trackId: hit.t.id, clipId: hit.c.id, grabBeat: xToBeat(x), base: hit.c.startBeat, moved: false, dup: e.altKey, multi };
      }
      return;
    }

    // empty lane: start a marquee (drag → paint a time selection + select intersecting
    // clips). A bare click that doesn't move ends up placing the insert marker (in up).
    if (e.button === 0) {
      drag.current = { mode: "marquee", x0: x, y0: y, anchorBeat: xToBeat(x), anchorTrack: yToTrackIndex(y), moved: false };
    }
  };
  // create an (empty) clip on a track at a beat — the double-click gesture
  const createClipAt = (t: ArrTrack, beat: number) => {
    engine.pushUndo();
    const bpb = engine.arrangement.beatsPerBar;
    const created = engine.addClip(t.id, {
      startBeat: Math.max(0, beat),
      lengthBeats: bpb,
      loop: false,
      content: t.kind === "midi" ? { kind: "midi", clip: { bars: 1, beatsPerBar: bpb, notes: [] } } : t.kind === "drum" ? { kind: "drum", pattern: emptyDrumPattern(bpb) } : { kind: "audio", loopId: "" },
    });
    if (created) engine.selectClip(created.id);
  };

  // ── cursor feedback: the pointer always shows the gesture it would perform ──
  const setCursor = (c: string) => {
    const cv = ref.current;
    if (cv && cv.style.cursor !== c) cv.style.cursor = c;
  };
  const hoverCursor = (x: number, y: number, mods?: { meta?: boolean; ctrl?: boolean; alt?: boolean }): string => {
    if ((mods?.meta || mods?.ctrl) && mods?.alt) return "grab"; // hand tool cue
    if (y < HEAD_H) {
      const grip = hitBrace(x);
      if (grip === "start" || grip === "end") return "ew-resize";
      if (grip === "body") return "grab";
      return "pointer";
    }
    const hit = hitClip(x, y);
    if (hit) return hit.edge ? "ew-resize" : "grab";
    return yToTrackIndex(y) < tracks().length ? "crosshair" : "default"; // lane: marquee/insert
  };
  const DRAG_CURSOR: Record<string, string> = {
    move: "grabbing",
    resize: "ew-resize",
    slip: "ew-resize",
    marquee: "crosshair",
    seek: "pointer",
    pan: "grabbing",
    "brace-draw": "col-resize",
    "brace-edge": "ew-resize",
    "brace-move": "grabbing",
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    if (!d) {
      const p = localXY(e);
      setCursor(hoverCursor(p.x, p.y, { meta: e.metaKey, ctrl: e.ctrlKey, alt: e.altKey }));
      return;
    }
    setCursor(DRAG_CURSOR[d.mode] || "default");
    const { x } = localXY(e);
    const beat = Math.max(0, snapBeat(xToBeat(x), cmd(e)));
    if (d.mode === "pan") {
      const cv = ref.current!;
      view.current.scrollX = Math.max(0, d.baseX - (e.clientX - d.startX));
      setScrollY(d.baseY - (e.clientY - d.startY), cv.clientHeight);
      return;
    }
    if (d.mode === "seek") {
      const target = Math.max(0, cmd(e) ? xToBeat(x) : scrubQuantize(xToBeat(x)));
      if (Math.abs(target - d.last) > 1e-9) {
        engine.seekArrangement(target);
        d.last = target;
      }
    } else if (d.mode === "brace-draw") {
      const s = Math.min(d.anchor, beat);
      const en = Math.max(d.anchor, beat);
      if (en > s) {
        engine.setArrangementLoop(s, en, true);
        engine.focusLoopBrace(true);
      }
    } else if (d.mode === "brace-edge") {
      const loop = engine.arrangement.loop;
      if (!loop) return;
      if (d.which === "start") {
        const next = Math.min(beat, loop.end - 0.25);
        engine.setArrangementLoop(Math.max(0, next), loop.end, true);
      } else {
        const next = Math.max(beat, loop.start + 0.25);
        engine.setArrangementLoop(loop.start, next, true);
      }
    } else if (d.mode === "brace-move") {
      const len = d.baseEnd - d.baseStart;
      let start = d.baseStart + (beat - d.grab);
      if (start < 0) start = 0;
      // ignore sub-grid jitter so a click (Select Loop) isn't promoted to a drag
      if (Math.abs(start - d.baseStart) > 1e-3) d.moved = true;
      if (d.moved) engine.setArrangementLoop(start, start + len, true);
    } else if (d.mode === "move") {
      if (!d.moved) engine.pushUndo(); // snapshot ONCE at the start of the drag
      if (!d.moved && d.dup) {
        // ⌥-drag: duplicate first, then drag the copy (single-clip — a dup breaks multi)
        const copy = engine.duplicateClip(d.trackId, d.clipId);
        if (copy) {
          d.clipId = copy.id;
          d.base = copy.startBeat;
          d.multi = undefined;
        }
        d.dup = false;
      }
      d.moved = true;
      const dBeat = beat - snapBeat(d.grabBeat, cmd(e));
      if (d.multi) {
        // multi-selection: drag every selected clip by the same delta (beat-move only;
        // uniform delta keeps the selection's layout → no mutual trimming)
        engine.dragSelectionTo(d.multi, dBeat);
      } else {
        const ti = yToTrackIndex(localXY(e).y);
        const toTrack = tracks()[ti];
        engine.moveClip(d.trackId, d.clipId, d.base + dBeat, toTrack?.id);
        if (toTrack && toTrack.id !== d.trackId && toTrack.kind === tracks().find((t) => t.id === d.trackId)?.kind) d.trackId = toTrack.id;
      }
    } else if (d.mode === "slip") {
      d.moved = true;
      // drag right → content slides right under the window → deeper into the sample/phrase
      // (setClipSlip coalesces the whole gesture into one undo step)
      const dBeat = (cmd(e) ? xToBeat(x) : snapBeat(xToBeat(x), false)) - (cmd(e) ? d.grabBeat : snapBeat(d.grabBeat, false));
      engine.setClipSlip(d.trackId, d.clipId, d.baseSlip + dBeat);
    } else if (d.mode === "resize") {
      if (!d.moved) { engine.pushUndo(); d.moved = true; } // snapshot once
      const c = tracks().find((t) => t.id === d.trackId)?.clips.find((x) => x.id === d.clipId);
      if (c) {
        let len = Math.max(0.25, beat - c.startBeat);
        // ⌥+edge-drag = STRETCH the content to the new length (all clip kinds):
        // MIDI/drum notes scale; audio gets a stretch factor (pitch-preserved when
        // warped beats/complex, tape-style otherwise). No content-end magnet — the
        // content end IS the thing being moved.
        if (e.altKey) {
          engine.stretchClipTo(d.trackId, d.clipId, len);
          return;
        }
        // magnetic CONTENT END for audio: when the (snapped) edge lands near where the
        // sample actually ends, snap exactly there — "reveal through to the end" never
        // overshoots into a loop sliver / silence by one grid line.
        if (c.content.kind === "audio") {
          const wv = engine.audioClipWave(c);
          if (wv) {
            const endB = (wv.endSec - wv.startSec) / wv.rate / wv.secPerBeat;
            const tol = Math.max((engine.snapBeats || 0.25) / 2, 6 / view.current.ppb);
            if (Math.abs(len - endB) < tol) len = endB;
          }
        }
        engine.resizeClip(d.trackId, d.clipId, len);
      }
    } else if (d.mode === "marquee") {
      const { y } = localXY(e);
      if (!d.moved && Math.abs(x - d.x0) < 3 && Math.abs(y - d.y0) < 3) return; // slop
      d.moved = true;
      // time range (snapped) + track span from the drag box
      const b0 = snapBeat(d.anchorBeat, cmd(e));
      const b1 = snapBeat(xToBeat(x), cmd(e));
      const t0 = Math.min(d.anchorTrack, yToTrackIndex(y));
      const t1 = Math.max(d.anchorTrack, yToTrackIndex(y));
      const spanTracks = tracks().slice(Math.max(0, t0), t1 + 1);
      engine.setTimeSel(Math.min(b0, b1), Math.max(b0, b1), spanTracks.map((t) => t.id));
      // select every clip intersecting the box
      const lo = Math.min(b0, b1), hi = Math.max(b0, b1);
      const ids: string[] = [];
      for (const t of spanTracks) for (const c of t.clips) {
        if (c.startBeat < hi && c.startBeat + c.lengthBeats > lo) ids.push(c.id);
      }
      engine.setSelectedClips(ids);
    }
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    // a marquee that never moved = a bare click → insert marker + clear selection
    if (d?.mode === "marquee" && !d.moved) {
      const { x } = localXY(e);
      engine.setInsertBeat(Math.max(0, snapBeat(xToBeat(x), cmd(e))));
      engine.clearSelection();
    }
    // Ableton: clicking the brace body (no drag) = Select Loop
    if (d?.mode === "brace-move" && !d.moved) {
      engine.selectLoopContents();
    }
    drag.current = null;
    const p = localXY(e);
    setCursor(hoverCursor(p.x, p.y, { meta: e.metaKey, ctrl: e.ctrlKey, alt: e.altKey }));
  };

  const zoomToRange = (startBeat: number, endBeat: number) => {
    const cv = ref.current;
    if (!cv || endBeat <= startBeat + 1e-6) return;
    const w = cv.clientWidth;
    const pad = 0.08; // leave a little air on each side
    const span = endBeat - startBeat;
    const usable = Math.max(40, w * (1 - pad * 2));
    view.current.ppb = clamp(usable / span, MIN_PPB, MAX_PPB);
    view.current.scrollX = Math.max(0, startBeat * view.current.ppb - w * pad);
  };

  const onDoubleClick = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const { x, y } = localXY(e);
    if (y < HEAD_H) {
      // Ableton: double-click beat-time ruler → zoom to selection; nothing selected → zoom out
      const ts = engine.timeSel;
      if (ts && ts.end > ts.start + 1e-6) {
        zoomToRange(ts.start, ts.end);
        return;
      }
      if (engine.selClips.size) {
        let lo = Infinity;
        let hi = -Infinity;
        for (const t of tracks())
          for (const c of t.clips) {
            if (!engine.selClips.has(c.id)) continue;
            lo = Math.min(lo, c.startBeat);
            hi = Math.max(hi, c.startBeat + c.lengthBeats);
          }
        if (hi > lo) {
          zoomToRange(lo, hi);
          return;
        }
      }
      // zoom out to show the arrangement
      let end = engine.arrangement.beatsPerBar * 8;
      for (const t of tracks())
        for (const c of t.clips)
          end = Math.max(end, c.startBeat + c.lengthBeats);
      zoomToRange(0, Math.max(end, engine.arrangement.beatsPerBar * 4));
      return;
    }
    const hit = hitClip(x, y);
    if (hit) {
      engine.selectClip(hit.c.id);
      onEditClip(hit.t.id, hit.c.id); // opens the editor below
    } else {
      // double-click empty lane → CREATE a clip here (the create gesture)
      const t = tracks()[yToTrackIndex(y)];
      if (t) createClipAt(t, snapBeat(xToBeat(x), cmd(e)));
    }
  };

  const onContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (e.shiftKey) return;
    e.preventDefault();
    const r = ref.current!.getBoundingClientRect();
    const cx = e.clientX - r.left;
    const cy = e.clientY - r.top;
    const beat = snapBeat(xToBeat(cx), cmd(e));
    engine.setInsertBeat(Math.max(0, beat)); // where "split here" cuts / paste lands

    // ruler / brace context
    if (cy < HEAD_H) {
      const loop = engine.arrangement.loop;
      openContextMenu({
        x: e.clientX,
        y: e.clientY,
        title: "loop brace",
        items: [
          {
            label: loop?.on ? "disable loop" : "enable loop",
            hint: "L",
            onClick: () => {
              if (loop) engine.setArrangementLoop(loop.start, loop.end, !loop.on);
              else engine.setArrangementLoop(0, engine.arrangement.beatsPerBar * 4, true);
            },
          },
          {
            label: "set loop to selection",
            hint: "⌘L",
            disabled: !engine.timeSel && engine.selClips.size === 0,
            onClick: () => engine.loopFromSelection(),
          },
          {
            label: "select loop contents",
            hint: "⌘⇧L",
            disabled: !loop || loop.end <= loop.start,
            onClick: () => engine.selectLoopContents(),
          },
          {
            label: "loop 4 bars from here",
            onClick: () => {
              const bpb = engine.arrangement.beatsPerBar;
              engine.setArrangementLoop(beat, beat + bpb * 4, true);
            },
          },
        ],
      });
      return;
    }

    const hit = hitClip(cx, cy);
    if (!hit) {
      // empty space menu — paste here / select all
      openContextMenu({
        x: e.clientX,
        y: e.clientY,
        title: "arrangement",
        items: [
          { label: "paste here", hint: "⌘V", disabled: !engine.hasClipboard(), onClick: () => engine.pasteClipboard() },
          { label: "insert silence", hint: "⌘I", onClick: () => engine.insertSilence() },
          { separator: true },
          { label: "select all", hint: "⌘A", onClick: () => engine.selectAllClips() },
        ],
      });
      return;
    }
    if (!engine.isClipSelected(hit.c.id)) engine.selectClip(hit.c.id);
    const multi = engine.selClips.size > 1;
    openContextMenu({
      x: e.clientX,
      y: e.clientY,
      title: multi ? engine.selClips.size + " clips" : hit.c.content.kind + " clip",
      items: [
        { label: "split here", hint: "⌘E", onClick: () => engine.splitAtInsert() },
        ...(multi ? [{ label: "consolidate", hint: "⌘J", onClick: () => void engine.consolidateSelection() }] : []),
        { label: "duplicate", hint: "⌘D", onClick: () => (multi ? engine.duplicateSelectedClips() : engine.duplicateClip(hit.t.id, hit.c.id)) },
        { label: hit.c.muted ? "unmute" : "mute", hint: "0", onClick: () => engine.toggleMuteSelection() },
        { separator: true },
        { label: multi ? "delete clips" : "delete clip", danger: true, hint: "⌫", onClick: () => (multi ? engine.deleteSelectedClips() : engine.removeClip(hit.t.id, hit.c.id)) },
      ],
    });
  };

  // drop audio onto a lane. Several files stack down existing audio tracks at
  // the same beat; a single file lands on the drop track. ⌥ bypasses snap.
  // Force dropEffect copy — Mac ⌘-drag otherwise requests "link" and the drop dies.
  const armIntake = (e: React.DragEvent<HTMLCanvasElement>) => {
    if (!dragHasAudioIntake(e.dataTransfer)) return false;
    e.preventDefault();
    try {
      e.dataTransfer.dropEffect = "copy";
    } catch {
      /* some browsers */
    }
    return true;
  };
  const updateDropGhost = (e: React.DragEvent<HTMLCanvasElement>) => {
    const r = ref.current!.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const beat = Math.max(0, snapBeat(xToBeat(x), e.altKey));
    const rowTrack = y >= HEAD_H ? tracks()[yToTrackIndex(y)] : undefined;
    const libIds = peekLibraryDragIds().length
      ? peekLibraryDragIds()
      : libraryBufIdsFromDrag(e.dataTransfer);
    const items: {
      name: string;
      lengthBeats: number;
      bufId?: string;
    }[] = [];
    if (libIds.length) {
      for (const id of libIds) {
        const m = engine.importMeta(id);
        items.push({
          bufId: id,
          name: m?.name ?? id,
          lengthBeats: m
            ? engine.audioLengthBeats(m.seconds)
            : engine.arrangement.beatsPerBar,
        });
      }
    } else if (dragHasOsFiles(e.dataTransfer)) {
      const names = peekOsAudioDragNames(e.dataTransfer);
      const fallback = names.length > 0 ? names : ["audio"];
      const bar = engine.arrangement.beatsPerBar;
      for (const name of fallback)
        items.push({ name, lengthBeats: bar });
    }
    if (!items.length) {
      dropGhost.current = null;
      return;
    }
    const indices = engine.libraryStackTrackIndices(
      items.length,
      rowTrack?.id,
    );
    dropGhost.current = {
      beat,
      clips: items.map((it, i) => ({
        ...it,
        trackIndex: indices[i]!,
      })),
    };
  };
  const onDragOver = (e: React.DragEvent<HTMLCanvasElement>) => {
    if (!armIntake(e)) return;
    updateDropGhost(e);
  };
  const onDragLeave = (e: React.DragEvent<HTMLCanvasElement>) => {
    const next = e.relatedTarget as Node | null;
    if (next && e.currentTarget.contains(next)) return;
    dropGhost.current = null;
  };
  const onDrop = async (e: React.DragEvent<HTMLCanvasElement>) => {
    dropGhost.current = null;
    clearLibraryDrag();
    e.preventDefault();
    try {
      e.dataTransfer.dropEffect = "copy";
    } catch {
      /* some browsers */
    }
    const r = ref.current!.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const beat = Math.max(0, snapBeat(xToBeat(x), e.altKey));
    const rowTrack = y >= HEAD_H ? tracks()[yToTrackIndex(y)] : undefined;

    const libIds = libraryBufIdsFromDrag(e.dataTransfer);
    if (libIds.length) {
      const trackId = rowTrack?.id;
      const placed = engine.placeLibraryClips(libIds, {
        beat,
        trackId,
      });
      const last = placed[placed.length - 1];
      if (last) onEditClip(last.trackId, last.clipId);
      return;
    }

    const fileDrop = await filesFromDataTransfer(e.dataTransfer);
    const first = fileDrop[0];
    if (!first) return;
    const lower = first.file.name.toLowerCase();

    // Standard MIDI File → midi clip (tempo/CC/bend preserved in NoteClip.autos)
    if (lower.endsWith(".mid") || lower.endsWith(".midi")) {
      const prefer =
        rowTrack?.kind === "midi" ? rowTrack.id : undefined;
      const res = await engine.importMidiFile(first.file, beat, prefer);
      if (res) onEditClip(res.trackId, res.clipId);
      return;
    }

    const ids = await engine.importAudioBatch(fileDrop);
    if (!ids.length) return; // undecodable
    const trackId = rowTrack?.id;
    const placed = engine.placeLibraryClips(ids, { beat, trackId });
    const last = placed[placed.length - 1];
    if (last) onEditClip(last.trackId, last.clipId);
  };

  // wheel — Ableton Arrangement mapping (same as the piano roll):
  //   plain      → vertical track scroll
  //   Shift      → horizontal time scroll (mouse must be over the timeline)
  //   ⌘ / Ctrl   → zoom around cursor
  //   trackpad X → horizontal time scroll (no Shift needed)
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const onWheel = (e: WheelEvent) => {
      const v = view.current;
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        const rect = cv.getBoundingClientRect();
        const cx = e.clientX - rect.left;
        const beatAt = xToBeat(cx);
        v.ppb = clamp(v.ppb * (e.deltaY < 0 ? 1.1 : 1 / 1.1), MIN_PPB, MAX_PPB);
        v.scrollX = Math.max(0, beatAt * v.ppb - (cx - KEY_W));
        return;
      }
      if (e.shiftKey) {
        e.preventDefault();
        // Shift converts a vertical wheel into horizontal time scroll
        v.scrollX = Math.max(0, v.scrollX + (e.deltaY || e.deltaX));
        return;
      }
      // native horizontal swipe (trackpad) pans time; vertical scrolls tracks
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault();
        v.scrollX = Math.max(0, v.scrollX + e.deltaX);
        return;
      }
      if (e.deltaY) {
        e.preventDefault();
        setScrollY(v.scrollY + e.deltaY, cv.clientHeight);
      }
    };
    const clearGhost = () => {
      dropGhost.current = null;
    };
    cv.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("dragend", clearGhost);
    return () => {
      cv.removeEventListener("wheel", onWheel);
      window.removeEventListener("dragend", clearGhost);
    };
    // setScrollY closes over stable refs; re-binding every render would thrash listeners
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // keyboard zoom (+/−, routed from the page's key handler): same math as ⌘+wheel,
  // anchored at the viewport center so the view zooms in place
  useEffect(() => {
    if (!zoomApiRef) return;
    zoomApiRef.current = {
      zoom: (factor: number) => {
        const cv = ref.current;
        if (!cv) return;
        const v = view.current;
        const cx = cv.getBoundingClientRect().width / 2;
        const beatAt = xToBeat(cx);
        v.ppb = clamp(v.ppb * factor, MIN_PPB, MAX_PPB);
        v.scrollX = Math.max(0, beatAt * v.ppb - (cx - KEY_W));
      },
      scrollByY: (dy: number) => {
        const cv = ref.current;
        if (!cv) return;
        setScrollY(view.current.scrollY + dy, cv.clientHeight);
      },
      revealBeat: (beat: number, trackIndex: number) => {
        const cv = ref.current;
        if (!cv) return;
        const v = view.current;
        const w = cv.clientWidth;
        const h = cv.clientHeight;
        v.scrollX = Math.max(0, beat * v.ppb - w * 0.28);
        setScrollY(trackIndex * ROW_H - Math.max(0, (h - HEAD_H) * 0.25), h);
      },
    };
    return () => {
      zoomApiRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoomApiRef]);

  // ── redraw gating (01-AUDIT P6) ──
  // The canvas used to repaint every frame, stopped or not. Now it repaints every frame
  // only while something moves on its own (playing, recording / arming, a drag, a queued
  // launch), and otherwise when poked: any engine event, input on the canvas, a key, a
  // resize, or a React re-render of this component (useRafLoop's `rendered`). An idle redraw
  // every IDLE_MS catches anything that changes without an event (a waveform decoding, an
  // accent change).
  const dirty = useRef(true);
  const lastDraw = useRef(0);
  // The pokes live as long as the canvas does: a React 19 ref callback with cleanup, not an
  // effect. Stable identity (useCallback, no deps) so React attaches it once per canvas.
  const canvasRef = useCallback((cv: HTMLCanvasElement | null) => {
    ref.current = cv;
    if (!cv) return;
    const poke = () => {
      dirty.current = true;
    };
    const events: EngineEvent[] = ["state", "wet", "fx", "track", "ready", "synth", "preset", "transport", "clip", "midi", "patch", "arrange", "select", "save"];
    const input = ["pointermove", "pointerdown", "pointerup", "pointerleave", "wheel", "dragover", "dragleave", "drop", "dblclick"] as const;
    events.forEach((e) => engine.on(e, poke));
    input.forEach((e) => cv.addEventListener(e, poke, { passive: true }));
    window.addEventListener("keydown", poke);
    window.addEventListener("keyup", poke);
    window.addEventListener("resize", poke);
    return () => {
      ref.current = null;
      events.forEach((e) => engine.off(e, poke));
      input.forEach((e) => cv.removeEventListener(e, poke));
      window.removeEventListener("keydown", poke);
      window.removeEventListener("keyup", poke);
      window.removeEventListener("resize", poke);
    };
  }, []);

  // ── render ──
  useRafLoop((rendered) => {
    const cv = ref.current;
    if (!cv) return;
    if (rendered) dirty.current = true; // new props / state → one redraw
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = cv.clientWidth;
    const h = cv.clientHeight;
    const resized = cv.width !== Math.floor(w * dpr) || cv.height !== Math.floor(h * dpr);
    const moving =
      engine.sequencePlaying || engine.recording || engine.recordArming || !!drag.current || !!engine.pendingLaunch();
    const now = performance.now();
    if (!moving && !resized && !dirty.current && now - lastDraw.current < IDLE_MS) return;
    dirty.current = false;
    lastDraw.current = now;
    if (resized) {
      cv.width = Math.floor(w * dpr);
      cv.height = Math.floor(h * dpr);
    }
    const g = cv.getContext("2d");
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    // keep vertical scroll in range if tracks were added/removed
    if (view.current.scrollY > maxScrollY(h)) setScrollY(view.current.scrollY, h);
    // follow-playhead: keep the playhead within a comfortable band by scrolling the view
    // (only while playing, following, and not mid-drag so it never fights a user scroll).
    if (engine.followPlayhead && engine.sequencePlaying && engine.arrangeMode && !drag.current) {
      const v = view.current;
      const px = KEY_W + engine.arrangementPosition() * v.ppb - v.scrollX;
      const lead = w * 0.15; // keep ~15% margin on the trailing edge
      if (px > w - lead || px < KEY_W) {
        // recenter so the playhead sits at the left-lead position
        v.scrollX = Math.max(0, engine.arrangementPosition() * v.ppb - lead);
      }
    }
    g.clearRect(0, 0, w, h);
    g.fillStyle = "#0c0c10";
    g.fillRect(0, 0, w, h);
    const ac = accent();
    const bpb = engine.arrangement.beatsPerBar;
    // Draw the grid across the VISIBLE viewport, not a fixed content length — the
    // timeline extends indefinitely. Only on-screen beats are iterated, so it's free.
    const firstBeat = Math.max(0, Math.floor(xToBeat(KEY_W)));
    const lastBeat = Math.ceil(xToBeat(w)) + 1;
    // label every beat only if there's room (~24px), else only bar downbeats
    const beatPx = view.current.ppb;
    const labelEveryBeat = beatPx >= 22;
    const showBeatLines = beatPx >= 12;

    // lanes + clips live under the sticky ruler — clip so scrollY never paints over it
    g.save();
    g.beginPath();
    g.rect(0, HEAD_H, w, Math.max(0, h - HEAD_H));
    g.clip();

    // track lane backgrounds + separators (skip fully off-screen rows)
    const ghost = dropGhost.current;
    const laneCount = Math.max(
      tracks().length,
      ghost ? Math.max(0, ...ghost.clips.map((c) => c.trackIndex)) + 1 : 0,
    );
    for (let i = 0; i < laneCount; i++) {
      const y = trackYOf(i);
      if (y + ROW_H < HEAD_H || y > h) continue;
      g.fillStyle = i % 2 === 0 ? "#101014" : "#0e0e12";
      g.fillRect(0, y, w, ROW_H);
      g.fillStyle = "rgba(255,255,255,0.05)";
      g.fillRect(0, y + ROW_H - 1, w, 1);
    }

    // gridlines across the visible range (labels drawn later, over the ruler bg).
    // Hierarchy: bars (strong) → beats (medium) → SNAP subdivisions (faint) — the
    // sub-beat lines appear/disappear with the snap setting (⌘1/⌘2), like Ableton's
    // grid, and only when they have ≥6px of room.
    const snap = engine.snapBeats;
    for (let b = firstBeat; b <= lastBeat; b++) {
      const x = beatToX(b);
      if (x < KEY_W - 1 || x > w) continue;
      const isBar = b % bpb === 0;
      if (!isBar && !showBeatLines) continue; // too zoomed out to show beat lines
      if (!isBar && snap >= bpb) continue; // bar-snap: no beat lines between bars
      g.fillStyle = isBar ? "rgba(255,255,255,0.13)" : "rgba(255,255,255,0.045)";
      g.fillRect(x, HEAD_H, 1, h - HEAD_H);
    }
    if (snap > 0 && snap < 1 && snap * beatPx >= 6) {
      g.fillStyle = "rgba(255,255,255,0.022)";
      for (let b = firstBeat; b < lastBeat; b += snap) {
        if (Math.abs(b - Math.round(b)) < 1e-6) continue; // integer beats already drawn
        const x = beatToX(b);
        if (x < KEY_W - 1 || x > w) continue;
        g.fillRect(x, HEAD_H, 1, h - HEAD_H);
      }
    }

    // loop region shade through the lanes (ruler brace drawn later, sticky)
    const loop = engine.arrangement.loop;
    if (loop?.on) {
      const lx = beatToX(loop.start);
      const lw = Math.max(2, (loop.end - loop.start) * view.current.ppb);
      g.fillStyle = "color-mix(in srgb, " + ac + " 7%, transparent)";
      g.fillRect(lx, HEAD_H, lw, h - HEAD_H);
    }

    // time selection band (the marquee / drag-select highlight over its track span)
    const ts = engine.timeSel;
    if (ts) {
      const tx = beatToX(ts.start);
      const tw = (ts.end - ts.start) * view.current.ppb;
      g.fillStyle = "color-mix(in srgb, " + ac + " 12%, transparent)";
      for (let i = 0; i < tracks().length; i++) {
        if (!ts.trackIds.includes(tracks()[i].id)) continue;
        g.fillRect(tx, trackYOf(i), tw, ROW_H);
      }
      // range edges through the lanes
      g.strokeStyle = "color-mix(in srgb, " + ac + " 60%, transparent)";
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(tx + 0.5, HEAD_H); g.lineTo(tx + 0.5, h);
      g.moveTo(tx + tw + 0.5, HEAD_H); g.lineTo(tx + tw + 0.5, h);
      g.stroke();
    }

    // clips
    tracks().forEach((t, i) => {
      const y = trackYOf(i);
      if (y + ROW_H < HEAD_H || y > h) return;
      const base = CLIP_COLOR[t.kind] || "#4a7fd4";
      t.clips.forEach((c) => {
        const x = beatToX(c.startBeat);
        const cw = Math.max(4, c.lengthBeats * view.current.ppb);
        if (x + cw < 0 || x > w) return;
        const selected = engine.isClipSelected(c.id);
        const dim = t.mute || !!c.muted; // muted clip = deactivated (drawn dim, silent)
        g.fillStyle = c.color || base;
        g.globalAlpha = dim ? 0.35 : 0.9;
        g.beginPath();
        g.roundRect(x, y + 3, cw, ROW_H - 8, 3);
        g.fill();
        g.globalAlpha = dim ? 0.45 : 1;
        // audio waveform, drawn in PLAYBACK TRUTH: each pixel maps its timeline beat →
        // buffer seconds through the same geometry the scheduler uses (rate, trim,
        // auto-loop wrap, cut at content end). Unsynced clips stretch/squeeze across
        // beats as the tempo changes — the picture is always what plays there.
        // does the content LOOP/TILE to fill the clip? (drives the end-corner marker)
        let tiles = false;
        if (c.content.kind === "midi") tiles = c.content.clip.notes.length > 0 && c.lengthBeats > clipBeats(c.content.clip) + 1e-6;
        else if (c.content.kind === "drum") tiles = c.lengthBeats > c.content.pattern.steps * 0.25 + 1e-6; // step = 1/16
        if (c.content.kind === "audio") {
          const wv = engine.audioClipWave(c);
          if (wv) {
            tiles = wv.looping;
            const gain = Math.min(1.5, wv.gain); // effective gain (incl. auto-normalize)
            const midY = y + 3 + (ROW_H - 8) / 2;
            const half = (ROW_H - 8) / 2 - 4;
            const n = wv.peaks.length;
            const loopLen = wv.loopEndSec - wv.loopStartSec;
            // ── content boundaries (clip-beats): every loop-wrap seam, or the one-shot
            // content end. The wave TAPERS into each one so a repeat reads before the
            // seam line does. linear beats of a buffer position = (sec−start)/rate/spb.
            const contentBeat = (sec: number) => (sec - wv.startSec) / wv.rate / wv.secPerBeat;
            const slip = c.slip ?? 0;
            const boundaries: number[] = [];
            let oneShotEnd: number | null = null;
            if (wv.looping) {
              const period = loopLen / wv.rate / wv.secPerBeat;
              if (period > 0.05) for (let b = contentBeat(wv.loopEndSec) - slip; b < c.lengthBeats - 1e-6; b += period) {
                if (b > 1e-6) boundaries.push(b);
              }
            } else {
              const e = contentBeat(wv.endSec) - slip;
              if (e < c.lengthBeats - 1e-6) { oneShotEnd = e; if (e > 1e-6) boundaries.push(e); }
            }
            const bpx = boundaries.map((b) => beatToX(c.startBeat + b));
            const TAPER_PX = 12;
            let bi = 0;
            g.globalAlpha = dim ? 0.35 : 1;
            g.fillStyle = "rgba(255,255,255,0.5)";
            const px0 = Math.max(Math.ceil(x), KEY_W);
            const px1 = Math.min(x + cw, w);
            for (let px = px0; px < px1; px++) {
              const clipBeat = xToBeat(px) - c.startBeat;
              if (clipBeat < 0) continue;
              // slip: play deeper into the buffer at the left edge (matches scheduleAudioClip)
              let pos = wv.startSec + (clipBeat + slip) * wv.secPerBeat * wv.rate;
              if (wv.looping) {
                if (pos > wv.loopEndSec && loopLen > 0) pos = wv.loopStartSec + ((pos - wv.loopStartSec) % loopLen);
              } else if (pos >= wv.endSec) {
                continue; // content over — silence to the clip's end
              }
              while (bi < bpx.length && bpx[bi] < px) bi++;
              const taper = bi < bpx.length && bpx[bi] - px < TAPER_PX ? (bpx[bi] - px) / TAPER_PX : 1;
              const pk = (wv.peaks[Math.min(n - 1, Math.floor((pos / wv.durSec) * n))] || 0) * gain;
              const hh = Math.max(0.5, Math.min(1, pk) * half * taper);
              g.fillRect(px, midY - hh, 1, hh * 2);
            }
            // seam lines: dark separator at each loop wrap; bright caps at content start
            // + the true sample end (one-shot) — "the sample lives between the caps"
            g.fillStyle = "rgba(0,0,0,0.45)";
            for (const sx of bpx) {
              if (sx > x + 1 && sx < x + cw - 1) g.fillRect(sx, y + 3, 1, ROW_H - 8);
            }
            g.fillStyle = "rgba(255,255,255,0.65)";
            if (x >= KEY_W) g.fillRect(x + 1, y + 4, 1.5, ROW_H - 10);
            if (oneShotEnd != null) {
              const ex = beatToX(c.startBeat + oneShotEnd);
              if (ex > x + 2 && ex < x + cw - 1) g.fillRect(ex - 0.5, y + 4, 1.5, ROW_H - 10);
            }
            g.globalAlpha = dim ? 0.45 : 1; // back to the clip's preview alpha
          }
        }
        // mini content preview (MIDI notes) — drawn at TRUE beat scale and TILED like
        // playback (content repeats at its own length); never stretched to the block
        if (c.content.kind === "midi" && c.content.clip.notes.length) {
          const notes = c.content.clip.notes;
          let lo = 127, hi = 0;
          notes.forEach((n) => {
            lo = Math.min(lo, n.pitch);
            hi = Math.max(hi, n.pitch);
          });
          const span = Math.max(1, hi - lo);
          const clen = Math.max(0.25, clipBeats(c.content.clip));
          g.fillStyle = "rgba(255,255,255,0.55)";
          notes.forEach((n) => {
            for (const sb2 of slippedLocals(n.start, c.slip, clen, c.lengthBeats)) {
              const nx = x + (sb2 / c.lengthBeats) * cw;
              const nw = Math.max(1, (n.length / c.lengthBeats) * cw);
              const ny = y + 6 + (1 - (n.pitch - lo) / span) * (ROW_H - 16);
              if (nx > x + cw) continue;
              g.fillRect(nx, ny, Math.min(nw, x + cw - nx), 2);
            }
          });
        }
        // end-corner marker (Ableton-style): ◥ = the clip simply ends here;
        // ◥◥ doubled = the content loops/tiles to fill the clip
        if (cw > 18) {
          const tri = (tx: number) => {
            g.beginPath();
            g.moveTo(tx, y + 4);
            g.lineTo(tx - 6, y + 4);
            g.lineTo(tx, y + 10);
            g.closePath();
            g.fill();
          };
          g.fillStyle = "rgba(255,255,255,0.8)";
          tri(x + cw - 2);
          if (tiles) tri(x + cw - 9);
        }
        // mini content preview (DRUM hits) — the piano-roll notes are the lossless
        // truth (lane = pitch − DRUM_BASE); a notes-less clip falls back to the grid
        if (c.content.kind === "drum") {
          const pat = c.content.pattern;
          const clen = Math.max(0.25, pat.steps * 0.25); // step = 1/16
          const dots: { beat: number; lane: number }[] = [];
          if (c.content.notes?.notes.length) {
            for (const n of c.content.notes.notes) dots.push({ beat: n.start, lane: n.pitch - DRUM_BASE });
          } else {
            Object.keys(pat.on).forEach((laneId, li) => (pat.on[laneId] || []).forEach((on, s) => { if (on) dots.push({ beat: s * 0.25, lane: li }); }));
          }
          if (dots.length) {
            let lo = Infinity, hi = -Infinity;
            dots.forEach((d) => { lo = Math.min(lo, d.lane); hi = Math.max(hi, d.lane); });
            const span = Math.max(1, hi - lo);
            g.fillStyle = "rgba(255,255,255,0.55)";
            dots.forEach((d) => {
              for (const sb2 of slippedLocals(d.beat, c.slip, clen, c.lengthBeats)) {
                const dx = x + (sb2 / c.lengthBeats) * cw;
                const dy = y + 6 + (1 - (d.lane - lo) / span) * (ROW_H - 16);
                if (dx > x + cw - 2) continue;
                g.fillRect(dx, dy, 2, 2);
              }
            });
          }
        }
        // name + selection outline (always full alpha)
        g.globalAlpha = 1;
        g.fillStyle = "rgba(0,0,0,0.6)";
        g.font = "8px ui-monospace, monospace";
        g.fillText(c.name || t.name, x + 4, y + 13);
        if (selected) {
          g.strokeStyle = "#ffffff";
          g.lineWidth = 1.5;
          g.beginPath();
          g.roundRect(x + 0.75, y + 3.75, cw - 1.5, ROW_H - 9.5, 3);
          g.stroke();
        }
      });
    });

    // live audio take — grows with the playhead; peaks from capture chunks (no clip yet)
    const live = engine.audioRecordPreview();
    if (live) {
      const ti = tracks().findIndex((t) => t.id === live.trackId);
      if (ti >= 0) {
        const y = trackYOf(ti);
        const x = beatToX(live.startBeat);
        const cw = Math.max(
          4,
          (live.endBeat - live.startBeat) * view.current.ppb,
        );
        if (x + cw >= 0 && x <= w) {
          g.fillStyle = live.waiting
            ? "color-mix(in srgb, #ef4444 35%, #7a9a4a)"
            : "#6a8a3a";
          g.globalAlpha = live.waiting ? 0.45 : 0.85;
          g.beginPath();
          g.roundRect(x, y + 3, cw, ROW_H - 8, 3);
          g.fill();
          g.globalAlpha = 1;
          // pulsing left edge while armed/waiting
          g.fillStyle = "rgba(239,68,68," + (live.waiting ? "0.7" : "0.55") + ")";
          g.fillRect(x, y + 3, 2, ROW_H - 8);
          if (!live.waiting && live.peaks.length) {
            const midY = y + 3 + (ROW_H - 8) / 2;
            const half = (ROW_H - 8) / 2 - 4;
            const n = live.peaks.length;
            const px0 = Math.max(Math.ceil(x), KEY_W);
            const px1 = Math.min(x + cw, w);
            g.fillStyle = "rgba(255,255,255,0.55)";
            for (let px = px0; px < px1; px++) {
              const t =
                cw > 1 ? (px - x) / cw : 0;
              const pk = live.peaks[Math.min(n - 1, Math.floor(t * n))] || 0;
              const hh = Math.max(0.5, Math.min(1, pk) * half);
              g.fillRect(px, midY - hh, 1, hh * 2);
            }
          }
          g.fillStyle = "rgba(0,0,0,0.55)";
          g.font = "8px ui-monospace, monospace";
          g.fillText(
            live.waiting ? "rec…" : "recording",
            x + 6,
            y + 13,
          );
        }
      }
    }

    // pending quantized launch: a dashed accent line at the queued TARGET beat +
    // a countdown bracket at the boundary the playhead is racing toward
    const pl = engine.pendingLaunch();
    if (pl) {
      const tx = beatToX(pl.target);
      if (tx >= KEY_W && tx <= w) {
        g.strokeStyle = ac;
        g.globalAlpha = 0.85;
        g.setLineDash([3, 3]);
        g.lineWidth = 1.5;
        g.beginPath();
        g.moveTo(tx, HEAD_H);
        g.lineTo(tx, h);
        g.stroke();
        g.setLineDash([]);
        // downward triangle tag in the ruler marking the launch target
        g.fillStyle = ac;
        g.beginPath();
        g.moveTo(tx - 4, HEAD_H - 8);
        g.lineTo(tx + 4, HEAD_H - 8);
        g.lineTo(tx, HEAD_H - 2);
        g.closePath();
        g.fill();
        g.globalAlpha = 1;
      }
    }

    // drop ghost — dim clip blocks at the snapped beat / stacked lanes.
    // Paint ONLY the on-screen slice. A canvas `filter` on a minutes-long clip
    // allocated a full-width bitmap every frame and pinned the machine.
    if (ghost?.clips.length) {
      const gx = beatToX(ghost.beat);
      const lo = Math.min(...ghost.clips.map((c) => c.trackIndex));
      const hi = Math.max(...ghost.clips.map((c) => c.trackIndex));
      g.fillStyle = "color-mix(in srgb, " + ac + " 8%, transparent)";
      g.fillRect(0, trackYOf(lo), w, (hi - lo + 1) * ROW_H);
      if (gx >= KEY_W - 1 && gx <= w) {
        g.fillStyle = ac;
        g.globalAlpha = 0.85;
        g.fillRect(gx, trackYOf(lo), 2, (hi - lo + 1) * ROW_H);
        g.globalAlpha = 1;
      }
      for (const gc of ghost.clips) {
        const y = trackYOf(gc.trackIndex);
        const cw = Math.max(4, gc.lengthBeats * view.current.ppb);
        const x0 = Math.max(gx, KEY_W);
        const x1 = Math.min(gx + cw, w);
        if (y + ROW_H < HEAD_H || y > h || x1 <= x0) continue;
        g.globalAlpha = 0.7;
        g.fillStyle = "rgb(18, 23, 11)"; // audio green at 15% brightness
        g.fillRect(x0, y + 3, x1 - x0, ROW_H - 8);
        g.strokeStyle = ac;
        g.lineWidth = 1;
        g.strokeRect(x0 + 0.5, y + 3.5, x1 - x0 - 1, ROW_H - 9);
        if (gc.bufId) {
          const wv = ghostClipWave(gc.bufId, gc.lengthBeats);
          if (wv) {
            const gain = Math.min(1.5, wv.gain);
            const n = wv.peaks.length;
            const midY = y + 3 + (ROW_H - 8) / 2;
            const half = (ROW_H - 8) / 2 - 4;
            g.fillStyle = "rgba(255,255,255,0.5)";
            const px0 = Math.max(Math.ceil(x0), KEY_W);
            const px1 = Math.min(x1, w);
            for (let px = px0; px < px1; px++) {
              const clipBeat = xToBeat(px) - ghost.beat;
              if (clipBeat < 0) continue;
              const pos =
                wv.startSec + clipBeat * wv.secPerBeat * wv.rate;
              if (pos >= wv.endSec) continue;
              const pk =
                (wv.peaks[
                  Math.min(n - 1, Math.floor((pos / wv.durSec) * n))
                ] || 0) * gain;
              const hh = Math.max(0.5, Math.min(1, pk) * half);
              g.fillRect(px, midY - hh, 1, hh * 2);
            }
          }
        }
        if (gx + 6 < x1 && cw > 28) {
          g.fillStyle = "rgba(255,255,255,0.92)";
          g.font = "9px ui-monospace, monospace";
          g.textBaseline = "top";
          const label = gc.name.replace(/\.[^.]+$/, "");
          g.fillText(label, gx + 6, y + 7, cw - 12);
        }
      }
      g.globalAlpha = 1;
      g.textBaseline = "alphabetic";
    }

    g.restore(); // end lane clip — sticky ruler draws on top

    // ── sticky beat-time ruler (Ableton: stays put while tracks scroll) ──
    g.fillStyle = "#121216";
    g.fillRect(0, 0, w, HEAD_H);
    g.fillStyle = "rgba(255,255,255,0.04)";
    g.fillRect(0, 0, w, 1);
    g.fillStyle = "rgba(255,255,255,0.1)";
    g.fillRect(0, HEAD_H - 1, w, 1);

    if (loop?.on) {
      const lx = beatToX(loop.start);
      const lw = Math.max(2, (loop.end - loop.start) * view.current.ppb);
      const focused = engine.braceFocus;
      g.fillStyle = focused
        ? "color-mix(in srgb, " + ac + " 42%, transparent)"
        : "color-mix(in srgb, " + ac + " 28%, transparent)";
      g.fillRect(lx, 1, lw, HEAD_H - 3);
      g.strokeStyle = ac;
      g.globalAlpha = focused ? 1 : 0.9;
      g.lineWidth = focused ? 1.5 : 1;
      g.strokeRect(lx + 0.5, 1.5, lw - 1, HEAD_H - 4);
      g.globalAlpha = 1;
      g.fillStyle = ac;
      g.fillRect(lx, 2, 3, HEAD_H - 5);
      g.fillRect(lx + lw - 3, 2, 3, HEAD_H - 5);
      g.beginPath();
      g.moveTo(lx + 4, 4);
      g.lineTo(lx + 4, HEAD_H - 5);
      g.lineTo(lx + 9, HEAD_H / 2);
      g.closePath();
      g.fill();
      g.beginPath();
      g.moveTo(lx + lw - 4, 4);
      g.lineTo(lx + lw - 4, HEAD_H - 5);
      g.lineTo(lx + lw - 9, HEAD_H / 2);
      g.closePath();
      g.fill();
    }

    // ticks + bar.beat labels (1-based)
    g.font = "8px ui-monospace, monospace";
    for (let b = firstBeat; b <= lastBeat; b++) {
      const x = beatToX(b);
      if (x < KEY_W - 1 || x > w) continue;
      const isBar = b % bpb === 0;
      if (!isBar && !showBeatLines) continue;
      const tickH = isBar ? 8 : labelEveryBeat ? 5 : 3;
      g.fillStyle = isBar ? "rgba(255,255,255,0.28)" : "rgba(255,255,255,0.12)";
      g.fillRect(x, HEAD_H - 1 - tickH, 1, tickH);
      if (!isBar && !labelEveryBeat) continue;
      const bar = Math.floor(b / bpb) + 1;
      const beat = (b % bpb) + 1;
      if (isBar) {
        g.fillStyle = bar === 1 ? ac : "#8a8a96";
        g.font = "bold 8px ui-monospace, monospace";
        g.fillText(String(bar), x + 3, 11);
        g.font = "8px ui-monospace, monospace";
        if (labelEveryBeat) {
          g.fillStyle = "#55555e";
          g.fillText(".1", x + 3 + g.measureText(String(bar)).width, 11);
        }
      } else {
        g.fillStyle = "#4a4a52";
        g.fillText(String(beat), x + 2, 11);
      }
    }

    // snap cue — right edge of ruler
    {
      const snapLab =
        snap === 0
          ? "free"
          : snap >= bpb
            ? "bar"
            : snap === 1
              ? "1/4"
              : snap === 0.5
                ? "1/8"
                : snap === 0.25
                  ? "1/16"
                  : snap === 0.125
                    ? "1/32"
                    : String(snap);
      g.font = "7px ui-monospace, monospace";
      g.fillStyle = "rgba(255,255,255,0.28)";
      const cue = "snap " + snapLab;
      const cwCue = g.measureText(cue).width;
      g.fillText(cue, w - cwCue - 6, 10);
    }

    // time-selection highlight in the ruler
    if (ts) {
      const tx = beatToX(ts.start);
      const tw = (ts.end - ts.start) * view.current.ppb;
      g.fillStyle = "color-mix(in srgb, " + ac + " 18%, transparent)";
      g.fillRect(tx, 1, tw, HEAD_H - 3);
    }

    // playhead
    // ── the ONE cursor (merged insert marker + playhead) ──
    // Playing → a solid white playhead. Stopped → the dotted accent EDIT cursor (where
    // split/paste/create anchor, and where play resumes from). Same beat either way.
    const pos = engine.arrangementPosition();
    const px = beatToX(pos);
    if (px >= KEY_W && px <= w) {
      const playing = engine.arrangeMode && engine.sequencePlaying;
      if (playing) {
        g.fillStyle = "#ffffff";
        g.globalAlpha = 0.9;
        g.fillRect(px, 0, 1.5, h);
        g.globalAlpha = 1;
      } else {
        g.strokeStyle = ac;
        g.globalAlpha = 0.9;
        g.setLineDash([2, 3]);
        g.lineWidth = 1.5;
        g.beginPath();
        g.moveTo(px + 0.5, 0);
        g.lineTo(px + 0.5, h);
        g.stroke();
        g.setLineDash([]);
        g.globalAlpha = 1;
        // downward tag in the ruler so the stopped cursor reads as a marker
        g.fillStyle = ac;
        g.beginPath();
        g.moveTo(px - 4, 0);
        g.lineTo(px + 5, 0);
        g.lineTo(px + 0.5, 7);
        g.closePath();
        g.fill();
      }
    }

    // empty-state hint (no tracks → no lanes, so the bare grid looks broken)
    if (tracks().length === 0) {
      g.fillStyle = "#3a3a42";
      g.font = "11px ui-monospace, monospace";
      g.textAlign = "center";
      g.fillText("add a track, then double-click a lane to create a clip", w / 2, (HEAD_H + h) / 2);
      g.textAlign = "left";
    }
  });

  return (
    <canvas
      ref={canvasRef}
      className="size-full touch-none bg-inset outline-none select-none"
      style={height != null ? { height } : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onPointerLeave={() => {
        if (!drag.current) setCursor("default");
      }}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      onDragEnter={onDragOver}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    />
  );
}

/** Same wave + auto-normalize as a just-placed library clip (see placeLibraryClips). */
function ghostClipWave(bufId: string, lengthBeats: number) {
  const meta = engine.importMeta(bufId);
  if (!meta) return null;
  return engine.audioClipWave({
    id: "ghost:" + bufId,
    startBeat: 0,
    lengthBeats,
    loop: false,
    content: {
      kind: "audio",
      bufId,
      name: meta.name,
      a: 0,
      b: 1,
      gain: 1,
      cents: 0,
      semi: 0,
      snap: true,
      norm: true,
      rootBpm: meta.bpm,
      bars: meta.bars,
      key: meta.key,
    },
  });
}

// a blank drum pattern sized to one bar (reuses SequenceClip shape minimally)
function emptyDrumPattern(bpb: number) {
  return { steps: 16, beatsPerBar: bpb, kitId: engine.kit.id, bpm: engine.arrangement.bpm, swing: 0, on: {}, accent: {}, laneMix: {} };
}
