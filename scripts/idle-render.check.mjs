#!/usr/bin/env node
/**
 * Idle render check (01-AUDIT P8) — the real studio in Chromium.
 *
 * The stopped studio used to keep rendering every frame: meters and readouts rewrote their text
 * and styles 60x/s whether or not anything changed, and the full-screen background canvas
 * repainted its slow ambient drift at 60 fps.
 *
 *   A) stopped, 16 tracks, untouched: (almost) no DOM mutations — only the 4 Hz CPU and 1 Hz
 *      memory readouts may change
 *   B) stopped: the background canvas repaints at the ambient rate (~15/s), not every frame
 *   C) playing: the bar.beat readout still updates every few frames
 *   D) a note through a track: its fader meter still moves, and settles back to silence
 *
 *   npm run dev   # then:
 *   node scripts/idle-render.check.mjs [--base=http://127.0.0.1:3000]
 */
import { chromium } from "playwright";

const arg = process.argv.find((a) => a.startsWith("--base="));
const base = arg ? arg.slice(7) : "http://127.0.0.1:3000";
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ["--autoplay-policy=no-user-gesture-required", "--no-sandbox"],
});
let fails = 0;
const ok = (c, m) => {
  console.log((c ? "ok:   " : "FAIL: ") + m);
  if (!c) fails++;
};
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(base + "/studio", { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => !!window.__ainEngine?.studioOpen, null, { timeout: 30000 });
await page.evaluate(async () => {
  const e = window.__ainEngine;
  for (let i = 0; i < 100 && e.saveStatus === "hydrating"; i++) await new Promise((r) => setTimeout(r, 20));
  await e.ensureCtx().resume();
  for (let i = 0; i < 16; i++) e.addTrack("midi", "ir-" + i);
  await new Promise((r) => setTimeout(r, 1500)); // let meters settle to silence
});

// A) mutations while stopped
const idle = await page.evaluate(async () => {
  const recs = [];
  const mo = new MutationObserver((l) => l.forEach((r) => recs.push(r)));
  mo.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["style"] });
  await new Promise((r) => setTimeout(r, 2000));
  mo.disconnect();
  const where = {};
  for (const r of recs) {
    const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
    const k = (el?.closest("[class]")?.className || "?").toString().slice(0, 50);
    where[k] = (where[k] || 0) + 1;
  }
  return { n: recs.length, top: Object.entries(where).sort((a, b) => b[1] - a[1]).slice(0, 4) };
});
ok(idle.n <= 40, `A: stopped and untouched → ${idle.n} DOM mutations in 2 s (measured before P8: 2480)` + (idle.n > 40 ? "  top: " + JSON.stringify(idle.top) : ""));

// B) background canvas rate while stopped
const bg = await page.evaluate(async () => {
  const cv = [...document.querySelectorAll("canvas")].find((c) => getComputedStyle(c).position === "fixed");
  if (!cv) return -1;
  const g = cv.getContext("2d");
  let n = 0;
  const orig = g.clearRect.bind(g);
  g.clearRect = (...a) => {
    n++;
    return orig(...a);
  };
  await new Promise((r) => setTimeout(r, 2000));
  g.clearRect = orig;
  return n / 2;
});
ok(bg > 5 && bg <= 20, `B: stopped → background canvas ${bg} repaints/s (ambient 15 fps; measured before P8: 56.5)`);

// C) playing: the position readout keeps moving
const moving = await page.evaluate(async () => {
  const e = window.__ainEngine;
  const el = [...document.querySelectorAll("span")].find((s) => /^\d+\.\d+\.\d+$/.test(s.textContent?.trim() || ""));
  if (!el) return -1;
  e.setArrangementBpm(120);
  e.playArrangement();
  await new Promise((r) => setTimeout(r, 200));
  const seen = new Set();
  const t0 = performance.now();
  while (performance.now() - t0 < 1500) {
    seen.add(el.textContent);
    await new Promise((r) => requestAnimationFrame(r));
  }
  e.stopArrangement();
  return seen.size;
});
ok(moving >= 8, `C: playing → the bar.beat readout showed ${moving} values in 1.5 s`);

// D) a note through a track: its meter moves, then settles
const meter = await page.evaluate(async () => {
  const e = window.__ainEngine;
  const t = e.arrangement.tracks[0];
  e.selectTrack?.(t.id);
  e.armChannel(t.id);
  await new Promise((r) => setTimeout(r, 200));
  // the fader meter fills: absolutely-positioned bars whose width the loop writes
  const fills = () => [...document.querySelectorAll("div")].filter((d) => d.style.width && /%$/.test(d.style.width) && d.className.includes("transition-[width]")).map((d) => parseFloat(d.style.width));
  const before = Math.max(0, ...fills());
  e.noteOn(60, 127);
  let peak = 0;
  const t0 = performance.now();
  while (performance.now() - t0 < 600) {
    peak = Math.max(peak, ...fills());
    await new Promise((r) => requestAnimationFrame(r));
  }
  e.noteOff(60);
  await new Promise((r) => setTimeout(r, 2500));
  const after = Math.max(0, ...fills());
  e.armChannel(null);
  return { before, peak, after };
});
ok(meter.peak > meter.before + 5 && meter.after < meter.peak / 2, `D: a note → a track meter moves (${meter.before}% → ${meter.peak}%) and settles (${meter.after}%)`);

ok(errors.length === 0, "no page errors" + (errors.length ? ": " + errors.join(" | ") : ""));
await browser.close();
console.log(fails ? `idle-render check: ${fails} failure(s)` : "idle-render check: ok");
process.exit(fails ? 1 : 0);
