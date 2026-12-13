/**
 * Rust/WASM DSP: implementation flag + the single compiled module (refactor plan 1.2, 1.6).
 *
 * Each ported device has a **default** implementation (`DEFAULT_IMPL`): a port flips to
 * "wasm" only after `dsp:null` passes and an ear A/B signs it off, so a port still in
 * progress can ship without being used.
 *
 * `?dsp=wasm` / `?dsp=js` overrides every ported device (for A/B and debugging) and is
 * remembered in localStorage (`ain-dsp`) so it survives navigation; `?dsp=auto` clears it back
 * to the per-device defaults. Read once per page load: devices already in the graph keep the
 * implementation they were built with.
 *
 * `ain_dsp.wasm` is compiled once on the main thread and the same `WebAssembly.Module` is
 * handed to every device node (`processorOptions.module`); each worklet processor makes its
 * own instance. If anything fails (old browser, fetch/compile error), ported devices fall
 * back to their JS processors — never to silence.
 */

export type DspImpl = "js" | "wasm";

/** Devices that have a Rust port in ain_dsp.wasm, and their worklet processor names. */
export const WASM_PROCESSORS = {
  cliplim: "ain-cliplim-wasm",
  speccomp: "ain-speccomp-wasm",
  impartialer: "ain-impartialer-wasm",
  centinel: "ain-centinel-wasm",
} as const;
export type WasmDevice = keyof typeof WASM_PROCESSORS;

/**
 * Implementation each ported device uses when nothing overrides it. All of them are the Rust
 * reference implementations (ADR-0003: precision over parity); the JS processors are fallbacks.
 * cliplim, speccomp: since 2026-12-12. impartialer: redesigned in Rust (peak-locked phase
 * vocoder), not a port. centinel: a faithful port first (bit-exact to the JS on identical math,
 * scripts/centinel-lockstep.mjs); its refinements follow.
 */
export const DEFAULT_IMPL: Record<WasmDevice, DspImpl> = {
  cliplim: "wasm",
  speccomp: "wasm",
  impartialer: "wasm",
  centinel: "wasm",
};

const LS_KEY = "ain-dsp";
/** undefined = not read yet; null = no override (per-device defaults). */
let override: DspImpl | null | undefined;
/** Set when loading failed: every device uses JS for the rest of the page. */
let failed = false;
let compiled: WebAssembly.Module | null = null;
let loading: Promise<WebAssembly.Module | null> | null = null;
let warned = false;
/** Count of device nodes built on WASM this page load (tests assert the path was taken). */
let wasmNodesBuilt = 0;

function parse(v: string | null | undefined): DspImpl | null {
  return v === "js" || v === "wasm" ? v : null;
}

/** The page-wide override (`?dsp=` / localStorage), or null when per-device defaults apply. */
export function dspOverride(): DspImpl | null {
  if (override !== undefined) return override;
  let chosen: DspImpl | null = null;
  try {
    const q = new URLSearchParams(location.search).get("dsp");
    const fromUrl = parse(q);
    if (fromUrl) {
      localStorage.setItem(LS_KEY, fromUrl);
      chosen = fromUrl;
    } else if (q === "auto") {
      localStorage.removeItem(LS_KEY);
    } else {
      chosen = parse(localStorage.getItem(LS_KEY));
    }
  } catch {
    /* no location/localStorage (tests, privacy mode): defaults */
  }
  override = chosen;
  return override;
}

/** Implementation a ported device gets when it's built now. */
export function implFor(device: WasmDevice): DspImpl {
  if (failed) return "js";
  return dspOverride() ?? DEFAULT_IMPL[device];
}

/** Whether any ported device would use WASM (→ load the module + shim). */
function wantsWasm(): boolean {
  if (failed) return false;
  const o = dspOverride();
  return o ? o === "wasm" : Object.values(DEFAULT_IMPL).includes("wasm");
}

