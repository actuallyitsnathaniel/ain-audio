import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { engine } from "./engine";
import { jlmTrack } from "./data/tracks";
import { useEngine } from "./hooks/useEngine";
import { useMediaQuery } from "./hooks/useMediaQuery";
import { useRafLoop } from "./hooks/useRafLoop";
import { scrollToId } from "./lab-utils";
import { HoverInfoModeToggle } from "./components/HoverInfo";

type NavItem = { id?: string; path?: string; label: string; num: string };

const NAV: NavItem[] = [
  { id: "hero", label: "intro", num: "00" },
  { id: "hire", label: "hire", num: "01" },
  { id: "projects", label: "projects", num: "02" },
  { id: "press", label: "press", num: "03" },
  { path: "/events", label: "events", num: "04" },
  { path: "/worship", label: "worship", num: "05" },
];

// Top-bar play/pause + time readout, with a hover tooltip showing the current
// track and play state.
function MiniTransport() {
  const ref = useRef<HTMLSpanElement>(null);
  const eng = useEngine(["state", "track"]);
  useRafLoop(() => {
    if (!ref.current) return;
    const p = engine.getPosition();
    const m = Math.floor(p / 60),
      s = Math.floor(p % 60),
      cs = Math.floor((p % 1) * 10);
    ref.current.textContent = m + ":" + String(s).padStart(2, "0") + "." + cs;
  });
  // Only surface the global transport once JLM is actually engaged (loaded/playing);
  // it's the only audio, so before that there's nothing to transport.
  if (!eng.ready) return null;
  const cur = eng.track || jlmTrack;
  return (
    <div className="group relative flex h-8 items-center gap-2.5 rounded-[3px] border border-line bg-inset px-3">
      <button
        className="flex h-5.5 w-5.5 items-center justify-center"
        onClick={() => engine.toggle()}
        aria-label="play / pause"
      >
        {eng.loading ? (
          <span className="play-spinner small" />
        ) : eng.playing ? (
          <span className="icon-pause small" />
        ) : (
          <span className="icon-play small" />
        )}
      </button>
      <span className="min-w-14.5 font-mono text-[12px] text-accent" ref={ref}>
        0:00.0
      </span>
      <span className="pointer-events-none absolute top-[calc(100%+9px)] left-0 z-60 hidden whitespace-nowrap rounded-[3px] border border-line2 bg-panel2 px-[10px] py-[6px] font-mono text-[11px] text-daw-text shadow-[0_6px_20px_-8px_rgba(0,0,0,0.8)] group-hover:block">
        ▸ {cur ? cur.title : "—"} ·{" "}
        {eng.loading ? "loading" : eng.playing ? "playing" : "paused"}
      </span>
    </div>
  );
}

function CpuMeter() {
  const ref = useRef<HTMLSpanElement>(null);
  const acc = useRef<{ last: number; avg: number } | null>(null);
  useRafLoop(() => {
    const now = performance.now();
    if (!acc.current) acc.current = { last: now, avg: 16.7 };
    const dt = now - acc.current.last;
    acc.current.last = now;
    acc.current.avg = acc.current.avg * 0.95 + dt * 0.05;
    if (ref.current) {
      const pct = Math.min(
        99,
        Math.max(1, Math.round((acc.current.avg / 16.7) * 8)),
      );
      ref.current.textContent = String(pct) + "%";
    }
  });
  return (
    <span
      className="rounded-[3px] border border-line px-2 py-1 font-mono text-[11px] whitespace-nowrap text-faint max-[767px]:hidden"
      title="yes, it's real frame timing"
    >
      cpu <span ref={ref}>8%</span>
    </span>
  );
}

// non-standard Chrome/Edge heap numbers; Firefox/Safari don't expose them
const PERF_MEM = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory ? true : false;

