#!/usr/bin/env node
/**
 * Production-build guard: every AudioWorklet processor in src/daw/worklets/ (and every
 * .wasm in src/daw/dsp/) must be emitted to build/assets/ with a content hash AND be
 * referenced by the bundled JS.
 *
 * Why: Vite only emits a `new URL("./x.js", import.meta.url)` asset when that literal
 * pattern appears at the call site. From Aug to Dec 2026 the worklet URLs were built from
 * a string parameter instead; dev worked, the build passed, and production shipped with
 * no worklet files: every custom device silently passed audio through.
 *
 *   npm run build && npm run check:build-assets
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";

const ASSETS = "build/assets";
if (!existsSync(ASSETS)) {
  console.error(`FAIL: ${ASSETS} not found — run npm run build first`);
  process.exit(1);
}
const emitted = readdirSync(ASSETS);
const bundle = emitted
  .filter((f) => f.endsWith(".js"))
  .map((f) => readFileSync(join(ASSETS, f), "utf8"))
  .join("\n");

const sources = [
  ...readdirSync("src/daw/worklets").filter((f) => f.endsWith(".js")).map((f) => `src/daw/worklets/${f}`),
  ...(existsSync("src/daw/dsp") ? readdirSync("src/daw/dsp").filter((f) => f.endsWith(".wasm")).map((f) => `src/daw/dsp/${f}`) : []),
];

const fails = [];
for (const src of sources) {
  const ext = extname(src);
  const stem = basename(src, ext);
  const re = new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-[A-Za-z0-9_-]{6,}\\${ext}$`);
  const out = emitted.find((f) => re.test(f));
  if (!out) fails.push(`${src}: not emitted to ${ASSETS}/ (call site must be new URL("…", import.meta.url) literally)`);
  else if (!bundle.includes(out)) fails.push(`${src}: emitted as ${out} but no bundled JS references it`);
  else console.log(`ok  ${src} → assets/${out}`);
}
if (fails.length) {
  console.error("FAIL\n  " + fails.join("\n  "));
  process.exit(1);
}
console.log(`build-assets check: ok (${sources.length} files)`);
