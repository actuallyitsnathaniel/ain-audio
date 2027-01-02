// ── FILE MENU — Ableton-style File panel (top-left, above transport)
// New / Open / Save · Bounce · I/O prefs. Project + audio session actions live here.

import { useRef, useState, useCallback } from "react";
import { AIN_ICON } from "../../ain-pack";
import { engine } from "../../engine";
import { useSession } from "../../hooks/useSession";
import { useTransport } from "../../hooks/useTransport";
import { pickAinProject } from "../../file-source";
import { AudioPrefsPanel } from "./AudioPrefsPanel";
import { AudioAcceptSheet } from "./AudioAcceptSheet";
import { AudioSessionNudges } from "./AudioSessionNudges";
import { AutosaveBanner } from "./AutosaveBanner";
import { DspUnavailableBanner } from "../DspUnavailableBanner";
import { BounceMixPanel } from "./BounceMixPanel";
import { SaveAinPanel } from "./SaveAinPanel";
import { useProject } from "../../hooks/useLibrary";

function AinMark({ className = "" }: { className?: string }) {
  return (
    <img
      src={AIN_ICON}
      alt=""
      width={14}
      height={18}
      draggable={false}
      className={
        "size-3.5 shrink-0 rounded-[2px] object-cover ring-1 ring-line2 " +
        className
      }
    />
  );
}

const ctl =
  "flex h-9 items-center justify-center rounded-sm border font-mono text-[12.5px] transition-colors ";
const px = "px-2.5 ";
const onOff = (on: boolean) =>
  on
    ? "border-accent text-accent"
    : "border-line2 text-faint hover:border-accent hover:text-dim";

const item =
  "flex w-full items-center justify-between gap-3 px-2.5 py-1.5 text-left font-mono text-[13px] text-dim transition-colors hover:bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] hover:text-daw-text disabled:opacity-40";
const dangerItem =
  "flex w-full items-center justify-between gap-3 px-2.5 py-1.5 text-left font-mono text-[13px] text-[#e98c79] transition-colors hover:bg-[color-mix(in_srgb,#e0654f_14%,transparent)] disabled:opacity-40";
const sep = "my-1 border-t border-line2";
const kbd = "font-mono text-[11.5px] text-faint";

