#!/usr/bin/env node
/**
 * Record arming check (audit R1) — drives the real engine in Chromium.
 *
 * getUserMedia is delayed 600 ms to stand in for the permission prompt, then:
 *   A) RECORD, RECORD again while arming → exactly one take (one undo step)
 *   B) RECORD, STOP while arming        → no take starts once input resolves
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
const page = await browser.newPage();
await page.goto(base + "/", { waitUntil: "domcontentloaded" });

const res = await page
  .evaluate(async (base) => {
    const { engine } = await import(base + "/src/daw/engine.ts");
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      await sleep(600); // the "permission prompt"
      return gum(c);
    };
    const track = engine.addTrack("audio");
    engine.armChannel(track.id);

    // A) double press while arming
    const undo0 = engine._undo.length;
    engine.toggleRecord();
    const armingAfterFirst = !!engine.recordArming;
    engine.toggleRecord(); // second press during the prompt
    await sleep(1500);
    const A = {
      armingAfterFirst,
      recording: engine.recording,
      undoSteps: engine._undo.length - undo0,
    };
    engine.stopSequence();
    await sleep(300);

    // B) stop while arming
    const undo1 = engine._undo.length;
    engine.toggleRecord();
    engine.stopSequence();
    await sleep(1500);
    const B = {
      recording: engine.recording,
      playing: engine.sequencePlaying,
      arming: !!engine.recordArming,
      undoSteps: engine._undo.length - undo1,
    };
    engine.stopSequence();
    return { A, B };
  }, base)
  .catch((e) => ({ error: String(e) }));

await browser.close();
console.log(JSON.stringify(res, null, 1));
const fails = [];
if (res.error) fails.push(res.error);
else {
  if (!res.A.armingAfterFirst) fails.push("A: recordArming not set while awaiting input");
  if (!res.A.recording) fails.push("A: take never started");
  if (res.A.undoSteps !== 1) fails.push(`A: expected 1 take, got ${res.A.undoSteps} undo steps`);
  if (res.B.recording || res.B.playing) fails.push("B: take/transport started after STOP during arming");
  if (res.B.arming) fails.push("B: still arming after STOP");
  if (res.B.undoSteps !== 0) fails.push(`B: expected no take, got ${res.B.undoSteps} undo steps`);
}
if (fails.length) {
  console.error("FAIL\n  " + fails.join("\n  "));
  process.exit(1);
}
console.log("record-arming check: ok");
