// ── BOUNCE MIX — name + range + bit depth; renders offline, writes the WAV in Rust,
// then shows what it measured (BS.1770-4 loudness, LRA, true peak)

import { useEffect, useId, useRef, useState } from "react";
import { engine } from "../../engine";
import { useTransport } from "../../hooks/useTransport";
import { useArrangement } from "../../hooks/useArrangement";
import { WAV_FORMATS, type BounceReport, type WavFormat } from "../../export-wav";
import { useProject } from "../../hooks/useLibrary";

const field =
  "h-9 w-full rounded-sm border border-line2 bg-panel2 px-2 font-mono text-[12.5px] text-daw-text placeholder:text-faint focus:border-accent focus:outline-none";
const ctl =
  "flex h-9 items-center justify-center rounded-sm border px-2.5 font-mono text-[12.5px] transition-colors ";
const seg =
  "flex overflow-hidden rounded-sm border border-line2 [&_button]:flex-1 [&_button]:px-2 [&_button]:py-1.5 [&_button]:font-mono [&_button]:text-[12.5px]";
const segOn = "bg-accent/20 text-accent";
const segOff = "text-faint hover:text-dim";

export type BounceRange = "loop" | "full";

export function BounceMixPanel({
  onClose,
  onBusy,
}: {
  onClose: () => void;
  onBusy?: (busy: boolean) => void;
}) {
  const nameId = useId();
  const loopOn = !!useArrangement().loop?.on;
  const [name, setName] = useState("mix");
  const [range, setRange] = useState<BounceRange>(loopOn ? "loop" : "full");
  const [format, setFormat] = useState<WavFormat>("pcm24");
  const [dither, setDither] = useState(true);
  const [report, setReport] = useState<BounceReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const tp = useTransport(); // render progress
  const lengthSec = useProject().bounceSec[range];

  useEffect(() => {
    nameRef.current?.focus();
    nameRef.current?.select();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const bounce = async () => {
    if (busy) return;
    // hand focus back to the page: while it's in the name field, Space types instead
    // of raising the cancel prompt
    nameRef.current?.blur();
    setErr(null);
    setNote(null);
    setReport(null);
    setBusy(true);
    onBusy?.(true);
    try {
      const rep = await engine.bounceMix(name.trim() || "mix", { range, format, dither });
      if (rep) setReport(rep);
      else setNote("Bounce cancelled — no file written.");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Couldn't bounce mix");
    } finally {
      setBusy(false);
      onBusy?.(false);
    }
  };

  return (
    <div
      data-ain-bounce
      className="absolute top-[calc(100%+4px)] left-0 z-50 w-[min(320px,calc(100vw-24px))] rounded-sm border border-line bg-[#0e0e12] p-3 shadow-[0_12px_40px_rgba(0,0,0,0.55)]"
      role="dialog"
      aria-label="Bounce mix"
    >
      <div className="mb-2.5 font-mono text-[14px] tracking-[0.04em] text-daw-text">
        Bounce Mix
      </div>
      <p className="mb-3 font-mono text-[12px] leading-snug text-faint">
        Renders the arrangement offline, faster than realtime, and downloads
        a WAV with its loudness measured. Metronome and count-in are left out.
        {lengthSec > 0 && (
          <>
            {" "}
            The file runs{" "}
            <span className="text-dim">{Math.ceil(lengthSec)}s</span> (with
            the FX tail).
          </>
        )}
      </p>

      <label
        htmlFor={nameId}
        className="mb-1 block font-mono text-[11.5px] tracking-[0.06em] text-faint uppercase"
      >
        Name
      </label>
      <input
        id={nameId}
        ref={nameRef}
        className={field + " mb-3"}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void bounce();
        }}
        disabled={busy}
      />

      <div className="mb-1 font-mono text-[11.5px] tracking-[0.06em] text-faint uppercase">
        Range
      </div>
      <div className={seg + " mb-3"} role="group" aria-label="Bounce range">
        <button
          type="button"
          className={range === "loop" ? segOn : segOff}
          disabled={!loopOn || busy}
          title={
            loopOn
              ? "One pass of the loop brace (+ FX tail)"
              : "Turn on the loop brace first"
          }
          onClick={() => setRange("loop")}
        >
          Loop
        </button>
        <button
          type="button"
          className={range === "full" ? segOn : segOff}
          disabled={busy}
          title="From beat 0 through the arrangement end (+ FX tail)"
          onClick={() => setRange("full")}
        >
          Full
        </button>
      </div>

      <div className="mb-1 font-mono text-[11.5px] tracking-[0.06em] text-faint uppercase">
        Bit depth
      </div>
      <div className={seg + " mb-2"} role="group" aria-label="Bit depth">
        {(Object.keys(WAV_FORMATS) as WavFormat[]).map((f) => (
          <button
            key={f}
            type="button"
            className={format === f ? segOn : segOff}
            disabled={busy}
            title={WAV_FORMATS[f].title}
            onClick={() => setFormat(f)}
          >
            {WAV_FORMATS[f].label}
          </button>
        ))}
      </div>
      <label
        className={
          "mb-3 flex items-center gap-2 font-mono text-[12px] " +
          (format === "float32" ? "text-faint/50" : "text-dim")
        }
        title="TPDF dither: turns rounding into a constant, signal-independent noise floor"
      >
        <input
          type="checkbox"
          checked={format !== "float32" && dither}
          disabled={busy || format === "float32"}
          onChange={(e) => setDither(e.target.checked)}
        />
        Dither (TPDF){format === "float32" ? " — not needed for float" : ""}
      </label>

      {report && <BounceReportView report={report} />}

      {err && (
        <p className="mb-2 font-mono text-[12.5px] text-[#e98c79]" role="alert">
          {err}
        </p>
      )}
      {note && (
        <p className="mb-2 font-mono text-[12.5px] text-dim" role="status">
          {note}
        </p>
      )}

      <div className="flex justify-end gap-2">
        <button
          type="button"
          className={
            ctl +
            (busy
              ? "border-[#e0654f] text-[#e98c79] hover:bg-[color-mix(in_srgb,#e0654f_14%,transparent)]"
              : "border-line2 text-faint hover:text-dim")
          }
          onClick={busy ? () => engine.cancelBounce() : onClose}
        >
          {busy ? "Cancel bounce" : report ? "Done" : "Cancel"}
        </button>
        <button
          type="button"
          className={ctl + "border-accent text-accent"}
          disabled={busy}
          onClick={() => void bounce()}
        >
          {busy
            ? tp.bouncePhase === "writing"
              ? "Writing WAV…"
              : `Rendering… ${Math.round(tp.bounceProgress * 100)}%`
            : report
              ? "Bounce again"
              : "Bounce"}
        </button>
      </div>
    </div>
  );
}

