#!/usr/bin/env node
/**
 * Renders every ```mermaid block in the repo's markdown with the real Mermaid
 * library in headless Chromium and fails on any parse/render error — a broken
 * diagram shows up on GitHub as an error box instead of the state machine.
 *
 *   node scripts/docs-mermaid.check.mjs            # all tracked *.md outside node_modules
 *   CHROME=/path/to/chrome node scripts/docs-mermaid.check.mjs
 *
 * Mermaid labels: avoid `;` (statement separator), `{}` and extra `:` in transition text.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createRequire } from "node:module";
import { chromium } from "playwright";

const root = process.cwd();
const skip = new Set(["node_modules", "build", "dist", ".git", ".tmp_centinel", "target"]);
const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (skip.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (name.endsWith(".md")) files.push(p);
  }
})(root);

const diagrams = [];
for (const f of files)
  for (const m of readFileSync(f, "utf8").matchAll(/```mermaid\n([\s\S]*?)```/g))
    diagrams.push({ file: relative(root, f), src: m[1] });

const lib = readFileSync(createRequire(import.meta.url).resolve("mermaid/dist/mermaid.min.js"), "utf8");
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ["--no-sandbox"],
});
const page = await browser.newPage();
await page.setContent("<!doctype html><html><body></body></html>");
await page.addScriptTag({ content: lib });
const errors = await page.evaluate(async (srcs) => {
  mermaid.initialize({ startOnLoad: false });
  const out = [];
  for (let i = 0; i < srcs.length; i++) {
    try {
      await mermaid.render("d" + i, srcs[i]);
      out.push(null);
    } catch (e) {
      out.push(String(e?.message || e).split("\n").slice(0, 3).join(" | "));
    }
  }
  return out;
}, diagrams.map((d) => d.src));
await browser.close();

const bad = diagrams.map((d, i) => ({ ...d, err: errors[i] })).filter((d) => d.err);
for (const d of bad) console.error(`${d.file}: ${d.err}\n  starts: ${d.src.split("\n").slice(0, 2).join(" ⏎ ")}`);
console.log(`${diagrams.length} mermaid diagrams in ${new Set(diagrams.map((d) => d.file)).size} files, ${bad.length} broken`);
if (bad.length) process.exit(1);
console.log("docs-mermaid check: ok");
