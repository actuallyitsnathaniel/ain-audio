#!/usr/bin/env node
/**
 * Arrangement persistence check (audit R4) — real engine in Chromium, real reloads.
 *
 *   1) legacy migration: a localStorage doc loads, moves to IndexedDB, LS key removed
 *   2) reload: the doc comes back from IndexedDB
 *   3) big session (~8 MB, past the localStorage quota) survives a reload
 *   4) a failing write surfaces as saveStatus "failed" (never silent); retry recovers
 *   5) a legacy key written AFTER boot (old build in another tab) is left alone
 *
 *   npm run dev   # then:
 *   node scripts/arrangement-persist.check.mjs [--base=http://127.0.0.1:3000]
 *   CHROME=/path/to/chrome node scripts/arrangement-persist.check.mjs
 */
import { chromium } from "playwright";

const arg = process.argv.find((a) => a.startsWith("--base="));
const base = arg ? arg.slice(7) : "http://127.0.0.1:3000";
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ["--no-sandbox"],
});
const context = await browser.newContext();
const page = await context.newPage();

const boot = async () => {
  await page.goto(base + "/", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__ainEngine, null, { timeout: 15000 });
  return page.evaluate(async () => {
    // the app's own instance (dev hook in engine.ts) — never import a second copy
    const engine = window.__ainEngine;
    for (let i = 0; i < 100 && engine.saveStatus === "hydrating"; i++)
      await new Promise((r) => setTimeout(r, 20));
    window.__engine = engine;
    return engine.saveStatus ?? "n/a";
  });
};
const settle = (ms = 1200) => page.waitForTimeout(ms);
const results = {};
const fails = [];

try {
  // 1) legacy migration — seed localStorage from a static file on the same origin,
  // so no engine instance is alive (and saving) when the legacy doc appears
  await page.goto(base + "/robots.txt", { waitUntil: "domcontentloaded" });
  await page.evaluate(() => {
    localStorage.setItem(
      "ain-arrangement",
      JSON.stringify({ bpm: 97, beatsPerBar: 4, tracks: [{ id: "legacy1", kind: "midi", name: "legacy", clips: [] }] }),
    );
  });
  await boot();
  await settle();
  results.migration = await page.evaluate(() => ({
    bpm: window.__engine.arrangement.bpm,
    hasLegacyTrack: window.__engine.arrangement.tracks.some((t) => t.id === "legacy1"),
    lsKeyRemoved: localStorage.getItem("ain-arrangement") == null,
    status: window.__engine.saveStatus,
  }));
  if (!results.migration.hasLegacyTrack) fails.push("1: legacy localStorage doc not loaded");
  if (!results.migration.lsKeyRemoved) fails.push("1: legacy localStorage key not removed after migration");

  // 2) reload → from IndexedDB
  await boot();
  results.reload = await page.evaluate(() => ({
    bpm: window.__engine.arrangement.bpm,
    hasLegacyTrack: window.__engine.arrangement.tracks.some((t) => t.id === "legacy1"),
  }));
  if (!results.reload.hasLegacyTrack || results.reload.bpm !== 97) fails.push("2: doc not restored from IndexedDB after reload");

  // 3) big session past the localStorage quota
  await page.evaluate(() => {
    const e = window.__engine;
    const t = e.addTrack("midi", "big");
    t.__payload = "x".repeat(8_000_000); // ~8 MB of JSON, over the usual 5 MB LS quota
  });
  await page.evaluate(() => window.__engine.addTrack("midi", "after-big")); // another edit → save
  await settle(2000);
  results.bigBeforeReload = await page.evaluate(() => window.__engine.saveStatus ?? "n/a");
  await boot();
  results.big = await page.evaluate(() => {
    const t = window.__engine.arrangement.tracks.find((x) => x.name === "big");
    return { restored: !!t, payloadLen: t && t.__payload ? t.__payload.length : 0 };
  });
  if (!results.big.restored || results.big.payloadLen !== 8_000_000) fails.push("3: big session lost on reload");

  // 4) failing write surfaces, retry recovers
  results.failure = await page.evaluate(async () => {
    const e = window.__engine;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function () {
      throw new DOMException("simulated", "QuotaExceededError");
    };
    e.addTrack("midi", "during-failure");
    await sleep(1000);
    const failed = { status: e.saveStatus, error: e.saveError };
    IDBObjectStore.prototype.put = put;
    e.retrySave();
    await sleep(800);
    return { failed, afterRetry: e.saveStatus };
  });
  if (results.failure.failed.status !== "failed") fails.push("4: failing write did not surface as failed");
  if (results.failure.afterRetry !== "clean") fails.push("4: retry did not recover");

  // 5) legacy key appearing after boot must survive later saves
  results.lateLegacy = await page.evaluate(async () => {
    localStorage.setItem("ain-arrangement", JSON.stringify({ bpm: 61, beatsPerBar: 4, tracks: [] }));
    window.__engine.addTrack("midi", "after-late-legacy");
    await new Promise((r) => setTimeout(r, 1200));
    return { status: window.__engine.saveStatus, legacyKept: localStorage.getItem("ain-arrangement") != null };
  });
  if (!results.lateLegacy.legacyKept) fails.push("5: a save deleted a legacy key it didn't migrate");
} catch (e) {
  fails.push(String(e));
}

await browser.close();
console.log(JSON.stringify(results, null, 1));
if (fails.length) {
  console.error("FAIL\n  " + fails.join("\n  "));
  process.exit(1);
}
console.log("arrangement-persist check: ok");
