import { useRef } from "react";
import type { Levels } from "../engine";
import { useRafLoop } from "../hooks/useRafLoop";
import { writeText, writeStyle, pct } from "../dom-write";

// Vertical level meter fed by a getter → {rms, peak} in dBFS.
export function LevelMeter({
  getLevel,
  label,
  floor = -48,
}: {
  getLevel: () => Levels;
  label: string;
  floor?: number;
}) {
  const rmsRef = useRef<HTMLDivElement>(null);
  const peakRef = useRef<HTMLDivElement>(null);
  const readRef = useRef<HTMLDivElement>(null);
  const hold = useRef({ v: -90, t: 0 });

  useRafLoop(() => {
    const { rms, peak } = getLevel();
    const now = performance.now();
    if (peak > hold.current.v || now - hold.current.t > 1400) {
      hold.current = { v: peak, t: now };
    }
    const frac = (db: number) => Math.min(1, Math.max(0, (db - floor) / -floor));
    // only what changed reaches the DOM — a silent meter writes nothing (audit P8)
    writeStyle(rmsRef.current, "height", pct(frac(rms)));
    writeStyle(peakRef.current, "bottom", pct(frac(hold.current.v)));
    writeText(readRef.current, rms <= -89 ? "−∞" : rms.toFixed(1));
  });

  return (
    <div className="flex flex-col items-center gap-1.25">
      <div className="relative h-40 w-5 overflow-hidden rounded-xs border border-line bg-[#0e0e11]">
        <div
          ref={rmsRef}
          className="absolute inset-x-0 bottom-0  h-0 bg-linear-to-t from-accent to-[color-mix(in_srgb,var(--accent)_55%,white)] transition-[height] duration-60 ease-linear"
        />
        <div ref={peakRef} className="absolute inset-x-0 bottom-0  h-[2px] bg-white/85" />
      </div>
      <div ref={readRef} className="font-mono text-[13px] text-daw-text">
        −∞
      </div>
      <div className="font-mono text-[12px] tracking-widest text-dim">{label}</div>
    </div>
  );
}
