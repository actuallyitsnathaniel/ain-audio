// ── Custom-DSP failure notice (plan 2.6) ──
// cliplim, speccomp, impartialer and centinel run only as Rust/WASM. If ain_dsp.wasm can't
// load, they pass audio through untouched; this says so (top of the studio, beside the autosave
// warning) instead of letting them look broken.

import { useSyncExternalStore } from "react";
import { dspStatus, onDspStatus } from "../dsp-wasm";

const failedNow = () => dspStatus().failed;

export function DspUnavailableBanner() {
  const failed = useSyncExternalStore(onDspStatus, failedNow, () => false);
  if (!failed) return null;
  return (
    <div
      className="rounded-sm border border-red-500/60 bg-[color-mix(in_srgb,#ef4444_10%,#0e0e12)] px-2.5 py-1.5 font-mono text-[12.5px] leading-snug text-dim"
      role="alert"
    >
      The effects engine couldn't load in this browser (WebAssembly), so cliplim, speccomp,
      impartialer and centinel are passing audio through untouched. Reload, or try a current
      Chrome, Firefox or Safari.
    </div>
  );
}
