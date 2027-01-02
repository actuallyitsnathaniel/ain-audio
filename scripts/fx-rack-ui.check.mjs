#!/usr/bin/env node
/**
 * FX chain rack UI check — the real studio in Chromium, driven through the mouse and keyboard
 * (not the engine API), on the master chain.
 *
 *   A) devices added on the engine render in the rack, in order (the mixer snapshot)
 *   B) pick-up drag with the ⠿ handle reorders the chain (engine order changes)
 *   C) Esc mid-drag cancels: no ghost left, order unchanged, later drags still work
 *   D) overflow cues: at a narrow width the right ▶ cue shows; scrolled to the end, ◀ shows and
 *      ▶ hides; removing devices (content shrinks, the container doesn't resize) clears both
 *   E) closing the panel mid-drag leaves no stuck drag: text selection is restored
 *   F) every device type, every control: drag each knob, click each in-device button. The
 *      mixer snapshot the rack renders from is frozen in dev, so a panel that edits a device's
 *      params in place (instead of handing new ones to onSetParams) throws here. Each device
 *      must also respond: its params change.
 *
 *   npm run dev   # then:
 *   node scripts/fx-rack-ui.check.mjs [--base=http://127.0.0.1:3000]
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
  for (const d of e.masterDevices()) e.removeMasterDevice(d.id);
  for (const t of ["filter", "comp", "delay"]) e.addMasterDevice(t);
});
// open the master fx panel through its button
await page.click('button[title="master fx"], button[data-tip="master fx"]');
await page.waitForTimeout(300);

const engineOrder = () => page.evaluate(() => window.__ainEngine.masterDevices().map((d) => d.type).join(","));
const rackOrder = () =>
  page.evaluate(() => {
    const ids = window.__ainEngine.masterDevices().reduce((m, d) => ((m[d.id] = d.type), m), {});
    return [...document.querySelectorAll("[data-fxid]")].map((el) => ids[el.getAttribute("data-fxid")]).join(",");
  });

// A
ok((await rackOrder()) === "filter,comp,delay", `A: the rack shows the engine's chain (${await rackOrder()})`);

// B — drag filter (first) past delay (last)
const handle = (type) => page.locator(`button[aria-label="reorder ${type}"]`).first();
const centerOf = (sel) => page.locator(sel).first().boundingBox();
const labels = await page.evaluate(() => {
  // device labels as rendered in the handles' aria-labels
  return [...document.querySelectorAll('button[aria-label^="reorder "]')].map((b) => b.getAttribute("aria-label").slice(8));
});
const [L0, , L2] = labels;
{
  const h = await handle(L0).boundingBox();
  const last = await page.locator("[data-fxid]").nth(2).boundingBox();
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(h.x + ((last.x + last.width - 4 - h.x) * i) / 12, h.y + h.height / 2);
  await page.mouse.up();
  await page.waitForTimeout(300);
}
ok((await engineOrder()) === "comp,delay,filter", `B: dragging the first device past the last reorders the chain (${await engineOrder()})`);
ok((await rackOrder()) === (await engineOrder()), "B: and the rack follows");

// C — Esc mid-drag
{
  const before = await engineOrder();
  const h = await handle(labels[1] === L0 ? labels[0] : labels[1]).boundingBox(); // any handle
  const last = await page.locator("[data-fxid]").nth(2).boundingBox();
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(h.x + ((last.x + last.width - h.x) * i) / 8, h.y + 2);
  const ghost = await page.evaluate(() => document.querySelectorAll(".border-dashed.border-accent\\/50").length);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.waitForTimeout(300);
  const ghostAfter = await page.evaluate(() => document.querySelectorAll(".border-dashed.border-accent\\/50").length);
  ok(ghost >= 1 && ghostAfter === 0, `C: Esc mid-drag removes the drag gap (${ghost} → ${ghostAfter})`);
  ok((await engineOrder()) === before, `C: and leaves the order unchanged (${await engineOrder()})`);
  // a later drag still works (no stale listeners / state)
  const h2 = await handle(L2).boundingBox();
  const first = await page.locator("[data-fxid]").nth(0).boundingBox();
  await page.mouse.move(h2.x + h2.width / 2, h2.y + h2.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(h2.x + ((first.x + 4 - h2.x) * i) / 12, h2.y + h2.height / 2);
  await page.mouse.up();
  await page.waitForTimeout(300);
  ok((await engineOrder()).startsWith("delay"), `C: a later drag still works (${await engineOrder()})`);
}

// D — overflow cues at a narrow width
await page.setViewportSize({ width: 820, height: 950 });
await page.evaluate(() => {
  const e = window.__ainEngine;
  for (const t of ["filter", "comp", "delay", "filter", "comp", "delay"]) e.addMasterDevice(t);
});
await page.evaluate(() => {
  document.querySelector(".fx-scroll").scrollLeft = 0; // earlier drags may have auto-scrolled
});
await page.waitForTimeout(400);
const cues = () =>
  page.evaluate(() => {
    const spans = [...document.querySelectorAll("span[aria-hidden]")];
    return { left: spans.some((s) => s.textContent.trim() === "◀"), right: spans.some((s) => s.textContent.trim() === "▶") };
  });
const c1 = await cues();
ok(c1.right && !c1.left, `D: overflowing chain → ▶ cue only (${JSON.stringify(c1)})`);
await page.evaluate(() => {
  const sc = document.querySelector(".fx-scroll");
  sc.scrollLeft = sc.scrollWidth;
});
await page.waitForTimeout(250);
const c2 = await cues();
ok(c2.left && !c2.right, `D: scrolled to the end → ◀ cue only (${JSON.stringify(c2)})`);
await page.evaluate(() => {
  const e = window.__ainEngine;
  const ds = e.masterDevices();
  for (const d of ds.slice(1)) e.removeMasterDevice(d.id);
});
await page.waitForTimeout(400);
const c3 = await cues();
ok(!c3.left && !c3.right, `D: devices removed (content shrinks, no resize) → no cues (${JSON.stringify(c3)})`);

// E — close the panel mid-drag
await page.setViewportSize({ width: 1500, height: 950 });
await page.evaluate(() => {
  const e = window.__ainEngine;
  e.addMasterDevice("comp");
});
await page.waitForTimeout(300);
{
  const lab = await page.evaluate(() => document.querySelector('button[aria-label^="reorder "]').getAttribute("aria-label").slice(8));
  const h = await handle(lab).boundingBox();
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  await page.mouse.move(h.x + 60, h.y + 2);
  const during = await page.evaluate(() => document.body.style.userSelect);
  // close the panel from the keyboard-free path: the engine deselects (unmounts the rack)
  await page.evaluate(() => document.querySelector('button[title="master fx"], button[data-tip="master fx"]').click());
  await page.waitForTimeout(200);
  await page.mouse.up();
  await page.waitForTimeout(200);
  const after = await page.evaluate(() => document.body.style.userSelect);
  const rackGone = await page.evaluate(() => document.querySelectorAll("[data-fxid]").length === 0);
  ok(during === "none" && after !== "none" && rackGone, `E: closing the panel mid-drag restores text selection (${JSON.stringify(during)} → ${JSON.stringify(after)})`);
}

// F — every device type, every control
{
  await page.click('button[title="master fx"], button[data-tip="master fx"]'); // reopen
  await page.waitForTimeout(300);
  // the device registry is a static table (no singleton), so importing it directly is safe —
  // unlike engine.ts (see CLAUDE.md)
  const list = await page.evaluate(async () => (await import("/src/daw/fx-devices.ts")).FX_DEVICE_TYPES);
  const silent = [];
  let controls = 0;
  for (const t of list) {
    await page.evaluate((t) => {
      const e = window.__ainEngine;
      for (const d of e.masterDevices()) e.removeMasterDevice(d.id);
      e.addMasterDevice(t);
    }, t);
    await page.waitForTimeout(250);
    const before = await page.evaluate(() => JSON.stringify(window.__ainEngine.masterDevices()[0]?.params));
    // knobs: a vertical drag on each knob svg
    const knobs = page.locator('[data-fxid] svg[style*="ns-resize"]');
    const nk = await knobs.count();
    for (let i = 0; i < nk; i++) {
      const b = await knobs.nth(i).boundingBox();
      if (!b || b.width < 4) continue;
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
      await page.mouse.down();
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2 - 25, { steps: 4 });
      await page.mouse.up();
      controls++;
    }
    // in-device buttons, except the rack's own (reorder / fold / remove)
    const btns = page.locator('[data-fxid] button:not([aria-label^="reorder "]):not([aria-label^="fold "]):not([title="remove device"])');
    const nb = await btns.count();
    for (let i = 0; i < nb; i++) {
      const el = btns.nth(i);
      if (!(await el.isVisible())) continue;
      await el.click({ timeout: 2000 }).catch(() => {});
      controls++;
      await page.keyboard.press("Escape"); // close any menu a button opened
    }
    await page.waitForTimeout(150);
    const after = await page.evaluate(() => JSON.stringify(window.__ainEngine.masterDevices()[0]?.params));
    if (before === after) silent.push(t);
  }
  ok(controls > list.length * 2, `F: operated ${controls} controls across ${list.length} device types`);
  ok(silent.length === 0, `F: every device responded (params changed)` + (silent.length ? " — silent: " + silent.join(", ") : ""));
}

ok(errors.length === 0, "no page errors" + (errors.length ? ": " + errors.join(" | ") : ""));
await browser.close();
console.log(fails ? `fx-rack-ui check: ${fails} failure(s)` : "fx-rack-ui check: ok");
process.exit(fails ? 1 : 0);
