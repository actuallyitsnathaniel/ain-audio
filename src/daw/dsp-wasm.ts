/**
 * Rust/WASM DSP: implementation flag + the single compiled module (refactor plan 1.2, 1.6).
 *
 * `?dsp=wasm` (or `?dsp=js`) picks the implementation for ported devices and is remembered
 * in localStorage (`ain-dsp`), so it survives navigation and works in production. Default
 * is **js** until the port is signed off (plan Phase 1 exit gate). Read once per page load:
 * devices already in the graph keep the implementation they were built with.
 *
 * `ain_dsp.wasm` is compiled once on the main thread and the same `WebAssembly.Module` is
 * handed to every device node (`processorOptions.module`); each worklet processor makes its
 * own instance. If anything fails (old browser, fetch/compile error), ported devices fall
 * back to their JS processors — never to silence.
 */

export type DspImpl = "js" | "wasm";

/** Devices that have a Rust port in ain_dsp.wasm, and their worklet processor names. */
export const WASM_PROCESSORS = { cliplim: "ain-cliplim-wasm" } as const;
export type WasmDevice = keyof typeof WASM_PROCESSORS;

const LS_KEY = "ain-dsp";
let impl: DspImpl | null = null;
let compiled: WebAssembly.Module | null = null;
let loading: Promise<WebAssembly.Module | null> | null = null;
let warned = false;
/** Count of device nodes built on WASM this page load (tests assert the path was taken). */
let wasmNodesBuilt = 0;

function parse(v: string | null | undefined): DspImpl | null {
  return v === "js" || v === "wasm" ? v : null;
}

export function dspImpl(): DspImpl {
  if (impl) return impl;
  let chosen: DspImpl = "js";
  try {
    const fromUrl = parse(new URLSearchParams(location.search).get("dsp"));
    if (fromUrl) {
      localStorage.setItem(LS_KEY, fromUrl);
      chosen = fromUrl;
    } else {
      chosen = parse(localStorage.getItem(LS_KEY)) ?? "js";
    }
  } catch {
    /* no location/localStorage (tests, privacy mode): default */
  }
  impl = chosen;
  return impl;
}

/** Test/dev override. Affects devices built after the call. */
export function setDspImpl(v: DspImpl): void {
  impl = v;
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
export async function ensureWasmDsp(ctx: BaseAudioContext): Promise<boolean> {
  if (dspImpl() !== "wasm") return false;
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
  if (!ok) setDspImpl("js");
  return ok;
}

function warnFallback(why: string) {
  if (warned) return;
  warned = true;
  console.warn(`[ain] dsp=wasm requested but ${why} — using the JS processors`);
}

/**
 * Processor name + options for a ported device when WASM is selected and loaded,
 * else null (build the JS processor). Call when constructing the node.
 */
export function wasmProcessorFor(
  device: WasmDevice,
): { name: string; processorOptions: { module: WebAssembly.Module } } | null {
  if (dspImpl() !== "wasm") return null;
  if (!compiled) {
    warnFallback("the module isn't loaded yet");
    return null;
  }
  wasmNodesBuilt++;
  return { name: WASM_PROCESSORS[device], processorOptions: { module: compiled } };
}

export function dspWasmStats() {
  return { impl: dspImpl(), loaded: !!compiled, wasmNodesBuilt };
}
