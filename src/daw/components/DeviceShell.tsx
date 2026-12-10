import type { ReactNode } from "react";

// A device panel in the FX rack: power dot + name header, body for controls.
export function DeviceShell({
  name,
  on,
  onToggle,
  children,
  headerExtra,
  footer,
  wide,
}: {
  name: string;
  on: boolean;
  onToggle: (v: boolean) => void;
  children: ReactNode;
  /** Chips / toggles in the header row (e.g. viz assistant). */
  headerExtra?: ReactNode;
  /** Optional assistant strip under the knobs (heatmap / RTA). */
  footer?: ReactNode;
  /** Wider panel when a viz assistant is open. */
  wide?: boolean;
}) {
  return (
    <div
      className={
        "rounded-sm border bg-panel2 transition-[opacity,border-color] duration-150 [overflow-anchor:none] " +
        (wide ? "min-w-88" : "min-w-42") +
        " " +
        (on ? "border-line2 opacity-100" : "border-line opacity-[0.78]")
      }
    >
      <div className="flex items-center gap-2.5 border-b border-line px-3 py-2.25 pr-20">
        <button
          className="flex size-5 items-center justify-center rounded-full border border-line2"
          onClick={() => onToggle(!on)}
          aria-label={"toggle " + name}
        >
          <span
            className={
              "size-2 rounded-full transition-[background,box-shadow] duration-150 " +
              (on ? "bg-accent shadow-[0_0_6px_var(--accent)]" : "bg-faint")
            }
          />
        </button>
        <span
          className={
            "font-mono text-[13px] tracking-widest " +
            (on ? "text-daw-text" : "text-dim")
          }
        >
          {name}
        </span>
        {headerExtra}
      </div>
      <div className="flex flex-wrap justify-center gap-3 px-3 py-4">{children}</div>
      {footer ? <div className="border-t border-line px-2.5 pb-2.5 pt-2">{footer}</div> : null}
    </div>
  );
}
