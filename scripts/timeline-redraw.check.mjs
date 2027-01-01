#!/usr/bin/env node
/**
 * Timeline redraw check (01-AUDIT P5 / P6) — the real studio in Chromium.
 *
 *   A) desktop, 32 tracks: the page doesn't grow with the track list — the timeline canvas
 *      stays inside the viewport (it used to be sized to every track: 2598 px at 32)
 *   B) stopped and untouched: the canvas repaints only at the idle rate (it used to repaint
 *      every frame)
 *   C) an engine edit while stopped (a clip added on a visible lane) repaints at once, and
 *      the clip's pixels appear
 *   D) a wheel over the canvas scrolls the lanes, and the header column follows
 *   E) playing: the canvas repaints every frame again
 *   F) mobile (390 px): the page still scrolls to reach the tracks (desktop-only height cap)
 *
 *   npm run dev   # then:
 *   node scripts/timeline-redraw.check.mjs [--base=http://127.0.0.1:3000]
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
const warnings = [];

const open = async (width, height) => {
  const page = await browser.newPage({ viewport: { width, height } });
  page.on("pageerror", (e) => warnings.push("pageerror: " + e.message));
  await page.goto(base + "/studio", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__ainEngine?.studioOpen, null, { timeout: 30000 });
  await page.evaluate(async () => {
    const e = window.__ainEngine;
    for (let i = 0; i < 100 && e.saveStatus === "hydrating"; i++) await new Promise((r) => setTimeout(r, 20));
    await e.ensureCtx().resume();
    for (let i = 0; i < 32; i++) e.addTrack("midi", "tl-" + i);
    await new Promise((r) => setTimeout(r, 600));
    // count full repaints: the draw starts with clearRect on the timeline canvas
    const cv = [...document.querySelectorAll("canvas")].find((c) => getComputedStyle(c).position !== "fixed" && c.clientHeight > 150);
    window.__tl = { cv, clears: 0 };
    const g = cv.getContext("2d");
    const orig = g.clearRect.bind(g);
    g.clearRect = (...a) => {
      window.__tl.clears++;
      return orig(...a);
    };
  });
  return page;
};
const repaintsPerSec = (page, ms) =>
  page.evaluate(async (ms) => {
    const n0 = window.__tl.clears;
    await new Promise((r) => setTimeout(r, ms));
    return ((window.__tl.clears - n0) * 1000) / ms;
  }, ms);

// ── desktop ──
const page = await open(1500, 950);
const size = await page.evaluate(() => ({
  canvasH: window.__tl.cv.getBoundingClientRect().height,
  pageH: document.scrollingElement.scrollHeight,
  vh: innerHeight,
}));
ok(size.canvasH < size.vh && size.pageH <= size.vh + 1, `A: 32 tracks, the canvas stays in the viewport (canvas ${Math.round(size.canvasH)} px, page ${size.pageH} / ${size.vh} px)`);

await page.waitForTimeout(300);
const idle = await repaintsPerSec(page, 2000);
ok(idle <= 4, `B: stopped and untouched → ${idle} repaints/s (idle rate, not every frame)`);

const c = await page.evaluate(async () => {
  const e = window.__ainEngine;
  const cv = window.__tl.cv;
  const t = e.arrangement.tracks[0];
  // the first lane's middle, a beat in: read its pixel before and after the clip lands
  const r = cv.getBoundingClientRect();
  const dpr = cv.width / r.width;
  const px = () => {
    const x = Math.floor((r.width * 0.5) * dpr);
    const y = Math.floor((38 + 40) * dpr);
    return [...cv.getContext("2d").getImageData(x, y, 1, 1).data].join(",");
  };
  await new Promise((r) => setTimeout(r, 600)); // past any pending repaint
  // start right after an idle repaint: the next idle one is IDLE_MS (500 ms) away, so a
  // repaint inside the window below can only be the edit's
  const nIdle = window.__tl.clears;
  while (window.__tl.clears === nIdle) await new Promise((r) => requestAnimationFrame(r));
  const before = px();
  const n0 = window.__tl.clears;
  e.addClip(t.id, { startBeat: 0, lengthBeats: 400, loop: false, content: { kind: "midi", clip: { bars: 100, beatsPerBar: 4, notes: [], autos: [] } } });
  const t0 = performance.now();
  while (window.__tl.clears === n0 && performance.now() - t0 < 1000) await new Promise((r) => requestAnimationFrame(r));
  const dt = performance.now() - t0;
  await new Promise((r) => requestAnimationFrame(r));
  return { dt, before, after: px() };
});
ok(c.dt < 250, `C: an engine edit while stopped repaints at once, not at the idle rate (${Math.round(c.dt)} ms)`);
ok(c.before !== c.after, `C: and the new clip's pixels appear (${c.before} → ${c.after})`);

const headerY = () =>
  page.evaluate(() => {
    const b = [...document.querySelectorAll('button[title="rename"], button[data-tip="rename"]')].find((x) => x.textContent?.trim() === "tl-0");
    return b ? Math.round(b.getBoundingClientRect().top) : null;
  });
const y0 = await headerY();
const box = await page.evaluate(() => {
  const r = window.__tl.cv.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
});
await page.mouse.move(box.x, box.y);
await page.mouse.wheel(0, 400);
await page.waitForTimeout(200);
const y1 = await headerY();
ok(y0 !== null && y1 !== null && y1 < y0, `D: a wheel over the canvas scrolls the lanes, the headers follow (${y0} → ${y1})`);

await page.evaluate(() => window.__ainEngine.playArrangement());
await page.waitForTimeout(300);
const playing = await repaintsPerSec(page, 1500);
await page.evaluate(() => window.__ainEngine.stopArrangement());
ok(playing >= 20, `E: playing → ${Math.round(playing)} repaints/s (every frame)`);
await page.close();

// ── mobile ──
const m = await open(390, 844);
const ms = await m.evaluate(() => ({ pageH: document.scrollingElement.scrollHeight, vh: innerHeight }));
ok(ms.pageH > ms.vh * 2, `F: mobile keeps page scroll to reach the tracks (page ${ms.pageH} / ${ms.vh} px)`);
await m.close();

ok(warnings.length === 0, "no page errors" + (warnings.length ? ": " + warnings.join(" | ") : ""));
await browser.close();
console.log(fails ? `timeline-redraw check: ${fails} failure(s)` : "timeline-redraw check: ok");
process.exit(fails ? 1 : 0);