function MemMeter() {
  const ref = useRef<HTMLSpanElement>(null);
  const last = useRef(0);
  useRafLoop(() => {
    const m = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    if (!m || !ref.current) return;
    const now = performance.now();
    if (now - last.current < 1000) return; // heap numbers don't need 60fps
    last.current = now;
    ref.current.textContent = Math.round(m.usedJSHeapSize / 1048576) + "MB";
  });
  if (!PERF_MEM) return null;
  return (
    <span
      className="rounded-[3px] border border-line px-2 py-1 font-mono text-[11px] whitespace-nowrap text-faint max-[767px]:hidden"
      title="this tab's JS heap. browsers look hungry by design — heaps are pre-grown and garbage-collected lazily, and decoded audio + JIT code get counted too. a big number is the browser hoarding, not the app leaking"
    >
      mem <span ref={ref}>—</span>
    </span>
  );
}

function MenuIcon({ open }: { open: boolean }) {
  return (
    <span className="relative block h-3.5 w-4" aria-hidden>
      <span
        className={
          "absolute left-0 block h-px w-full bg-current transition-[transform,top,opacity] duration-200 " +
          (open ? "top-1.5 rotate-45" : "top-0.5")
        }
      />
      <span
        className={
          "absolute top-1.5 left-0 block h-px w-full bg-current transition-opacity duration-150 " +
          (open ? "opacity-0" : "opacity-100")
        }
      />
      <span
        className={
          "absolute left-0 block h-px w-full bg-current transition-[transform,top,opacity] duration-200 " +
          (open ? "top-1.5 -rotate-45" : "top-2.5")
        }
      />
    </span>
  );
}

