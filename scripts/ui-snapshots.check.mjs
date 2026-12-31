#!/usr/bin/env node
/**
 * UI snapshots check (02-PLAN 3.4) — the real studio UI in Chromium, reading the transport
 * through `useTransport()` instead of engine fields.
 *
 *   A) clicking ▶ in the playback pane flips it to ⏸ and back (UI → engine → snapshot → UI)
 *   B) an engine-side change with no click re-renders it (engine event → snapshot → UI)
 *   C) the metronome and follow toggles repaint
 *   D) the bounce state reaches the File menu while a render runs
 *   + React never warns that getSnapshot isn't cached, and no update loop / page error
 *
 *   npm run dev   # then:
 *   node scripts/ui-snapshots.check.mjs [--base=http://127.0.0.1:3000]
 */
import { chromium } from "playwright";

const arg = process.argv.find((a) => a.startsWith("--base="));
const base = arg ? arg.slice(7) : "http://127.0.0.1:3000";
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ["--autoplay-policy=no-user-gesture-required", "--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
const warnings = [];
page.on("pageerror", (e) => warnings.push("pageerror: " + e.message));
page.on("console", (m) => {
  const t = m.text();
  if (/getSnapshot|Maximum update depth|infinite loop/i.test(t)) warnings.push(m.type() + ": " + t.slice(0, 200));
});
await page.goto(base + "/studio", { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => !!window.__ainEngine?.studioOpen, null, { timeout: 30000 });

// hover-info.ts moves `title` into `data-tip` on first hover (no native tooltip delay), so a
// control is found by either attribute
const tip = (t) => `button[title="${t}"], button[data-tip="${t}"]`;
const PLAY = tip("play / stop (Space)") + ", " + tip("stop preview (Space)");
const glyph = () =>
  page.evaluate((sel) => {
    const b = document.querySelector(sel);
    return b?.querySelector(".icon-pause") ? "pause" : b?.querySelector(".icon-play") ? "play" : "none";
  }, PLAY);
const cls = (sel) => page.evaluate((s) => document.querySelector(s)?.className ?? null, sel);

let fails = 0;
const ok = (c, m) => {
  console.log((c ? "ok:   " : "FAIL: ") + m);
  if (!c) fails++;
};

await page.evaluate(async () => {
  const e = window.__ainEngine;
  for (let i = 0; i < 100 && e.saveStatus === "hydrating"; i++) await new Promise((r) => setTimeout(r, 20));
  await e.ensureCtx().resume();
});

// A) UI → engine → snapshot → UI
ok((await glyph()) === "play", "A: ▶ shows play while stopped");
await page.locator(PLAY).first().click();
await page.waitForTimeout(200);
const a1 = await glyph();
const a1eng = await page.evaluate(() => window.__ainEngine.sequencePlaying);
await page.locator(PLAY).first().click();
await page.waitForTimeout(200);
ok(a1 === "pause" && a1eng, "A: click → playing, the button shows pause");
ok((await glyph()) === "play", "A: click again → stopped, play again");

// B) engine-side change, no click
await page.evaluate(() => window.__ainEngine.playArrangement(0));
await page.waitForTimeout(150);
ok((await glyph()) === "pause", "B: playArrangement() from code re-renders the button");
await page.evaluate(() => window.__ainEngine.stopArrangement());
await page.waitForTimeout(150);
ok((await glyph()) === "play", "B: stopArrangement() from code re-renders it back");

// C) toggles
const METRO = tip("metronome");
const FOLLOW = tip("follow playhead");
const m0 = await cls(METRO);
await page.evaluate(() => window.__ainEngine.setMetronome(!window.__ainEngine.metronome));
await page.waitForTimeout(100);
const m1 = await cls(METRO);
await page.evaluate(() => window.__ainEngine.setMetronome(!window.__ainEngine.metronome));
await page.waitForTimeout(100);
ok(m0 && m1 && m0 !== m1 && (await cls(METRO)) === m0, "C: metronome toggle repaints, and back");
const f0 = await cls(FOLLOW);
await page.locator(FOLLOW).first().click();
await page.waitForTimeout(100);
const f1 = await cls(FOLLOW);
await page.locator(FOLLOW).first().click();
ok(f0 && f1 && f0 !== f1, "C: follow click repaints");

// D) bounce state reaches the File menu label mid-render
const sawBounce = await page.evaluate(async () => {
  const e = window.__ainEngine;
  let seen = false;
  const look = () => {
    if (/bounce/i.test(document.body.innerText) && e.bouncing) seen ||= [...document.querySelectorAll("button")].some((b) => /File · bounce/.test(b.textContent || ""));
  };
  const t = setInterval(look, 5);
  try {
    await e.renderMixOffline({ range: "full" });
  } catch {
    /* an empty session may not render; the label check is what matters */
  }
  clearInterval(t);
  return { seen, after: e.bouncing };
});
ok(sawBounce.seen, "D: the File menu showed the bounce while it rendered");
ok(!sawBounce.after, "D: and stopped showing it after");

ok(warnings.length === 0, "no getSnapshot / update-loop warnings or page errors" + (warnings.length ? ": " + warnings.join(" | ") : ""));
await browser.close();
console.log(fails ? `ui-snapshots check: ${fails} failure(s)` : "ui-snapshots check: ok");
process.exit(fails ? 1 : 0);