/** Test/dev override for every ported device (null → defaults). Affects devices built after. */
export function setDspImpl(v: DspImpl | null): void {
  override = v;
  failed = false;
}

// Both URLs are written as literal `new URL("…", import.meta.url)` so Vite emits the files
// (hashed) into the production build; a URL built from a variable is silently dropped.
const WASM_URL = new URL("./dsp/ain_dsp.wasm", import.meta.url);
const SHIM_URL = new URL("./worklets/wasm-device-processor.js", import.meta.url);
// Dev: AudioWorklet modules cache across reloads; bust once per page load (as engine.ts does).
if (import.meta.env.DEV) SHIM_URL.searchParams.set("v", String(Date.now()));

/** Compile ain_dsp.wasm once. Resolves null (and warns once) if it can't. */
export function loadDspModule(): Promise<WebAssembly.Module | null> {
  if (compiled) return Promise.resolve(compiled);
  if (loading) return loading;
  loading = (async () => {
    try {
      let m: WebAssembly.Module;
      try {
        m = await WebAssembly.compileStreaming(fetch(WASM_URL));
      } catch {
        // compileStreaming needs Content-Type: application/wasm; fall back to bytes
        const res = await fetch(WASM_URL);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        m = await WebAssembly.compile(await res.arrayBuffer());
      }
      compiled = m;
      return m;
    } catch (e) {
      loading = null;
      warnFallback(`couldn't load ain_dsp.wasm (${String(e)})`);
      return null;
    }
  })();
  return loading;
}

/**
 * When WASM is selected: compile the module (once) and register the device shim in `ctx`'s
 * worklet scope (once per context). On any failure, switch this page to JS for good, so
 * devices built afterwards use their JS processors. Never throws.
 */
const shimReady = new WeakMap<BaseAudioContext, Promise<boolean>>();
/** Contexts whose worklet scope has the shim registered (the module is page-wide, the shim isn't). */
const shimContexts = new WeakSet<BaseAudioContext>();
export async function ensureWasmDsp(ctx: BaseAudioContext): Promise<boolean> {
  if (!wantsWasm()) return false;
  let p = shimReady.get(ctx);
  if (!p) {
    p = (async () => {
      if (!(await loadDspModule())) return false;
      try {
        await ctx.audioWorklet.addModule(SHIM_URL.href);
        return true;
      } catch (e) {
        warnFallback(`the worklet shim failed to load (${String(e)})`);
        return false;
      }
    })();
    shimReady.set(ctx, p);
  }
  const ok = await p;
  if (ok) shimContexts.add(ctx);
  else failed = true;
  return ok;
}

function warnFallback(why: string) {
  if (warned) return;
  warned = true;
  console.warn(`[ain] Rust/WASM DSP unavailable: ${why} — using the JS processors`);
}

/**
 * Processor name + options for a ported device when WASM is selected, compiled, and the shim
 * is registered in `ctx`; else null (build the JS processor). Call when constructing the node.
 * A context that never ran `ensureWasmDsp` (e.g. an ad-hoc OfflineAudioContext) gets JS: the
 * WASM processor name isn't registered there, and constructing it would throw → passthrough.
 */
export function wasmProcessorFor(
  device: WasmDevice,
  ctx: BaseAudioContext,
): { name: string; processorOptions: { module: WebAssembly.Module } } | null {
  if (implFor(device) !== "wasm") return null;
  if (!compiled || !shimContexts.has(ctx)) {
    if (!compiled) warnFallback("the module isn't loaded yet");
    return null;
  }
  wasmNodesBuilt++;
  return { name: WASM_PROCESSORS[device], processorOptions: { module: compiled } };
}

export function dspWasmStats() {
  const impl = Object.fromEntries(
    (Object.keys(WASM_PROCESSORS) as WasmDevice[]).map((d) => [d, implFor(d)]),
  ) as Record<WasmDevice, DspImpl>;
  return { override: dspOverride(), impl, loaded: !!compiled, failed, wasmNodesBuilt };
}