function MobileNavMenu({
  open,
  onClose,
  onNavigate,
  pathname,
}: {
  open: boolean;
  onClose: () => void;
  onNavigate: (item: NavItem) => void;
  pathname: string;
}) {
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-x-0 top-13 bottom-0 z-40"
      role="dialog"
      aria-modal="true"
      aria-label="site navigation"
      id="transport-nav-menu"
    >
      <button
        className="absolute inset-0 bg-black/55 backdrop-blur-[2px] motion-safe:animate-[fade-in_.18s_ease]"
        aria-label="close menu"
        onClick={onClose}
      />
      <nav className="relative border-b border-line2 bg-panel shadow-[0_18px_40px_-18px_rgba(0,0,0,0.75)] motion-safe:animate-[fade-in_.16s_ease]">
        <ul className="m-0 list-none p-1.5 pb-[max(10px,env(safe-area-inset-bottom))]">
          {NAV.map((n) => {
            const active = Boolean(n.path && pathname === n.path);
            return (
              <li key={n.path ?? n.id}>
                <button
                  className={
                    "flex w-full items-center gap-3 rounded-[4px] px-3 py-3 text-left font-mono text-[13px] tracking-[0.06em] transition-[color,background] duration-150 " +
                    (active
                      ? "bg-panel2 text-accent"
                      : "text-daw-text hover:bg-panel2")
                  }
                  aria-current={active ? "page" : undefined}
                  onClick={() => onNavigate(n)}
                >
                  <span
                    className={
                      "w-6 shrink-0 text-[11px] " +
                      (active ? "text-accent" : "text-faint")
                    }
                  >
                    {n.num}
                  </span>
                  {n.label}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>
    </div>
  );
}

export function TransportBar() {
  const navigate = useNavigate();
  const location = useLocation();
  const isMobile = useMediaQuery("(max-width: 767px)");
  const [menuOpen, setMenuOpen] = useState(false);

  // Close on viewport/route change while rendering (avoids setState-in-effect).
  const [menuGate, setMenuGate] = useState({ mobile: isMobile, path: location.pathname });
  if (menuGate.mobile !== isMobile || menuGate.path !== location.pathname) {
    setMenuGate({ mobile: isMobile, path: location.pathname });
    if (menuOpen) setMenuOpen(false);
  }

  // On the home route, scroll to the section; from a project page, navigate home then scroll.
  const goToSection = (id: string) => {
    if (location.pathname !== "/") {
      navigate("/");
      setTimeout(() => scrollToId(id), 90);
    } else {
      scrollToId(id);
    }
  };

<<<<<<< HEAD
  const goToItem = (n: NavItem) => {
    setMenuOpen(false);
    if (n.path) navigate(n.path);
    else goToSection(n.id!);
  };

  const showMenu = menuOpen && isMobile;

  return (
    <>
      <header className="tbar-bg fixed top-0 right-0 left-0 z-50 flex h-13 items-center gap-5 border-b border-line px-4 max-[767px]:gap-[10px]">
        <button
          className="flex items-center gap-2.25"
          onClick={() => {
            setMenuOpen(false);
            if (location.pathname !== "/") navigate("/");
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
=======
  const onStudio = location.pathname === "/studio";

  return (
    <header className="tbar-bg fixed top-0 inset-x-0  z-50 flex h-13 items-center gap-5 border-b border-line px-4 max-[760px]:gap-2.5 max-[760px]:overflow-x-auto">
      <button
        className="flex items-center gap-2.25"
        onClick={() => {
          if (location.pathname !== "/") navigate("/");
          window.scrollTo({ top: 0, behavior: "smooth" });
        }}
      >
        <span className="size-3.5  rounded-xs bg-accent" />
        <span className="font-mono text-[12px] font-semibold tracking-[0.14em]">
          AIN·
          {onStudio ? (
            <span className="text-accent">STUDIO</span>
          ) : (
            "AUDIO"
          )}
        </span>
      </button>
      {/* Portfolio A/B player — hidden on /studio (has its own transport) */}
      {!onStudio && <MiniTransport />}
      <nav className="ml-auto flex gap-0.5 max-[760px]:gap-0">
        {NAV.map((n) => (
          <button
            key={n.path ?? n.id}
            className="rounded-[3px] px-2.5 py-1.5 font-mono text-[11px] tracking-[0.06em] whitespace-nowrap text-dim transition-[color,background] duration-150 hover:bg-panel2 hover:text-daw-text max-[760px]:px-1.75"
            onClick={() => (n.path ? navigate(n.path) : goToSection(n.id!))}
          >
            <span className="mr-0.5 text-faint">{n.num}</span> {n.label}
          </button>
        ))}
        <button
          className={
            "rounded-[3px] px-2.5 py-1.5 font-mono text-[11px] tracking-[0.06em] whitespace-nowrap transition-[color,background] duration-150 hover:bg-panel2 max-[760px]:px-1.75 " +
            (onStudio ? "text-accent" : "text-dim hover:text-daw-text")
          }
          onClick={() => navigate("/studio")}
>>>>>>> 79ce2d2 (ui heavily re-worked with more standalone feel. it was bugging me significantly)
        >
          <span className="h-3.5 w-3.5 rounded-xs bg-accent" />
          <span className="font-mono text-[12px] font-semibold tracking-[0.14em]">
            AIN·AUDIO
          </span>
        </button>
        <MiniTransport />
        <nav className="ml-auto flex gap-0.5 max-[767px]:hidden" aria-label="site">
          {NAV.map((n) => {
            const active = Boolean(n.path && location.pathname === n.path);
            return (
              <button
                key={n.path ?? n.id}
                className={
                  "rounded-[3px] px-2.5 py-1.5 font-mono text-[11px] tracking-[0.06em] whitespace-nowrap transition-[color,background] duration-150 " +
                  (active
                    ? "bg-panel2 text-accent"
                    : "text-dim hover:bg-panel2 hover:text-daw-text")
                }
                aria-current={active ? "page" : undefined}
                onClick={() => goToItem(n)}
              >
                <span className={"mr-0.5 " + (active ? "text-accent" : "text-faint")}>
                  {n.num}
                </span>{" "}
                {n.label}
              </button>
            );
          })}
        </nav>
        <button
          type="button"
          className={
            "ml-auto hidden h-8 w-8 shrink-0 items-center justify-center rounded-[3px] border border-line transition-[color,background,border-color] duration-150 max-[767px]:inline-flex " +
            (showMenu
              ? "border-line2 bg-panel2 text-accent"
              : "text-dim hover:border-line2 hover:bg-panel2 hover:text-daw-text")
          }
          aria-label={showMenu ? "close menu" : "open menu"}
          aria-expanded={showMenu}
          aria-controls="transport-nav-menu"
          onClick={() => setMenuOpen((o) => !o)}
        >
          <MenuIcon open={showMenu} />
        </button>
        <HoverInfoModeToggle />
        <CpuMeter />
        <MemMeter />
      </header>
      <MobileNavMenu
        open={showMenu}
        onClose={() => setMenuOpen(false)}
        pathname={location.pathname}
        onNavigate={goToItem}
      />
    </>
  );
}
