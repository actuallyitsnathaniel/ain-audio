import { engine } from "./engine";
import type { Track } from "./data/tracks";

// Smooth-scroll to a section by id. Sections use scroll-mt-* to clear the fixed
// transport bar — don't subtract an extra offset here or you get a double gap.
// Fires an "anchor-glow" event on the target once the scroll settles — even if
// we were already there and no scroll happened — so TrackSection can flash it.
export function scrollToId(id: string) {
  const el = document.getElementById(id);
  if (!el) return;
  const glow = () => el.dispatchEvent(new CustomEvent("anchor-glow"));
  const before = window.scrollY;
  el.scrollIntoView({ behavior: "smooth", block: "start" });
  // If we were already at the target, scrollIntoView is a no-op — glow immediately.
  requestAnimationFrame(() => {
    if (Math.abs(window.scrollY - before) < 2) {
      glow();
      return;
    }
    if ("onscrollend" in window) {
      window.addEventListener("scrollend", glow, { once: true });
    } else {
      // ponytail: fixed-delay fallback for browsers without scrollend (pre-2024 Safari)
      setTimeout(glow, 500);
    }
  });
}

// Load any track into the global lab (from project pages / detail panel).
export function loadLabEntry(track: Track, jump = true) {
  void engine.loadTrack(track, { autoplay: true });
  if (jump) scrollToId("audiolab");
}

// Shared button styles translated from the prototype's .ab-snap.
export const abSnap =
  "rounded-[3px] border border-line2 px-[16px] py-2.5 font-mono text-[14px] tracking-[0.07em] whitespace-nowrap text-dim transition-all duration-150 hover:border-dim hover:text-daw-text";
export const abSnapActive =
  "rounded-[3px] border border-accent bg-accent px-[16px] py-2.5 font-mono text-[14px] font-semibold tracking-[0.07em] whitespace-nowrap text-[#111]";

export const lockChip =
  "rounded-[3px] border border-line2 px-[11px] py-1.25 font-mono text-[13px] tracking-[0.05em] whitespace-nowrap text-dim";
