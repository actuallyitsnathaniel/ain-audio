#!/usr/bin/env node
/**
 * Headless Centinel bounce — OfflineAudioContext + the Rust/WASM device via Playwright.
 *
 * Requires Vite dev (or preview) serving the worklet. Default: http://127.0.0.1:3000
 *
 *   node scripts/centinel-render.mjs \
 *     --dry=/path/dry.wav --out=.tmp_centinel/render.wav [--base=http://127.0.0.1:3000]
 *
 * Pop preset is the default (matches FxChainRack "pop" chip). Override with --preset=nat|soft
 * or individual --speed=50 --humanize=0.18 etc.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { chromium } from "playwright";
import { isInsideTmp, pruneTmp } from "./centinel-tmp.mjs";

// Pro 11 units (Dec 2026): tracking 1–100 (50 default), vibrato ±12, flex 0–100.
const PRESETS = {
  pop: {
    speed: 20,
    flex: 0,
    humanize: 0.18,
    vibrato: 0,
    amount: 1,
    // Patent cycle-splice + LPC formant preserve (not PSOLA).
    preserve: 0.85,
    tracking: 50,
    mix: 1,
    transpose: 0,
    key: 9,
    scale: "major",
    inputType: "altoTenor",
  },
  nat: {
    speed: 55,
    flex: 18,
    humanize: 0.3,
    vibrato: 0,
    amount: 0.85,
    preserve: 0.35,
    tracking: 84,
    mix: 1,
    transpose: 0,
    key: 9,
    scale: "major",
    inputType: "altoTenor",
  },
  soft: {
    speed: 120,
    flex: 0,
    humanize: 0.35,
    vibrato: 1.8,
    amount: 1,
    preserve: 1,
    tracking: 50,
    mix: 1,
    transpose: 0,
    key: 9,
    scale: "major",
    inputType: "altoTenor",
  },
};

function parseArgs(argv) {
  const out = {
    dry: null,
    out: resolve(".tmp_centinel/render.wav"),
    base: process.env.CENTINEL_BASE || "http://localhost:3000",
    preset: "pop",
    params: {},
  };
  for (const a of argv) {
    if (a.startsWith("--dry=")) out.dry = resolve(a.slice(6));
    else if (a.startsWith("--out=")) out.out = resolve(a.slice(6));
    else if (a.startsWith("--base=")) out.base = a.slice(7);
    else if (a.startsWith("--preset=")) out.preset = a.slice(9);
    else if (a.startsWith("--speed=")) out.params.speed = Number(a.slice(8));
    else if (a.startsWith("--humanize="))
      out.params.humanize = Number(a.slice(11));
    else if (a.startsWith("--preserve="))
      out.params.preserve = Number(a.slice(11));
    else if (a.startsWith("--formant="))
      out.params.formant = Number(a.slice(10)); // formant shift, semitones
    else if (a.startsWith("--key=")) out.params.key = Number(a.slice(6));
    else if (a.startsWith("--tracking="))
      out.params.tracking = Number(a.slice(11));
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dryPath =
    args.dry ||
    process.env.CENTINEL_DRY ||
    resolve(process.env.HOME || "", "Downloads/dry.wav");
  const params = { ...PRESETS[args.preset] || PRESETS.pop, ...args.params };

  const dryBytes = readFileSync(dryPath);
  const dryB64 = dryBytes.toString("base64");

  // Probe base
  try {
    const r = await fetch(args.base, { signal: AbortSignal.timeout(2000) });
    if (!r.ok && r.status !== 404) {
      /* vite may 404 / — still fine if worklet serves */
    }
  } catch {
    console.error(
      `Dev server not reachable at ${args.base}. Start \`npm run dev\` first.`,
    );
    process.exit(1);
  }

  const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
  });
  const page = await browser.newPage();
  // Same origin as Vite so addModule can load the worklet source.
  await page.goto(args.base, { waitUntil: "domcontentloaded", timeout: 30000 });

  const result = await page.evaluate(
    async ({ dryB64, params }) => {
      const bin = Uint8Array.from(atob(dryB64), (c) => c.charCodeAt(0));
      const probe = new AudioContext();
      const decoded = await probe.decodeAudioData(bin.buffer.slice(0));
      const sr = decoded.sampleRate;
      await probe.close();

      // Centinel latency N/2 = 1024; pad so the tail isn't clipped.
      const pad = 2048;
      const frames = decoded.length + pad;
      const off = new OfflineAudioContext(2, frames, sr);
      // the app's own loader: ain_dsp.wasm + the device shim (the JS processor is retired)
      const dw = await import(`/src/daw/dsp-wasm.ts?t=${Date.now()}`);
      if (!(await dw.ensureWasmDsp(off))) throw new Error("ain_dsp.wasm failed to load");
      const wasm = dw.wasmProcessorFor("centinel", off);

      const node = new AudioWorkletNode(off, wasm.name, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        processorOptions: {
          on: true,
          key: params.key,
          scale: params.scale,
          customPcs: [0, 2, 4, 5, 7, 9, 11],
          inputType: params.inputType,
          ...wasm.processorOptions,
        },
      });
      let build = null;
      node.port.onmessage = (ev) => {
        if (ev.data?.type === "build") build = ev.data.build;
      };

      const t0 = off.currentTime;
      const set = (name, v) =>
        node.parameters.get(name)?.setValueAtTime(v, t0);
      set("mix", params.mix);
      set("amount", params.amount);
      set("speed", params.speed);
      set("flex", params.flex);
      set("humanize", params.humanize);
      set("vibrato", params.vibrato);
      set("tracking", params.tracking);
      set("preserve", params.preserve);
      set("formant", params.formant ?? 0);
      set("transpose", params.transpose);
      // Mirror config on the port too (live UI path); options cover quantum 0.
      node.port.postMessage({
        type: "config",
        on: true,
        key: params.key,
        scale: params.scale,
        customPcs: [0, 2, 4, 5, 7, 9, 11],
        midiFollow: false,
        inputType: params.inputType,
        viz: false,
      });

      const src = off.createBufferSource();
      src.buffer = decoded;
      src.connect(node);
      node.connect(off.destination);
      src.start(0);

      const rendered = await off.startRendering();
      const left = Array.from(rendered.getChannelData(0));
      const right =
        rendered.numberOfChannels > 1
          ? Array.from(rendered.getChannelData(1))
          : left;
      return {
        left,
        right,
        sampleRate: sr,
        build,
        frames: rendered.length,
      };
    },
    { dryB64, params },
  );

  await browser.close();

  writeWavStereo(args.out, result.left, result.right, result.sampleRate);
  if (isInsideTmp(args.out)) {
    pruneTmp([args.out]);
  }
  console.log(
    JSON.stringify(
      {
        out: args.out,
        build: result.build,
        sampleRate: result.sampleRate,
        frames: result.frames,
        preset: args.preset,
        params,
        dry: dryPath,
      },
      null,
      2,
    ),
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