export function FileMenu({
  onRequestAccept,
  onNewProject,
  prefsOpen,
  onPrefsOpenChange,
}: {
  onRequestAccept?: (afterContinue: () => void) => void;
  onNewProject: () => void;
  /** Controlled I/O panel — shared with StudioStatusStrip. */
  prefsOpen: boolean;
  onPrefsOpenChange: (open: boolean) => void;
}) {
  const project = useProject();
  const ses = useSession();
  const tp = useTransport();
  const [menuOpen, setMenuOpen] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [bounceOpen, setBounceOpen] = useState(false);
  const [rereadAccept, setRereadAccept] = useState(false);
  const [busy, setBusy] = useState<"save" | "open" | "bounce" | null>(null);
  const root = useRef<HTMLDivElement>(null);
  // `busy` for async handlers to read mid-flight: the ref is set where the state is set, not
  // synced after render by an effect (audit U4)
  const busyRef = useRef(busy);
  const setBusyNow = useCallback((b: "save" | "open" | "bounce" | null) => {
    busyRef.current = b;
    setBusy(b);
  }, []);

  // These use only stable things (setters, refs, the engine) — useCallback with no deps, so the
  // window command listener below can subscribe once and lint proves the closures stay right.
  const openAin = useCallback(async (file: File, handle?: FileSystemFileHandle) => {
    if (busyRef.current) return;
    if (
      !window.confirm(
        `Open “${file.name}”? This replaces the current arrangement. Your audio library stays (this project's files are added to it). Continue?`,
      )
    )
      return;
    setBusyNow("open");
    try {
      await engine.importAin(file, { handle });
    } catch (e) {
      window.alert(
        e instanceof Error ? e.message : "Couldn't open AIN project",
      );
    } finally {
      setBusyNow(null);
    }
  }, [setBusyNow]);

  const runOpen = useCallback(async () => {
    if (busyRef.current) return;
    setMenuOpen(false);
    const picked = await pickAinProject();
    if (!picked) return;
    await openAin(picked.file, picked.handle);
  }, [openAin]);

  const runSave = useCallback(async (saveAs: boolean) => {
    if (busyRef.current) return;
    setMenuOpen(false);
    setBounceOpen(false);
    if (!saveAs && engine.hasProjectFileHandle()) {
      setBusyNow("save");
      try {
        const ok = await engine.saveAinInPlace();
        if (!ok) setSaveOpen(true);
      } catch (e) {
        window.alert(
          e instanceof Error ? e.message : "Couldn't save AIN project",
        );
      } finally {
        setBusyNow(null);
      }
      return;
    }
    setSaveOpen(true);
  }, [setBusyNow]);

  // ⌘S / ⌘⇧S / ⌘O arrive as a window "ain-file-cmd" (ArrangementPage's shortcut handler). One
  // subscription for the menu's lifetime, from a ref callback on its root — it used to be an
  // effect with no deps, re-subscribing on every render to catch fresh closures.
  const rootRef = useCallback(
    (el: HTMLDivElement | null) => {
      root.current = el;
      if (!el) return;
      const onCmd = (e: Event) => {
        const action = (e as CustomEvent<"save" | "saveAs" | "open">).detail;
        if (action === "open") void runOpen();
        else if (action === "saveAs") void runSave(true);
        else void runSave(false);
      };
      window.addEventListener("ain-file-cmd", onCmd);
      return () => {
        root.current = null;
        window.removeEventListener("ain-file-cmd", onCmd);
      };
    },
    [runOpen, runSave],
  );

  // Esc / a click outside closes the menu and panels (save / bounce stay open while busy). The
  // listeners live exactly as long as a popover is open: a ref callback on their wrapper; busy is
  // read live from the ref, so a busy change doesn't re-attach anything.
  const dismissRef = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const close = () => {
      setMenuOpen(false);
      if (!busyRef.current) {
        setSaveOpen(false);
        setBounceOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const onPtr = (e: PointerEvent) => {
      const host = root.current;
      if (!host) return;
      const t = e.target as Node;
      if (host.contains(t)) return;
      if ((t as HTMLElement).closest?.("[data-audio-prefs-open]")) return;
      if ((t as HTMLElement).closest?.("[data-audio-accept]")) return;
      if ((t as HTMLElement).closest?.("[data-ain-save]")) return;
      if ((t as HTMLElement).closest?.("[data-ain-bounce]")) return;
      close();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPtr, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPtr, true);
    };
  }, []);



  const openPrefs = () => {
    setMenuOpen(false);
    setSaveOpen(false);
    setBounceOpen(false);
    const go = () => onPrefsOpenChange(true);
    if (!engine.hasAudioAccepted() && onRequestAccept) {
      onRequestAccept(go);
      return;
    }
    onPrefsOpenChange(true);
  };

  const ioLive =
    prefsOpen ||
    ses.inputStatus === "live" ||
    ses.inputStatus === "pending";

  const openBounce = () => {
    setMenuOpen(false);
    setSaveOpen(false);
    setBounceOpen(true);
  };

  const newProject = () => {
    setMenuOpen(false);
    setSaveOpen(false);
    setBounceOpen(false);
    onNewProject();
  };

  const proj = project.fileName;
  const fileLabel =
    busy === "save"
      ? "File · saving…"
      : busy === "open"
        ? "File · opening…"
        : busy === "bounce" || tp.bouncing
          ? "File · bounce…"
          : ioLive
            ? ses.inputStatus === "pending"
              ? "File · I/O…"
              : "File · I/O live"
            : proj
              ? `File · ${proj}`
              : "File";

  return (
    <div className="flex flex-col gap-1.5">
      <div ref={rootRef} className="relative flex items-center gap-2">
        <button
          type="button"
          data-file-menu
          className={
            ctl +
            px +
            onOff(menuOpen || saveOpen || bounceOpen || ioLive || busy !== null)
          }
          onClick={() => {
            if (saveOpen) {
              setSaveOpen(false);
              return;
            }
            if (bounceOpen) {
              setBounceOpen(false);
              return;
            }
            setMenuOpen((o) => !o);
          }}
          aria-expanded={menuOpen || saveOpen || bounceOpen}
          title="File — new, open, save, bounce, I/O (⌘O · ⌘S · ⌘⇧S)"
        >
          {fileLabel}
          <span className="ml-1.5 text-[10px] text-faint" aria-hidden>
            ▾
          </span>
        </button>

        {(menuOpen || saveOpen || bounceOpen) && (
        <div ref={dismissRef} className="contents">
        {menuOpen && (
          <div
            role="menu"
            aria-label="File"
            className="absolute top-[calc(100%+4px)] left-0 z-50 min-w-[275px] rounded-sm border border-line bg-[#0e0e12] py-1 shadow-[0_12px_40px_rgba(0,0,0,0.55)]"
          >
            <button
              type="button"
              role="menuitem"
              className={dangerItem}
              disabled={busy !== null}
              onClick={newProject}
            >
              <span>New Project…</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className={item}
              disabled={busy !== null}
              onClick={() => void runOpen()}
            >
              <span className="flex items-center gap-2">
                <AinMark />
                Open…
              </span>
              <span className={kbd}>⌘O</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className={item}
              disabled={busy !== null}
              onClick={() => void runSave(false)}
            >
              <span className="flex items-center gap-2">
                <AinMark />
                {busy === "save" ? "Saving…" : "Save"}
              </span>
              <span className={kbd}>⌘S</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className={item}
              disabled={busy !== null}
              onClick={() => void runSave(true)}
            >
              <span>Save As…</span>
              <span className={kbd}>⌘⇧S</span>
            </button>

            <div className={sep} role="separator" />

            <button
              type="button"
              role="menuitem"
              className={item}
              disabled={busy !== null}
              onClick={openBounce}
            >
              <span>
                {busy === "bounce" || tp.bouncing
                  ? "Bouncing…"
                  : "Bounce Mix…"}
              </span>
            </button>

            <div className={sep} role="separator" />

            <button
              type="button"
              role="menuitem"
              data-audio-prefs-open
              className={item}
              onClick={openPrefs}
            >
              <span>
                I/O Preferences…
                {ses.inputStatus === "live"
                  ? " · live"
                  : ses.inputStatus === "denied"
                    ? " · denied"
                    : ses.inputStatus === "pending"
                      ? "…"
                      : ""}
              </span>
              <span className={kbd}>audio</span>
            </button>
          </div>
        )}

        {saveOpen && (
          <SaveAinPanel
            onClose={() => {
              setSaveOpen(false);
              setBusyNow(null);
            }}
            onBusy={(on) => setBusyNow(on ? "save" : null)}
          />
        )}

        {bounceOpen && (
          <BounceMixPanel
            onClose={() => {
              setBounceOpen(false);
              setBusyNow(null);
            }}
            onBusy={(on) => setBusyNow(on ? "bounce" : null)}
          />
        )}
        </div>
        )}

        {prefsOpen && (
          <AudioPrefsPanel
            onOpenChange={onPrefsOpenChange}
            onRereadAccept={() => setRereadAccept(true)}
          />
        )}
      </div>

      <AutosaveBanner />
      <DspUnavailableBanner />
      <AudioSessionNudges />

      {rereadAccept && (
        <div
          data-audio-accept
          className="w-full max-w-[min(340px,calc(100vw-24px))]"
        >
          <AudioAcceptSheet reread onDone={() => setRereadAccept(false)} />
        </div>
      )}
    </div>
  );
}
