#!/usr/bin/env node
/**
 * Build dsp/ → src/daw/dsp/ain_dsp.wasm (refactor plan Phase 1.1).
 *
 *   npm run dsp:build            cargo build (wasm32, release, +simd128) → wasm-opt -O3 → copy
 *   npm run dsp:build -- --check rebuild into a temp file and fail if it differs from the
 *                                committed one (CI: the committed binary must match the source)
 *
 * The .wasm is committed so Vercel needs no Rust toolchain. It's reproducible because the
 * toolchain is pinned (dsp/rust-toolchain.toml), wasm-opt is pinned (package.json, exact),
 * and the source paths rustc embeds are relative to dsp/.
 *
 * Vite picks the committed file up via `new URL("./dsp/ain_dsp.wasm", import.meta.url)`
 * in src/daw/dsp-wasm.ts and emits it to build/assets with a content hash.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const check = process.argv.includes("--check");
const root = resolve(".");
const dsp = join(root, "dsp");
const out = join(root, "src/daw/dsp/ain_dsp.wasm");
const raw = join(dsp, "target/wasm32-unknown-unknown/release/ain_dsp.wasm");
const target = check ? join(tmpdir(), `ain_dsp.check.${process.pid}.wasm`) : out;
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex").slice(0, 16);
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: "inherit" });

const WASM_FEATURES = [
  "bulk-memory", "bulk-memory-opt", "multivalue", "mutable-globals",
  "nontrapping-float-to-int", "reference-types", "sign-ext", "simd",
];

const cargoHome = process.env.CARGO_HOME || join(process.env.HOME || "", ".cargo");
// Arrays given with --config are appended to dsp/.cargo/config.toml's rustflags.
// Remap machine-specific paths so panic-location strings are identical everywhere.
const remap = [`${dsp}=.`, `${cargoHome}=/cargo`].flatMap((m) => ["--remap-path-prefix", m]);
run(
  "cargo",
  [
    "build",
    "--release",
    "--locked",
    "--target",
    "wasm32-unknown-unknown",
    "-p",
    "ain-dsp-wasm",
    "--config",
    `target.wasm32-unknown-unknown.rustflags=${JSON.stringify(remap)}`,
  ],
  dsp,
);

mkdirSync(join(root, "src/daw/dsp"), { recursive: true });
run(
  join(root, "node_modules/.bin/wasm-opt"),
  // Exactly rustc's wasm32-unknown-unknown default features (1.82+) plus simd128 from
  // dsp/.cargo/config.toml — never --all-features, so wasm-opt can't emit anything a
  // browser we support lacks. All of these: Chrome 91+, Firefox 89+, Safari 16.4+.
  [raw, "-O3", "--mvp-features", ...WASM_FEATURES.map((f) => `--enable-${f}`),
    "--strip-debug", "--strip-producers", "-o", target],
  root,
);

const bytes = readFileSync(target).length;
if (check) {
  if (!existsSync(out)) {
    console.error(`FAIL: ${out} is not committed — run npm run dsp:build`);
    process.exit(1);
  }
  const [a, b] = [sha(out), sha(target)];
  rmSync(target);
  if (a !== b) {
    console.error(`FAIL: committed ain_dsp.wasm (${a}) ≠ fresh build (${b}).`);
    console.error("Run `npm run dsp:build` and commit src/daw/dsp/ain_dsp.wasm with the Rust change.");
    process.exit(1);
  }
  console.log(`dsp-build check: ok (${a}, ${bytes} bytes)`);
} else {
  console.log(`wrote ${out} (${bytes} bytes, sha256 ${sha(out)})`);
}
