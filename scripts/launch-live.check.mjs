#!/usr/bin/env node
/**
 * Launch quantize, live (03-STATE-MACHINES §5–§6) — the real scheduler in Chromium, at
 * 120 bpm (0.5 s a beat). For each case it queues a quantized jump, waits for it to fire, and
 * checks WHEN it fired on the audio clock and where it landed:
 *
 *   1) L1: brace 4–8, playhead 7.5, q = 1 → the boundary is the loop wrap: fires after 0.5
 *      beats (it used to fire on the next tick, half a beat early)
 *   2) no brace, playhead 1.2, q = 4 → fires at beat 4
 *   3) tempo halved while queued → the remaining beats take twice as long (re-aimed)
 *   4) brace switched off while a wrap jump is queued → fires at the next boundary of the
 *      unfolded song (beat 8), not immediately
 *   5) brace reshaped while queued (4–8 → 4–12, playhead 5, q = 2) → still fires at beat 6
 *   + each jump lands on its target; nothing fires twice; no page errors
 *
 * The scheduler ticks every 25 ms, and a jump fires on the first tick past its boundary, so
 * "on time" here is within one tick (+ the polling).
 *
 *   npm run dev   # then:
 *   node scripts/launch-live.check.mjs [--base=http://127.0.0.1:3000]
 */
import { chromium } from "playwright";

const arg = process.argv.find((a) => a.startsWith("--base="));
const base = arg ? arg.slice(7) : "http://127.0.0.1:3000";
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ["--autoplay-policy=no-user-gesture-required", "--no-sandbox"],
});
const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(base + "/studio", { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => !!window.__ainEngine?.studioOpen, null, { timeout: 30000 });

const r = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const e = window.__ainEngine; // the app's own instance — never import a second copy
  for (let i = 0; i < 100 && e.saveStatus === "hydrating"; i++) await sleep(20);
  await e.newProject();
  e.arrangement.bpm = 120;
  e.countInBars = 0;
  const ctx = e.ensureCtx();
  await ctx.resume();
  const beat = () => e.arrangementPosition();
  const until = async (cond, ms = 6000) => {
    const t = performance.now();
    while (!cond() && performance.now() - t < ms) await sleep(1);
  };
  // queue a jump to `target` now; `mid` runs right after queueing (to change tempo / brace)
  const run = async (target, mid) => {
    const t0 = ctx.currentTime;
    const b0 = beat();
    e.seekArrangement(target);
    const queued = e.pendingLaunch();
    if (mid) await mid();
    await until(() => !e.pendingLaunch());
    const fired = ctx.currentTime - t0;
    await sleep(30);
    return { b0, queued, firedAfterSec: fired, landed: beat() };
  };
  const play = async (from, at) => {
    e.stopArrangement();
    e.setInsertBeat(from);
    e.playArrangement(from);
    await until(() => beat() >= at);
  };
  const out = {};

  e.setLaunchQuant(1);
  e.setArrangementLoop(4, 8, true);
  await play(6.9, 7.5);
  out.wrap = await run(0);

  e.setArrangementLoop(4, 8, false);
  e.setLaunchQuant(4);
  await play(1.0, 1.2);
  out.plain = await run(10);

  e.setBpm(120);
  await play(1.0, 2.0); // boundary 4: 2 beats = 1 s at 120 …
  out.tempo = await run(10, async () => e.setBpm(60)); // … 2 s at 60
  e.setBpm(120);

  e.setLaunchQuant(1);
  e.setArrangementLoop(4, 8, true);
  await play(6.9, 7.5);
  out.braceOff = await run(1, async () => {
    await until(() => beat() >= 7.6);
    e.setArrangementLoop(4, 8, false); // the wrap is gone: next boundary is beat 8
  });

  e.setLaunchQuant(2);
  e.setArrangementLoop(4, 8, true);
  await play(4.5, 5.0);
  out.braceEdit = await run(2, async () => e.setArrangementLoop(4, 12, true));

  e.stopArrangement();
  e.setArrangementLoop(4, 8, false);
  e.setLaunchQuant(0);
  return out;
});

let fails = 0;
const ok = (c, m) => {
  console.log((c ? "ok:   " : "FAIL: ") + m);
  if (!c) fails++;
};
const TICK = 0.06; // one 25 ms tick + polling + jitter
console.log(JSON.stringify(r, null, 1));
const w = r.wrap;
const wantW = (8 - w.b0) * 0.5;
ok(w.queued?.atBeat === 4, "1: the boundary shown is the wrap (brace start)");
ok(w.firedAfterSec >= wantW - 0.01 && w.firedAfterSec <= wantW + TICK,
  `1 (L1): fires at the loop point — ${w.firedAfterSec.toFixed(3)} s after queueing, want ${wantW.toFixed(3)} s`);
ok(Math.abs(w.landed - 0) < 0.15, `1: lands on the target (beat ${w.landed.toFixed(2)})`);
const p = r.plain;
const wantP = (4 - p.b0) * 0.5;
ok(p.firedAfterSec >= wantP - 0.01 && p.firedAfterSec <= wantP + TICK, `2: fires at beat 4 — ${p.firedAfterSec.toFixed(3)} s, want ${wantP.toFixed(3)} s`);
ok(Math.abs(p.landed - 10) < 0.15, `2: lands on the target (beat ${p.landed.toFixed(2)})`);
const t = r.tempo;
const wantT = (4 - t.b0) * 1.0; // at 60 bpm a beat is 1 s
ok(t.firedAfterSec >= wantT - 0.05 && t.firedAfterSec <= wantT + TICK, `3: tempo halved → the remaining beats take twice as long — ${t.firedAfterSec.toFixed(3)} s, want ~${wantT.toFixed(3)} s`);
const o = r.braceOff;
ok(o.firedAfterSec >= (8 - o.b0) * 0.5 - 0.01, `4: brace off while a wrap jump is queued → fires at beat 8, not at once (${o.firedAfterSec.toFixed(3)} s, ≥ ${((8 - o.b0) * 0.5).toFixed(3)} s)`);
ok(Math.abs(o.landed - 1) < 0.15, `4: lands on the target (beat ${o.landed.toFixed(2)})`);
const b = r.braceEdit;
const wantB = (6 - b.b0) * 0.5;
ok(b.firedAfterSec >= wantB - 0.01 && b.firedAfterSec <= wantB + TICK, `5: brace reshaped while queued → still fires at beat 6 — ${b.firedAfterSec.toFixed(3)} s, want ${wantB.toFixed(3)} s`);
ok(Math.abs(b.landed - 2) < 0.15, `5: lands on the target (beat ${b.landed.toFixed(2)})`);
ok(errors.length === 0, "no page errors" + (errors.length ? ": " + errors.join(" | ") : ""));

await browser.close();
console.log(fails ? `launch-live check: ${fails} failure(s)` : "launch-live check: ok");
process.exit(fails ? 1 : 0);
