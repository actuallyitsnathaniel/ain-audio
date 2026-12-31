#!/usr/bin/env node
/**
 * Record take check (03-STATE-MACHINES §7) — the real engine in Chromium, with Chromium's fake
 * microphone (a beep) as the input. `record-arming.check.mjs` covers the arming paths; this
 * covers the takes themselves, sampling the invariant the whole time:
 *
 *   a take exists ⇒ the arrangement is playing   (and the engine asserts it in dev — any
 *   violation would surface as a page error)
 *
 *   F) audio take with a 1-bar count-in: no capture during the count-in, capture after; ■ bakes
 *      a clip onto the armed track that starts at the downbeat and spans what was played
 *   G) ● during an audio take finishes it and keeps the transport playing
 *   H) MIDI take: a note held after the count-in is committed at the stop beat
 *   I) the lab player's play during a take ends the take first (one owner of `sum`)
 *   J) a bounce started during a take ends the take first
 *
 *   npm run dev   # then:
 *   node scripts/record-take.check.mjs [--base=http://127.0.0.1:3000]
 *   CHROME=/path/to/chrome node scripts/record-take.check.mjs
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
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(base + "/studio", { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => !!window.__ainEngine?.studioOpen, null, { timeout: 30000 });

const r = await page.evaluate(async () => {
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const e = window.__ainEngine; // the app's own instance — never import a second copy
  for (let i = 0; i < 100 && e.saveStatus === "hydrating"; i++) await sleep(20);
  await e.newProject();
  e.arrangement.bpm = 120; // 0.5 s per beat
  e.arrangement.beatsPerBar = 4;
  e.arrangement.loop = { on: false, start: 0, end: 4 };
  e.arrangement.tracks = [];
  await e.ensureCtx().resume();

  // the invariant, sampled every 10 ms for the whole run
  let violations = 0;
  let samples = 0;
  const sampler = setInterval(() => {
    samples++;
    if (e.recording && !(e.sequencePlaying && e.arrangeMode)) violations++;
  }, 10);
  const out = {};
  const clipsOn = (id) => e.arrangement.tracks.find((t) => t.id === id)?.clips ?? [];

  // F) audio take, 1-bar count-in
  const au = e.addTrack("audio", "mic");
  e.armChannel(au.id);
  e.countInBars = 1;
  e.setInsertBeat(0);
  e.toggleRecord(); // arms; the fake mic answers
  for (let i = 0; i < 200 && !e.recording; i++) await sleep(10);
  await sleep(300); // inside the 2 s count-in
  const inCountIn = { state: structuredClone(e.recordState()), chunks: e._recChunks.length };
  await sleep(2400); // past the downbeat, ~0.5 s of take
  const capturingNow = { state: structuredClone(e.recordState()), chunks: e._recChunks.length };
  await sleep(1000);
  e.stopArrangementToStart();
  await sleep(100);
  const fClips = clipsOn(au.id);
  out.F = {
    inCountIn, capturingNow, after: e.recordState().tag, playing: e.sequencePlaying,
    clips: fClips.map((c) => ({ start: c.startBeat, len: c.lengthBeats, kind: c.content.kind })),
  };

  // G) ● mid-take finishes it, transport keeps playing
  e.countInBars = 0;
  e.setInsertBeat(0);
  e.toggleRecord();
  for (let i = 0; i < 200 && !e.recording; i++) await sleep(10);
  await sleep(600);
  e.toggleRecord(); // finish
  await sleep(50);
  out.G = { recording: e.recording, playing: e.sequencePlaying && e.arrangeMode, clips: clipsOn(au.id).length };
  e.stopArrangementToStart();
  await sleep(100);

  // H) MIDI take: note held after the count-in, committed at the stop beat
  const mt = e.addTrack("midi", "keys");
  e.armChannel(mt.id);
  e.countInBars = 1;
  e.setInsertBeat(0);
  e.toggleRecord();
  const tState = structuredClone(e.recordState());
  await sleep(2300); // past the 2 s count-in
  e.noteOn(60, 0.9, mt.id);
  await sleep(1000); // hold ~2 beats
  e.stopArrangementToStart();
  await sleep(100);
  const notes = clipsOn(mt.id).flatMap((c) => (c.content.kind === "midi" ? c.content.clip.notes : []));
  out.H = { tState, after: e.recordState().tag, notes: notes.map((n) => ({ p: n.pitch, s: n.start, l: n.length })) };
  e.noteOff(60, true, mt.id);

  // I) lab play during a take ends the take first
  e.countInBars = 0;
  e.toggleRecord();
  await sleep(300);
  const iWas = e.recording;
  await e.play();
  await sleep(100);
  out.I = { wasRecording: iWas, recording: e.recording, seq: e.sequencePlaying, lab: e.playing };
  e.pause();

  // J) a bounce during a take ends the take first
  e.toggleRecord();
  await sleep(300);
  const jWas = e.recording;
  await e.renderMixOffline({ range: "full" });
  out.J = { wasRecording: jWas, recording: e.recording, tp: e.transportState().tag };

  clearInterval(sampler);
  out.samples = samples;
  out.violations = violations;
  return out;
});

let fails = 0;
const ok = (c, m) => {
  console.log((c ? "ok:   " : "FAIL: ") + m);
  if (!c) fails++;
};
console.log(JSON.stringify(r, null, 1));
const F = r.F;
ok(F.inCountIn.state.tag === "taking" && F.inCountIn.state.capturing === false && F.inCountIn.chunks === 0,
  "F: during the count-in the take is open but not capturing (no chunks)");
ok(F.capturingNow.state.capturing === true && F.capturingNow.chunks > 0, "F: past the downbeat it captures");
ok(F.after === "idle" && !F.playing, "F: ■ ends the take and the transport");
const clip = F.clips[0];
ok(F.clips.length === 1 && clip.kind === "audio", "F: one audio clip baked onto the armed track");
ok(clip && clip.start < 0.3, `F: the clip starts at the downbeat (beat ${clip?.start.toFixed(3)}, latency-compensated)`);
ok(clip && clip.len > 2 && clip.len < 4.5, `F: the clip spans what was played (~3 beats: ${clip?.len.toFixed(2)})`);
ok(!r.G.recording && r.G.playing && r.G.clips === 2, "G: ● mid-take bakes it and the transport keeps playing");
ok(r.H.tState.tag === "taking" && r.H.tState.mode === "midi", "H: MIDI take opens without arming");
const n = r.H.notes.find((x) => x.p === 60);
ok(r.H.after === "idle" && n && n.l > 1.4 && n.l < 2.6, `H: the held note is committed at the stop beat (length ${n?.l.toFixed(2)} beats)`);
ok(r.I.wasRecording && !r.I.recording && !r.I.seq && r.I.lab, "I: lab play ends the take and the arrangement, then plays");
ok(r.J.wasRecording && !r.J.recording && r.J.tp === "stopped", "J: a bounce ends the take first");
ok(r.samples > 300 && r.violations === 0, `take ⇒ arrangement playing, every sample (${r.violations}/${r.samples} violations)`);
ok(errors.length === 0, "no page errors (the dev assertions throw)" + (errors.length ? ": " + errors.join(" | ") : ""));

await browser.close();
console.log(fails ? `record-take check: ${fails} failure(s)` : "record-take check: ok");
process.exit(fails ? 1 : 0);
