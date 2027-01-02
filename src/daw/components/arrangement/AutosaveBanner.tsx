// ── Autosave failure banner (audit R4) ──
// Persistent while the arrangement can't be saved to browser storage. A failed
// save used to be silent; now the user sees it and has two ways out: retry, or
// save a .ain file to disk (the FileMenu "save as" command).

import { engine } from "../../engine";
import { useSaveState } from "../../hooks/useSession";

export function AutosaveBanner() {
  const save = useSaveState();
  if (save.status !== "failed") return null;
  return (
    <div
      className="flex items-start gap-2 rounded-sm border border-red-500/60 bg-[color-mix(in_srgb,#ef4444_10%,#0e0e12)] px-2.5 py-1.5 font-mono text-[12.5px] leading-snug text-dim"
      role="alert"
    >
      <span className="min-w-0 flex-1">
        Autosave failed{save.error ? ` (${save.error})` : ""}: changes
        aren't being saved in this browser.
      </span>
      <button
        type="button"
        className="shrink-0 text-faint transition-colors hover:text-accent"
        onClick={() => engine.retrySave()}
      >
        retry
      </button>
      <button
        type="button"
        className="shrink-0 text-faint transition-colors hover:text-accent"
        onClick={() =>
          window.dispatchEvent(new CustomEvent("ain-file-cmd", { detail: "saveAs" }))
        }
      >
        save .ain
      </button>
    </div>
  );
}
