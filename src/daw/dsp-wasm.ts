/**
 * Rust/WASM DSP: the single compiled module behind every custom device (refactor plan 1.2, 2.6).
 *
 * cliplim, speccomp, impartialer and centinel run only as Rust (`dsp/`, ADR-0003: precision
 * over parity). The JS processors they replaced were retired in plan 2.6, and with them the
 * `?dsp=js|wasm` switch.
 *
 * `ain_dsp.wasm` is compiled once on the main thread and the same `WebAssembly.Module` is
 * handed to every device node (`processorOptions.module`); each worklet processor makes its
 * own instance. If it can't load (no WebAssembly, fetch/compile error), the devices **pass
 * audio through untouched** and `dspStatus().failed` turns on, so the UI can say so
 * (`DspUnavailableBanner`) — never silence, never a silent bypass.
 */

/** Devices that live in ain_dsp.wasm, and their worklet processor names. */
export const WASM_PROCESSORS = {
  cliplim: "ain-cliplim-wasm",
  speccomp: "ain-speccomp-wasm",
  impartialer: "ain-impartialer-wasm",
  centinel: "ain-centinel-wasm",
} as const;
export type WasmDevice = keyof typeof WASM_PROCESSORS;

/** Retired `?dsp=` override, cleared from old profiles on first load. */
const LEGACY_LS_KEY = "ain-dsp";
try {
  localStorage.removeItem(LEGACY_LS_KEY);
} catch {
  /* no localStorage (tests, privacy mode) */
}

let compiled: WebAssembly.Module | null = null;
let loading: Promise<WebAssembly.Module | null> | null = null;
/** Why the DSP is unavailable, once loading has failed (null while fine or untried). */
let failure: string | null = null;
/** Count of device nodes built on WASM this page load (tests assert the path was taken). */
let wasmNodesBuilt = 0;
const listeners = new Set<() => void>();

// Both URLs are written as literal `new URL("…", import.meta.url)` so Vite emits the files
// (hashed) into the production build; a URL built from a variable is silently dropped.
const WASM_URL = new URL("./dsp/ain_dsp.wasm", import.meta.url);
const SHIM_URL = new URL("./worklets/wasm-device-processor.js", import.meta.url);
// Dev: AudioWorklet modules cache across reloads; bust once per page load (as engine.ts does).
if (import.meta.env.DEV) SHIM_URL.searchParams.set("v", String(Date.now()));

function fail(why: string) {
  if (failure) return;
  failure = why;
  console.error(`[ain] Rust/WASM DSP unavailable: ${why} — custom devices pass audio through`);
  for (const fn of listeners) fn();
}

/** Compile ain_dsp.wasm once. Resolves null (and records the failure) if it can't. */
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
      if (failure) {
        // a retry succeeded: clear the notice
        failure = null;
        for (const fn of listeners) fn();
      }
      return m;
    } catch (e) {
      loading = null;
      fail(`couldn't load ain_dsp.wasm (${String(e)})`);
      return null;
    }
  })();
  return loading;
}

/**
 * Compile the module (once per page) and register the device shim in `ctx`'s worklet scope
 * (once per context). Resolves false on any failure. Never throws.
 */
const shimReady = new WeakMap<BaseAudioContext, Promise<boolean>>();
/** Contexts whose worklet scope has the shim registered (the module is page-wide, the shim isn't). */
const shimContexts = new WeakSet<BaseAudioContext>();
export async function ensureWasmDsp(ctx: BaseAudioContext): Promise<boolean> {
  let p = shimReady.get(ctx);
  if (!p) {
    p = (async () => {
      if (!(await loadDspModule())) return false;
      try {
        await ctx.audioWorklet.addModule(SHIM_URL.href);
        return true;
      } catch (e) {
        fail(`the worklet shim failed to load (${String(e)})`);
        return false;
      }
    })();
    shimReady.set(ctx, p);
  }
  const ok = await p;
  if (ok) shimContexts.add(ctx);
  return ok;
}

/**
 * Processor name + options for a device, when the module is compiled and the shim is registered
 * in `ctx`; else null — the caller passes audio through. A context that never ran
 * `ensureWasmDsp` (an ad-hoc OfflineAudioContext) gets null: the processor isn't registered
 * there, and constructing it would throw.
 */
export function wasmProcessorFor(
  device: WasmDevice,
  ctx: BaseAudioContext,
): { name: string; processorOptions: { module: WebAssembly.Module } } | null {
  if (!compiled || !shimContexts.has(ctx)) return null;
  wasmNodesBuilt++;
  return { name: WASM_PROCESSORS[device], processorOptions: { module: compiled } };
}

/** True when the Rust processors are registered on `ctx` (no node is built). */
export function wasmRegistered(ctx: BaseAudioContext): boolean {
  return !!compiled && shimContexts.has(ctx);
}

/** Load state, for the UI notice and the checks. */
export function dspStatus() {
  return { loaded: !!compiled, failed: failure !== null, failure, wasmNodesBuilt };
}

/** Subscribe to load-state changes (useSyncExternalStore-shaped). */
export function onDspStatus(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
