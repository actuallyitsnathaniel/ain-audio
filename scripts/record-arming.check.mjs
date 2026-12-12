#!/usr/bin/env node
/**
 * Record arming check (audit R1) — drives the REAL studio UI in Chromium.
 *
 * Clicks the actual ● / ■ buttons on /studio (not engine methods directly: an
 * earlier engine-only version passed while the real button was dead, because
 * ■ goes through stopArrangementToStart, not stopSequence).
 *
 *   A) mic request that NEVER resolves: ● arms; ● again cancels; ● then ■ cancels;
 *      the record button is never disabled
 *   B) 600 ms prompt: ● then ■ during the prompt → nothing starts after it resolves
 *   C) 600 ms prompt: ● → take + transport start once it resolves; ■ stops
 *   D) 600 ms prompt: ● ● (second press during the prompt) → cancelled, nothing starts
 *   E) empty session (no tracks): ● shows the "nothing to record into" nudge;
 *      adding + arming a track clears it
 *
 * Needs the app to render: copy .env.example → .env.local (public Sanity ids).
 *
 *   npm run dev   # then:
 *   node scripts/record-arming.check.mjs [--base=http://127.0.0.1:3000]
 *   CHROME=/path/to/chrome node scripts/record-arming.check.mjs   # use a system Chrome
 */
import { chromium } from "playwright";

const arg = process.argv.find((a) => a.startsWith("--base="));
const base = arg ? arg.slice(7) : "http://127.0.0.1:3000";
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: [
    "--autoplay-policy=no-user-gesture-required",
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--no-sandbox",
  ],
});

const REC = 'button[title^="record into"], button[title^="waiting for microphone"]';
const STOP = 'button[title^="stop → return"]';

// gum: "hang" (never resolves) | number (delay ms before the real fake device)
async function studio(gum) {
  const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
  await page.addInitScript((gum) => {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (c) =>
      gum === "hang"
        ? new Promise(() => {})
        : new Promise((r) => setTimeout(r, gum)).then(() => real(c));
  }, gum);
  await page.goto(base + "/studio", { waitUntil: "domcontentloaded" });
  await page.locator(REC).first().waitFor({ timeout: 15000 });
  await page.waitForFunction(() => window.__ainEngine, null, { timeout: 15000 });
  await page.evaluate(() => {
    // the app's own instance (dev hook in engine.ts) — never import a second copy
    const engine = (window.__engine = window.__ainEngine);
    const t = engine.addTrack("audio");
    engine.armChannel(t.id);
  });
  await page.waitForTimeout(200);
  const st = () =>
    page.evaluate((REC) => {
      const e = window.__engine;
      const b = document.querySelector(REC);
      return {
        arming: e.recordArming,
        recording: e.recording,
        playing: e.sequencePlaying,
        btnDisabled: b ? b.disabled : null,
      };
    }, REC);
  const click = async (sel) => {
    if (process.env.DEBUG) console.log("  click", sel.slice(0, 40), await st());
    await page.locator(sel).first().click({ timeout: 3000 });
  };
  const wait = (ms) => page.waitForTimeout(ms);
  return { page, st, click, wait };
}

const results = {};
const fails = [];
const expect = (cond, msg) => {
  if (!cond) fails.push(msg);
};

try {
  // A) never-resolving request
  {
    const { page, st, click, wait } = await studio("hang");
    await click(REC);
    await wait(200);
    const armed = await st();
    if (armed.btnDisabled !== false) {
      results.A = { armed };
      throw new Error("A: record button is disabled while arming — no way to cancel a hung mic request (the dead-button bug)");
    }
    await click(REC); // must be clickable, and cancels
    await wait(200);
    const cancelledByRec = await st();
    await click(REC);
    await wait(200);
    await click(STOP);
    await wait(200);
    const cancelledByStop = await st();
    results.A = { armed, cancelledByRec, cancelledByStop };
    expect(armed.arming, "A: ● did not enter arming");
    expect(armed.btnDisabled === false, "A: record button disabled while arming (no way out)");
    expect(!cancelledByRec.arming, "A: second ● did not cancel arming");
    expect(!cancelledByStop.arming && !cancelledByStop.playing, "A: ■ did not cancel arming");
    await page.close();
  }
  // B) ■ during a 600 ms prompt
  {
    const { page, st, click, wait } = await studio(600);
    await click(REC);
    await wait(100);
    await click(STOP);
    await wait(1200);
    results.B = await st();
    expect(!results.B.recording && !results.B.playing, "B: take/transport started after ■ during the prompt");
    expect(!results.B.arming, "B: still arming after ■");
    await page.close();
  }
  // C) normal take
  {
    const { page, st, click, wait } = await studio(600);
    await click(REC);
    await wait(1400);
    const rec = await st();
    await click(STOP);
    await wait(300);
    const stopped = await st();
    results.C = { rec, stopped };
    expect(rec.recording && rec.playing, "C: take did not start after the prompt resolved");
    expect(!stopped.recording && !stopped.playing, "C: ■ did not stop the take");
    await page.close();
  }
  // D) second ● during the prompt cancels
  {
    const { page, st, click, wait } = await studio(600);
    await click(REC);
    await wait(100);
    await click(REC);
    await wait(1200);
    results.D = await st();
    expect(!results.D.recording && !results.D.playing && !results.D.arming, "D: second ● during the prompt did not cancel");
    await page.close();
  }
  // E) nothing to record into
  {
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
    await page.goto(base + "/studio", { waitUntil: "domcontentloaded" });
    await page.locator(REC).first().waitFor({ timeout: 15000 });
    await page.waitForFunction(() => window.__ainEngine, null, { timeout: 15000 });
    await page.evaluate(() => {
      const e = window.__ainEngine;
      for (const t of [...e.arrangement.tracks]) e.removeTrack(t.id);
    });
    const nudge = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('[role="status"]')].some((n) => /Nothing to record/.test(n.textContent || "")),
      );
    await page.locator(REC).first().click({ timeout: 3000 });
    await page.waitForTimeout(300);
    const shown = await nudge();
    await page.evaluate(() => {
      const e = window.__ainEngine;
      e.armChannel(e.addTrack("midi").id);
    });
    await page.waitForTimeout(300);
    results.E = { nudgeShown: shown, clearedOnArm: !(await nudge()) };
    expect(shown, "E: ● with nothing to record into gave no feedback");
    expect(results.E.clearedOnArm, "E: nudge did not clear after arming a track");
    await page.close();
  }
} catch (e) {
  fails.push(String(e).split("\n").slice(0, 12).join("\n    "));
}

await browser.close();
console.log(JSON.stringify(results, null, 1));
if (fails.length) {
  console.error("FAIL\n  " + fails.join("\n  "));
  process.exit(1);
}
console.log("record-arming check: ok");