const fmtDb = (v: number, unit: string) =>
  Number.isFinite(v) ? `${v.toFixed(1)} ${unit}` : `−∞ ${unit}`;

/** What the export stage measured — BS.1770-4 / EBU R128 (Rust, `ain-export`). */
function BounceReportView({ report: r }: { report: BounceReport }) {
  const rows: [string, string, string][] = [
    ["Integrated", fmtDb(r.integrated, "LUFS"), "Programme loudness, gated (BS.1770-4)"],
    ["Range", `${r.lra.toFixed(1)} LU`, "Loudness Range (EBU Tech 3342)"],
    ["Max short-term", fmtDb(r.maxShortTerm, "LUFS"), "Loudest 3 s"],
    ["True peak", fmtDb(r.truePeak, "dBTP"), "4× oversampled — inter-sample peaks included"],
  ];
  return (
    <div className="mb-3 rounded-sm border border-line2 px-2.5 py-2" role="status">
      <div className="mb-1 font-mono text-[11.5px] tracking-[0.06em] text-faint uppercase">
        Written · {WAV_FORMATS[r.format].label}
        {r.dither ? " · dithered" : ""}
      </div>
      {rows.map(([k, v, title]) => (
        <div key={k} className="flex justify-between font-mono text-[12.5px]" title={title}>
          <span className="text-faint">{k}</span>
          <span className="text-daw-text tabular-nums">{v}</span>
        </div>
      ))}
      {r.clipped > 0 && (
        <p className="mt-1.5 font-mono text-[12px] leading-snug text-[#e98c79]">
          {r.clipped.toLocaleString()} samples clipped at full scale — lower the master,
          or bounce 32-bit float to keep the overs.
        </p>
      )}
      {r.clipped === 0 && r.truePeak > 0 && (
        <p className="mt-1.5 font-mono text-[12px] leading-snug text-dim">
          True peak above 0 dBTP: a lossy encode or a DAC may clip it.
        </p>
      )}
    </div>
  );
}
