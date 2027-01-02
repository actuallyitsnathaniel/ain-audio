#!/usr/bin/env node
/**
 * UI snapshots check (02-PLAN 3.4) — the real studio UI in Chromium, reading the transport
 * through `useTransport()` instead of engine fields.
 *
 *   A) clicking ▶ in the playback pane flips it to ⏸ and back (UI → engine → snapshot → UI)
 *   B) an engine-side change with no click re-renders it (engine event → snapshot → UI)
 *   C) the metronome and follow toggles repaint
 *   D) the bounce state reaches the File menu while a render runs
 *   JLM's project page (/projects/jlm — where the lab player lives), through `useLab()` /
 *   `useTransport()`:
 *   E) the A/B dial's A · MIX / B · MASTER buttons follow the engine's wet position
 *   F) loading JLM: either it decodes (▶ → ⏸, the top bar's mini transport appears, level match
 *      toggles) or this Chromium can't decode AAC and the error banner shows the engine's error —
 *      both prove the snapshot reaches the UI; which one happened is printed
 *   G) a track whose files are missing: the error banner shows the engine's error
 *   The arrangement (useArrangement / useEdit — a copy-mode snapshot over a tree mutated in place):
 *   H) addTrack / renameTrack from code repaint the track headers
 *   I) armChannel flips the header's arm button
 *   J) setArrangementBpm repaints the tempo knob
 *   K) removeTrack removes the header
 *   The mixer (useMixer — a value-compared snapshot of the master fader, limiter, FX chains):
 *   L) setMasterVol from code repaints the master fader's dB readout
 *   M) addTrackDevice from code shows the device in that track's open FX panel
 *   The session (useSession — rebuilt once per event; live metrics written straight to the DOM):
 *   N) a latency pref change repaints the status strip
 *   O) the prefs panel's system tab: its live UI-frame readout and the "struggling" warning
 *      follow the engine's frame average with nothing else in the panel re-rendering
 *   P) the prefs panel closes on Esc and on a click outside
 *   The keyboard / grid settings (useKeys):
 *   Q) setSnapBeats from code repaints the grid menu's summary
 *   R) setMidiKeys from code repaints the "keys" toggle
 *   S) setRollSnapBeats from code repaints the piano roll's note-grid select (it used to rely
 *      on its parent happening to re-render on the same event; now it subscribes itself)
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

// ── the arrangement, through `useArrangement()` / `useEdit()` ──
// The engine edits its arrangement tree IN PLACE; the copy-mode snapshot must still see
// every edit (a same-reference snapshot would never re-render).
const headerText = (name) =>
  page.evaluate((n) => [...document.querySelectorAll('button[title="rename"], button[data-tip="rename"]')].some((b) => b.textContent?.trim() === n), name);
const tid = await page.evaluate(() => window.__ainEngine.addTrack("midi", "chk-arr-a").id);
await page.waitForTimeout(120);
ok(await headerText("chk-arr-a"), "H: addTrack from code → a new track header renders");
await page.evaluate((id) => window.__ainEngine.renameTrack(id, "chk-arr-b"), tid);
await page.waitForTimeout(120);
ok((await headerText("chk-arr-b")) && !(await headerText("chk-arr-a")), "H: renameTrack (an in-place edit) → the header repaints");
const armedOf = () =>
  page.evaluate(() => {
    const b = [...document.querySelectorAll('button[title="rename"], button[data-tip="rename"]')].find((x) => x.textContent?.trim() === "chk-arr-b");
    return b?.parentElement?.querySelector("button[aria-pressed]")?.getAttribute("aria-pressed") ?? null;
  });
await page.evaluate((id) => window.__ainEngine.armChannel(id), tid);
await page.waitForTimeout(120);
const armedOn = await armedOf();
await page.evaluate(() => window.__ainEngine.armChannel(null));
await page.waitForTimeout(120);
const armedOff = await armedOf();
ok(armedOn === "true" && armedOff === "false", `I: armChannel → the arm button follows (${armedOn} → ${armedOff})`);
const hasTempo = (v) => page.evaluate((s) => document.body.innerText.split(/\s+/).includes(s), String(v));
await page.evaluate(() => window.__ainEngine.setArrangementBpm(173));
await page.waitForTimeout(120);
ok(await hasTempo(173), "J: setArrangementBpm(173) → the tempo knob reads 173");
await page.evaluate((id) => window.__ainEngine.removeTrack(id), tid);
await page.waitForTimeout(120);
ok(!(await headerText("chk-arr-b")), "K: removeTrack → the header goes away");
await page.evaluate(() => window.__ainEngine.setArrangementBpm(120));

// ── the mixer, through `useMixer()` ──
const masterDb = () =>
  page.evaluate(() => {
    const m = [...document.querySelectorAll("span")].find((x) => x.textContent?.trim() === "master");
    const row = m?.closest("div.flex.flex-col");
    return row?.querySelector('span[title="click to type dB"], span[data-tip="click to type dB"]')?.textContent?.trim() ?? null;
  });
const vol0 = await page.evaluate(() => window.__ainEngine.masterVol);
await page.evaluate(() => window.__ainEngine.setMasterVol(0.25));
await page.waitForTimeout(200);
const dbA = await masterDb();
await page.evaluate(() => window.__ainEngine.setMasterVol(1));
await page.waitForTimeout(200);
const dbB = await masterDb();
await page.evaluate((v) => window.__ainEngine.setMasterVol(v), vol0);
ok(dbA !== null && dbB !== null && dbA !== dbB && /12/.test(dbA), `L: setMasterVol → the master fader readout repaints (${dbA} → ${dbB})`);

const fxTid = await page.evaluate(() => window.__ainEngine.addTrack("midi", "chk-mix").id);
await page.waitForTimeout(150);
await page.evaluate(() => {
  const b = [...document.querySelectorAll('button[title="rename"], button[data-tip="rename"]')].find((x) => x.textContent?.trim() === "chk-mix");
  const fx = [...(b?.closest("div.flex.flex-col")?.parentElement?.querySelectorAll("button") ?? [])].find((x) => (x.getAttribute("title") || x.getAttribute("data-tip") || "").startsWith("track fx"));
  fx?.click();
});
await page.waitForTimeout(200);
const nDev = () => page.evaluate(() => document.querySelectorAll("[data-fxid]").length);
const d0 = await nDev();
await page.evaluate((id) => window.__ainEngine.addTrackDevice(id, "delay"), fxTid);
await page.waitForTimeout(200);
const d1 = await nDev();
ok(d1 === d0 + 1, `M: addTrackDevice → the open track FX panel shows it (${d0} → ${d1} devices)`);
await page.evaluate((id) => window.__ainEngine.removeTrack(id), fxTid);

// ── the session, through `useSession()` ──
const hasText = (re) => page.evaluate((src) => new RegExp(src).test(document.body.innerText), re.source);
const prefs0 = await page.evaluate(() => ({ ...window.__ainEngine.audioPrefs }));
await page.evaluate(() => window.__ainEngine.setAudioPrefs({ latencyMode: "manual", latencyMs: 77 }));
await page.waitForTimeout(200);
const l77 = await hasText(/~77 ms/);
await page.evaluate(() => window.__ainEngine.setAudioPrefs({ latencyMs: 91 }));
await page.waitForTimeout(200);
const l91 = await hasText(/~91 ms/);
ok(l77 && l91, `N: setAudioPrefs → the status strip's latency repaints (77: ${l77}, 91: ${l91})`);
await page.evaluate((p) => window.__ainEngine.setAudioPrefs({ latencyMode: p.latencyMode, latencyMs: p.latencyMs }), prefs0);

const prefsOpen = () => page.evaluate(() => !!document.querySelector('[role="dialog"][aria-label="audio preferences"]'));
await page.evaluate(() => window.__ainEngine.acceptAudioLimits()); // the panel opens behind the audio-limits prompt
await page.evaluate(() => document.querySelector("[data-audio-prefs-open]")?.click());
await page.waitForTimeout(300);
const opened = await prefsOpen();
await page.evaluate(() => [...document.querySelectorAll('[aria-label="audio preferences"] button')].find((b) => b.textContent?.trim() === "system")?.click());
await page.waitForTimeout(300);
const live = await page.evaluate(async () => {
  const el = [...document.querySelectorAll('[aria-label="audio preferences"] span')].find((s) => /^UI frames/.test(s.textContent || ""));
  if (!el) return { found: false };
  const first = el.textContent;
  // count React commits to the panel while the readout runs: the old panel re-rendered 4x/s
  let muts = 0;
  const panel = document.querySelector('[aria-label="audio preferences"]');
  const mo = new MutationObserver((l) => l.forEach((r) => { if (!el.contains(r.target) && r.target !== el) muts++; }));
  mo.observe(panel, { subtree: true, childList: true, characterData: true, attributes: true });
  await new Promise((r) => setTimeout(r, 1500));
  mo.disconnect();
  return { found: true, first, last: el.textContent, otherMutations: muts };
});
ok(opened && live.found && /UI frames ~[\d.]+ ms/.test(live.last || ""), `O: the system tab's live readout shows frame metrics (${live.last})`);
ok(live.otherMutations <= 4, `O: and nothing else in the panel churns while it runs (${live.otherMutations} other mutations in 1.5 s)`);
// slow frames → the readout changes and the live "struggling" warning appears, without a re-render
const slow = await page.evaluate(async () => {
  const e = window.__ainEngine;
  const panel = document.querySelector('[aria-label="audio preferences"]');
  const el = [...panel.querySelectorAll("span")].find((s) => /^UI frames/.test(s.textContent || ""));
  const warn = [...panel.querySelectorAll("li")].find((l) => /frame pacing is struggling/.test(l.textContent || ""));
  const before = el.textContent;
  const warnBefore = warn ? getComputedStyle(warn).display : "missing";
  const stop = setInterval(() => { for (let i = 0; i < 20; i++) e.sampleUiFrame(80); }, 30);
  await new Promise((r) => setTimeout(r, 1200));
  const after = el.textContent;
  const warnAfter = warn ? getComputedStyle(warn).display : "missing";
  clearInterval(stop);
  return { before, after, warnBefore, warnAfter };
});
ok(slow.before !== slow.after && slow.warnBefore === "none" && slow.warnAfter !== "none", `O: slow frames → the readout updates (${slow.after}) and the struggling warning shows (${slow.warnBefore} → ${slow.warnAfter})`);
await page.keyboard.press("Escape");
await page.waitForTimeout(200);
const escClosed = !(await prefsOpen());
await page.evaluate(() => document.querySelector("[data-audio-prefs-open]")?.click());
await page.waitForTimeout(300);
const reopened = await prefsOpen();
await page.mouse.click(8, 940); // far from the panel
await page.waitForTimeout(200);
const outsideClosed = !(await prefsOpen());
ok(opened && escClosed && reopened && outsideClosed, `P: the prefs panel opened (${opened}), closes on Esc (${escClosed}), reopens (${reopened}) and closes on a click outside (${outsideClosed})`);

// ── keyboard / grid settings, through `useKeys()` ──
const gridSummary = () =>
  page.evaluate(() => [...document.querySelectorAll("button, span")].map((x) => x.textContent?.trim() || "").find((t) => /^grid · /.test(t)) ?? null);
const snap0 = await page.evaluate(() => window.__ainEngine.snapBeats);
await page.evaluate(() => window.__ainEngine.setSnapBeats(4));
await page.waitForTimeout(150);
const gA = await gridSummary();
await page.evaluate(() => window.__ainEngine.setSnapBeats(0.5));
await page.waitForTimeout(150);
const gB = await gridSummary();
await page.evaluate((v) => window.__ainEngine.setSnapBeats(v), snap0);
ok(gA !== null && gB !== null && gA !== gB, `Q: setSnapBeats → the grid menu repaints (${gA} → ${gB})`);

const keysToggle = () =>
  page.evaluate(() => [...document.querySelectorAll("button")].map((b) => b.textContent?.trim() || "").find((t) => /^keys (on|off)$/.test(t)) ?? null);
const mk0 = await page.evaluate(() => window.__ainEngine.midiKeys);
await page.evaluate(() => window.__ainEngine.setMidiKeys(true));
await page.waitForTimeout(150);
const kOn = await keysToggle();
await page.evaluate(() => window.__ainEngine.setMidiKeys(false));
await page.waitForTimeout(150);
const kOff = await keysToggle();
await page.evaluate((v) => window.__ainEngine.setMidiKeys(v), mk0);
ok(kOn === "keys on" && kOff === "keys off", `R: setMidiKeys → the keys toggle repaints (${kOn} → ${kOff})`);

const rollTid = await page.evaluate(() => {
  const e = window.__ainEngine;
  const t = e.addTrack("midi", "chk-roll");
  e.addClip(t.id, { startBeat: 0, lengthBeats: 8, loop: false, content: { kind: "midi", clip: { bars: 2, beatsPerBar: 4, notes: [{ id: "r1", pitch: 60, start: 0, length: 1, vel: 0.8 }], autos: [] } } });
  e.selectClip(e.arrangement.tracks.find((x) => x.id === t.id).clips[0].id);
  return t.id;
});
await page.waitForTimeout(400);
const rollSel = () => page.evaluate(() => document.querySelector('select[aria-label="note grid"]')?.value ?? null);
const rs0 = await page.evaluate(() => window.__ainEngine.rollSnapBeats);
await page.evaluate(() => window.__ainEngine.setRollSnapBeats(0.5));
await page.waitForTimeout(150);
const rA = await rollSel();
await page.evaluate(() => window.__ainEngine.setRollSnapBeats(1));
await page.waitForTimeout(150);
const rB = await rollSel();
await page.evaluate((v) => window.__ainEngine.setRollSnapBeats(v), rs0);
ok(rA === "0.5" && rB === "1", `S: setRollSnapBeats → the piano roll's note-grid select repaints (${rA} → ${rB})`);
await page.evaluate((id) => window.__ainEngine.removeTrack(id), rollTid);

// ── JLM's project page: the lab player ──
await page.goto(base + "/projects/jlm", { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => !!window.__ainEngine, null, { timeout: 30000 });
await page.locator("text=A · MIX").first().waitFor({ timeout: 15000 });
const abCls = () =>
  page.evaluate(() => {
    const find = (t) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === t)?.className ?? "";
    return { a: find("A · MIX"), b: find("B · MASTER") };
  });
await page.evaluate(() => window.__ainEngine.setWet(0));
await page.waitForTimeout(100);
const e0 = await abCls();
await page.evaluate(() => window.__ainEngine.setWet(1));
await page.waitForTimeout(100);
const e1 = await abCls();
ok(e0.a !== e1.a && e0.b !== e1.b && e0.a !== e0.b, "E: A · MIX / B · MASTER follow setWet(0) / setWet(1)");

const labBtn = () =>
  page.evaluate(() => {
    const b = [...document.querySelectorAll('button[aria-label="play"], button[aria-label="pause"]')].find((x) => x.offsetParent);
    return b ? b.getAttribute("aria-label") + (b.querySelector(".play-spinner") ? "+loading" : "") : null;
  });
await page.evaluate(() => window.__ainEngine.ensureCtx());
await page.locator('button[aria-label="play"]').first().click();
await page.waitForFunction(() => window.__ainEngine.ready || window.__ainEngine.error, null, { timeout: 30000 });
await page.waitForTimeout(200);
const loaded = await page.evaluate(() => ({ ready: window.__ainEngine.ready, error: window.__ainEngine.error, playing: window.__ainEngine.playing }));
if (loaded.ready) {
  console.log("      (JLM decoded here — the playing path)");
  ok((await labBtn()) === "pause" && loaded.playing, "F: the lab's ▶ shows ⏸ once JLM plays");
  ok(await page.locator('button[aria-label="play / pause"]').first().isVisible(), "F: the top bar's mini transport appears once the lab is ready");
  await page.evaluate(() => window.__ainEngine.pause());
  await page.waitForTimeout(100);
  ok((await labBtn()) === "play", "F: pause() from code flips it back to ▶");
} else {
  console.log("      (this Chromium can't decode the AAC files — the error path: " + loaded.error + ")");
  const banner = await page.evaluate((err) => document.body.innerText.includes("⚠ " + err), loaded.error);
  ok(banner, "F: the error banner shows the engine's error");
}

// G) the error banner, whatever this Chromium decodes
const gErr = await page.evaluate(async () => {
  const e = window.__ainEngine;
  const bad = { id: "chk-missing", kind: "pair", title: "missing", subtitle: "", mixUrl: "/audio/nope-mix.m4a", masterUrl: "/audio/nope-master.m4a", notes: "", art: "" };
  e.pause();
  e.setTrackMeta(bad);
  await e.loadTrack(bad, { autoplay: false }).catch(() => {});
  for (let i = 0; i < 100 && !e.error; i++) await new Promise((r) => setTimeout(r, 20));
  return e.error;
});
await page.waitForTimeout(150);
const gShown = !!gErr && (await page.evaluate((err) => document.body.innerText.includes("⚠ " + err), gErr));
ok(gShown, `G: missing files → the error banner shows "${gErr}"`);

ok(warnings.length === 0, "no getSnapshot / update-loop warnings or page errors" + (warnings.length ? ": " + warnings.join(" | ") : ""));
await browser.close();
console.log(fails ? `ui-snapshots check: ${fails} failure(s)` : "ui-snapshots check: ok");
process.exit(fails ? 1 : 0);
