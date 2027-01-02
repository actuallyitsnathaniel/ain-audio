// ── FILE MENU — Ableton-style File panel (top-left, above transport)
// New / Open / Save · Bounce · I/O prefs. Project + audio session actions live here.

import { useEffect, useRef, useState } from "react";
import { AIN_ICON } from "../../ain-pack";
import { engine } from "../../engine";
import { useEngine } from "../../hooks/useEngine";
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
  // still needed: `engine.projectFileName()` below is read in render and stays current only by
  // this re-render — it moves to a store with the project-file state (the last useEngine PR)
  useEngine(["transport", "arrange"]);
  const ses = useSession();
  const tp = useTransport();
  const [menuOpen, setMenuOpen] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [bounceOpen, setBounceOpen] = useState(false);
  const [rereadAccept, setRereadAccept] = useState(false);
  const [busy, setBusy] = useState<"save" | "open" | "bounce" | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const busyRef = useRef(busy);
  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  const openAin = async (file: File, handle?: FileSystemFileHandle) => {
    if (busyRef.current) return;
    if (
      !window.confirm(
        `Open “${file.name}”? This replaces the current arrangement. Your audio library stays (this project's files are added to it). Continue?`,
      )
    )
      return;
    setBusy("open");
    try {
      await engine.importAin(file, { handle });
    } catch (e) {
      window.alert(
        e instanceof Error ? e.message : "Couldn't open AIN project",
      );
    } finally {
      setBusy(null);
    }
  };

  const runOpen = async () => {
    if (busyRef.current) return;
    setMenuOpen(false);
    const picked = await pickAinProject();
    if (!picked) return;
    await openAin(picked.file, picked.handle);
  };

  const runSave = async (saveAs: boolean) => {
    if (busyRef.current) return;
    setMenuOpen(false);
    setBounceOpen(false);
    if (!saveAs && engine.hasProjectFileHandle()) {
      setBusy("save");
      try {
        const ok = await engine.saveAinInPlace();
        if (!ok) setSaveOpen(true);
      } catch (e) {
        window.alert(
          e instanceof Error ? e.message : "Couldn't save AIN project",
        );
      } finally {
        setBusy(null);
      }
      return;
    }
    setSaveOpen(true);
  };

  useEffect(() => {
    const onCmd = (e: Event) => {
      const action = (e as CustomEvent<"save" | "saveAs" | "open">).detail;
      if (action === "open") void runOpen();
      else if (action === "saveAs") void runSave(true);
      else void runSave(false);
    };
    window.addEventListener("ain-file-cmd", onCmd);
    return () => window.removeEventListener("ain-file-cmd", onCmd);
    // runOpen/runSave close over latest engine + setters
  });

  useEffect(() => {
    if (!menuOpen && !saveOpen && !bounceOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
        if (!busy) {
          setSaveOpen(false);
          setBounceOpen(false);
        }
      }
    };
    const onPtr = (e: PointerEvent) => {
      const el = root.current;
      if (!el) return;
      const t = e.target as Node;
      if (el.contains(t)) return;
      if ((t as HTMLElement).closest?.("[data-audio-prefs-open]")) return;
      if ((t as HTMLElement).closest?.("[data-audio-accept]")) return;
      if ((t as HTMLElement).closest?.("[data-ain-save]")) return;
      if ((t as HTMLElement).closest?.("[data-ain-bounce]")) return;
      setMenuOpen(false);
      if (!busy) {
        setSaveOpen(false);
        setBounceOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPtr, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPtr, true);
    };
  }, [menuOpen, saveOpen, bounceOpen, busy]);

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

  const proj = engine.projectFileName();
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
      <div ref={root} className="relative flex items-center gap-2">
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
              setBusy(null);
            }}
            onBusy={(on) => setBusy(on ? "save" : null)}
          />
        )}

        {bounceOpen && (
          <BounceMixPanel
            onClose={() => {
              setBounceOpen(false);
              setBusy(null);
            }}
            onBusy={(on) => setBusy(on ? "bounce" : null)}
          />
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
