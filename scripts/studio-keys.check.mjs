#!/usr/bin/env node
/**
 * Studio keys + popovers check — the keyboard paths and light-dismiss popovers that moved off
 * effects onto ref callbacks (audit U4), driven with real keys and clicks.
 *
 *   A) grid menu: Esc closes it; a click outside closes it; its toggle button still toggles
 *   B) file menu: Esc closes it; ⌘S (the "ain-file-cmd" path) opens the save panel; Esc closes
 *      the panel
 *   C) computer MIDI keyboard: with keys on and a MIDI track selected, holding "a" sounds a note
 *      and releasing it stops it
 *   D) Space toggles the arrangement
 *   E) the key-focus pane resets when the editor closes: focus the editor, close it from code,
 *      reopen it on another clip — Delete is a timeline key again and deletes that clip
 *
 *   npm run dev   # then:
 *   node scripts/studio-keys.check.mjs [--base=http://127.0.0.1:3000]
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
  e.acceptAudioLimits();
});
const present = (sel) => page.evaluate((s) => !!document.querySelector(s), sel);

// A — grid menu
const gridBtn = page.locator("button", { hasText: /^grid · / }).first();
await gridBtn.click();
await page.waitForTimeout(150);
const gOpen1 = await present('[aria-label="grid settings"]');
await page.keyboard.press("Escape");
await page.waitForTimeout(150);
const gEsc = !(await present('[aria-label="grid settings"]'));
await gridBtn.click();
await page.waitForTimeout(150);
const gOpen2 = await present('[aria-label="grid settings"]');
await page.mouse.click(700, 500);
await page.waitForTimeout(150);
const gOutside = !(await present('[aria-label="grid settings"]'));
await gridBtn.click();
await page.waitForTimeout(150);
await gridBtn.click(); // the toggle itself: closes, isn't treated as "outside" then reopened
await page.waitForTimeout(150);
const gToggle = !(await present('[aria-label="grid settings"]'));
ok(gOpen1 && gEsc && gOpen2 && gOutside && gToggle, `A: grid menu — opens, Esc closes (${gEsc}), outside click closes (${gOutside}), toggle closes (${gToggle})`);

// B — file menu + ⌘S
await page.click("[data-file-menu]");
await page.waitForTimeout(150);
const fOpen = await present('[role="menu"][aria-label="File"]');
await page.keyboard.press("Escape");
await page.waitForTimeout(150);
const fEsc = !(await present('[role="menu"][aria-label="File"]'));
await page.mouse.click(700, 500); // focus the page, away from inputs
await page.keyboard.press("Meta+s");
await page.waitForTimeout(300);
const savePanel = await present("[data-ain-save]");
await page.keyboard.press("Escape");
await page.waitForTimeout(200);
const saveEsc = !(await present("[data-ain-save]"));
ok(fOpen && fEsc, `B: file menu — opens, Esc closes (${fEsc})`);
ok(savePanel && saveEsc, `B: ⌘S opens the save panel (${savePanel}), Esc closes it (${saveEsc})`);

// C — computer MIDI keyboard
const midiTid = await page.evaluate(() => {
  const e = window.__ainEngine;
  const t = e.addTrack("midi", "sk-midi");
  e.selectTrack(t.id);
  e.setMidiKeys(true);
  return t.id;
});
await page.waitForTimeout(300);
await page.mouse.click(700, 500);
await page.keyboard.down("a");
await page.waitForTimeout(150);
const held = await page.evaluate(() => window.__ainEngine.activeNotes().length);
await page.keyboard.up("a");
await page.waitForTimeout(150);
const released = await page.evaluate(() => window.__ainEngine.activeNotes().length);
await page.evaluate(() => window.__ainEngine.setMidiKeys(false));
ok(held >= 1 && released === 0, `C: computer MIDI keyboard — "a" held sounds ${held} note(s), released → ${released}`);
await page.evaluate((id) => window.__ainEngine.removeTrack(id), midiTid);

// D — Space toggles the arrangement
await page.mouse.click(700, 500);
const p0 = await page.evaluate(() => window.__ainEngine.arrangeMode);
await page.keyboard.press("Space");
await page.waitForTimeout(250);
const p1 = await page.evaluate(() => window.__ainEngine.arrangeMode);
await page.keyboard.press("Space");
await page.waitForTimeout(250);
const p2 = await page.evaluate(() => window.__ainEngine.arrangeMode);
ok(p0 === false && p1 === true && p2 === false, `D: Space toggles the arrangement (${p0} → ${p1} → ${p2})`);

// E — the pane resets when the editor closes
const ids = await page.evaluate(() => {
  const e = window.__ainEngine;
  const t = e.addTrack("midi", "sk-pane");
  const mk = (start) => e.addClip(t.id, { startBeat: start, lengthBeats: 4, loop: false, content: { kind: "midi", clip: { bars: 1, beatsPerBar: 4, notes: [], autos: [] } } });
  mk(0);
  mk(8);
  const cs = e.arrangement.tracks.find((x) => x.id === t.id).clips.map((c) => c.id);
  e.selectClip(cs[0]);
  return { t: t.id, a: cs[0], b: cs[1] };
});
await page.waitForTimeout(400);
// focus the editor pane by clicking inside it (its header strip)
const editorBox = await page.evaluate(() => {
  const el = [...document.querySelectorAll("div")].find((d) => d.getAttribute("class")?.includes("max-h-[50%]"));
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + 20, y: r.y + 10 };
});
if (editorBox) await page.mouse.click(editorBox.x, editorBox.y);
await page.waitForTimeout(150);
await page.evaluate(() => window.__ainEngine.clearSelection()); // the editor closes
await page.waitForTimeout(250);
await page.evaluate((b) => window.__ainEngine.selectClip(b), ids.b); // reopens on clip b
await page.waitForTimeout(300);
await page.keyboard.press("Delete");
await page.waitForTimeout(250);
const left = await page.evaluate((t) => window.__ainEngine.arrangement.tracks.find((x) => x.id === t)?.clips.map((c) => c.id) ?? [], ids.t);
ok(!!editorBox && !left.includes(ids.b) && left.includes(ids.a), `E: after the editor closes and reopens, Delete is a timeline key again (clip b deleted: ${!left.includes(ids.b)})`);
await page.evaluate((t) => window.__ainEngine.removeTrack(t), ids.t);

ok(errors.length === 0, "no page errors" + (errors.length ? ": " + errors.join(" | ") : ""));
await browser.close();
console.log(fails ? `studio-keys check: ${fails} failure(s)` : "studio-keys check: ok");
process.exit(fails ? 1 : 0);
