#!/usr/bin/env node
/**
 * AudioContext lifecycle check (03-STATE-MACHINES §1) — the real engine in Chromium.
 *
 * The browser decides when a context is interrupted or loses its device, and there's no public
 * API to make it happen. So this drives the app's live context the way the browser would: it
 * overrides `ctx.state`, fires `statechange` / `error` on the context itself, and makes
 * `resume()` reject. Everything the engine does in response is the real code path.
 *
 *   A) interruption while the arrangement plays → transport stops, cursor kept where it
 *      stopped, "interrupted" nudge
 *   B) play pressed during the interruption (resume rejects, as Chromium does) → still
 *      interrupted, not failed; transport doesn't stay "playing" on a dead clock
 *   C) the OS gives the device back → running, nudge cleared, play works
 *   D) a real ctx.suspend() under playback (the browser pausing us) → stops; play resumes it
 *   E) resume() rejects from suspended → failed + "couldn't start" nudge; play again recovers
 *   F) device error (Chromium's `error` event) → stops, output nudge, one recovery resume
 *   + no page errors (illegal transitions throw in dev)
 *
 *   npm run dev   # then:
 *   node scripts/context-lifecycle.check.mjs [--base=http://127.0.0.1:3000]
 *   CHROME=/path/to/chrome node scripts/context-lifecycle.check.mjs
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

const res = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const engine = window.__ainEngine; // the app's own instance — never import a second copy
  const ctx = engine.ensureCtx();
  await ctx.resume();
  await sleep(50);
  const out = [];
  const snap = (label) => {
    const s = engine.contextState();
    const r = {
      label,
      phase: s.phase,
      error: s.error,
      playing: engine.sequencePlaying,
      beat: engine.insertBeat,
      nudges: engine.audioNudges.map((n) => n.id),
      schedTimer: !!engine._schedTimer, // the scheduler only runs while the transport plays
    };
    out.push(r);
    return r;
  };
  // what the browser would do
  const fakeState = (st) =>
    Object.defineProperty(ctx, "state", { configurable: true, get: () => st });
  const realState = () => delete ctx.state; // own property gone → the prototype getter again
  // a real interruption also stops the clock: currentTime holds still until it's over
  const freezeClock = () => {
    const t = ctx.currentTime;
    Object.defineProperty(ctx, "currentTime", { configurable: true, get: () => t });
  };
  const thawClock = () => delete ctx.currentTime;
  const fire = (type) => ctx.dispatchEvent(new Event(type));
  const rejectResume = (err) => {
    ctx.resume = () => Promise.reject(err);
  };
  const realResume = () => delete ctx.resume;

  snap("start");
  engine.playArrangement(0);
  await sleep(500);
  snap("playing");

  // A) interrupted under playback
  freezeClock();
  fakeState("interrupted");
  fire("statechange");
  await sleep(50);
  snap("A interrupted");

  // B) play during the interruption: resume() rejects
  rejectResume(new DOMException("context is interrupted", "InvalidStateError"));
  const tPress = performance.now();
  let tStopped = null;
  const watch = () => {
    if (!engine.sequencePlaying) tStopped = performance.now();
    else requestAnimationFrame(watch);
  };
  engine.playArrangement(engine.insertBeat);
  watch();
  await sleep(150);
  snap("B play while interrupted").refusedMs = tStopped === null ? null : tStopped - tPress;

  // C) device handed back
  realResume();
  thawClock();
  realState();
  fire("statechange");
  await sleep(50);
  snap("C resumed");
  engine.playArrangement(0);
  await sleep(400);
  snap("C playing again");

  // D) the browser pauses the context (real suspend)
  await ctx.suspend();
  await sleep(100);
  snap("D suspended");
  engine.playArrangement(0);
  await sleep(400);
  snap("D play again");

  // E) resume rejects from suspended
  await ctx.suspend();
  await sleep(100);
  rejectResume(new Error("blocked by test"));
  engine.playArrangement(0);
  await sleep(150);
  snap("E resume failed");
  realResume();
  engine.playArrangement(0);
  await sleep(400);
  snap("E play again");

  // F) device error: the context drops to suspended and fires `error`
  engine.dismissNudge("outputSink");
  fakeState("suspended");
  fire("statechange");
  fire("error");
  realState(); // so the engine's recovery resume() sees the context come back
  await sleep(300);
  snap("F after device error");

  engine.stopArrangement();
  return out;
});

let fails = 0;
const ok = (c, m) => {
  console.log((c ? "ok:   " : "FAIL: ") + m);
  if (!c) fails++;
};
const at = (l) => res.find((r) => r.label === l);
for (const r of res) console.log("  ", JSON.stringify(r));

ok(at("start").phase === "running", "context starts running");
ok(at("playing").playing && at("playing").beat === 0, "arrangement plays from 0");
const A = at("A interrupted");
ok(A.phase === "interrupted" && !A.playing, "A: interruption stops the transport");
ok(A.beat > 0.2, `A: cursor kept where the clock stopped (beat ${A.beat.toFixed(2)})`);
ok(A.nudges.includes("ctxInterrupted"), "A: interrupted nudge shown");
const B = at("B play while interrupted");
ok(Math.abs(B.beat - A.beat) < 1e-9, `B: the refused play leaves the cursor alone (${A.beat.toFixed(2)} → ${B.beat.toFixed(2)})`);
ok(B.refusedMs !== null && B.refusedMs < 50, `B: the refused play is stopped promptly (${B.refusedMs?.toFixed(1)} ms)`);
ok(B.phase === "interrupted" && !B.error, "B: rejected resume while interrupted → still interrupted, no failure");
ok(!B.playing, "B: transport not left playing on a dead clock");
ok(!B.nudges.includes("ctxFailed"), "B: no 'couldn't start' nudge");
const C = at("C resumed");
ok(C.phase === "running" && !C.nudges.includes("ctxInterrupted"), "C: running again, nudge cleared");
ok(at("C playing again").playing, "C: play works after the interruption");
const D = at("D suspended");
ok(D.phase === "suspended" && !D.playing && D.nudges.includes("ctxPaused"), "D: browser suspend stops playback + nudge");
const D2 = at("D play again");
ok(D2.phase === "running" && D2.playing && !D2.nudges.includes("ctxPaused"), "D: play resumes the context");
const E = at("E resume failed");
ok(E.phase === "failed" && E.error === "blocked by test", "E: resume rejection → failed, error kept");
ok(!E.playing && E.nudges.includes("ctxFailed"), "E: stopped + 'couldn't start' nudge");
const E2 = at("E play again");
ok(E2.phase === "running" && E2.playing && !E2.nudges.includes("ctxFailed"), "E: play again retries and recovers");
const F = at("F after device error");
ok(!F.playing, "F: device error stops the transport");
ok(F.nudges.includes("outputSink"), "F: output nudge shown");
ok(F.phase === "running" && F.error === null, "F: the recovery resume brings it back");
for (const r of res)
  ok(r.schedTimer === r.playing, `${r.label}: scheduler timer ${r.schedTimer ? "running" : "off"} ⇔ transport ${r.playing ? "playing" : "stopped"}`);
ok(errors.length === 0, "no page errors" + (errors.length ? ": " + errors.join(" | ") : ""));

await browser.close();
console.log(fails ? `context-lifecycle check: ${fails} failure(s)` : "context-lifecycle check: ok");
process.exit(fails ? 1 : 0);
