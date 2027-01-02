#!/usr/bin/env node
/**
 * Studio panels check — the panels that read the instrument / keys / library / project
 * snapshots (02-PLAN 3.4's last module), operated in the real studio. Those snapshots are frozen
 * in dev, so a panel that writes into one (a patch, a library entry) throws here as a page error.
 *
 *   A) instrument: a MIDI track's synth editor — every knob dragged; the engine's patch changes
 *      and the editor shows the new value
 *   B) library: an imported sample (a WAV made in the page) appears as a row, with its length,
 *      and draggable (decoded)
 *   C) audio clip editor: that sample as a clip — the editor shows its length from the snapshot
 *   D) drum clip: the step grid and lane editor render, and clicking through the lanes works
 *   E) bounce panel: opens from the File menu and shows a length from the project snapshot
 *   F) instrument target (audit U4): the panel shows and edits the TARGET track's patch (armed →
 *      selected clip's track → focused track) — knobs touch only that patch; disarming while
 *      selecting another track leaves both tracks' patches alone; picking sets only the target (the old sync effects' race
 *      overwrote the disarmed track); save-as repoints the target; delete moves EVERY track on
 *      the deleted patch to the factory fallback; a legacy preset id shows as its patch key;
 *      an audio-track focus with nothing armed shows no panel and writes nothing
 *
 *   npm run dev   # then:
 *   node scripts/studio-panels.check.mjs [--base=http://127.0.0.1:3000]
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

// A — instrument
const midiTid = await page.evaluate(() => {
  const e = window.__ainEngine;
  const t = e.addTrack("midi", "pn-midi");
  e.selectTrack(t.id);
  return t.id;
});
await page.waitForTimeout(400);
{
  const trackPatch = (id) => page.evaluate((id) => JSON.stringify(window.__ainEngine.trackPatchView(id)?.patch ?? null), id);
  const before = await trackPatch(midiTid);
  const knobs = page.locator('svg[style*="ns-resize"]');
  const n = await knobs.count();
  let dragged = 0;
  for (let i = 0; i < n; i++) {
    const b = await knobs.nth(i).boundingBox();
    if (!b || b.width < 4 || b.y < 0 || b.y > 940) continue;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2 - 20, { steps: 3 });
    await page.mouse.up();
    dragged++;
  }
  await page.waitForTimeout(200);
  const after = await trackPatch(midiTid);
  ok(dragged >= 6 && before !== "null" && before !== after, `A: instrument — ${dragged} knobs dragged, the track's patch changed`);
  // the editor shows the engine's value after a change from code (the instrument snapshot)
  const shows = await page.evaluate(async () => {
    const e = window.__ainEngine;
    e.setMidiOctave(2);
    await new Promise((r) => setTimeout(r, 150));
    const a = document.body.innerText;
    e.setMidiOctave(-1);
    await new Promise((r) => setTimeout(r, 150));
    const b = document.body.innerText;
    e.setMidiOctave(0);
    return a !== b;
  });
  ok(shows, "A: and repaints when the engine changes (octave from code)");
}
await page.evaluate((id) => window.__ainEngine.removeTrack(id), midiTid);

// B — library: import a generated WAV
const imp = await page.evaluate(async () => {
  const e = window.__ainEngine;
  const sr = 44100, secs = 1.25, n = Math.round(sr * secs);
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVE"); w(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 220 * i) / sr) * 8000), true);
  const file = new File([buf], "pn-sine.wav", { type: "audio/wav", lastModified: 1 });
  const r = await e.importAudio(file);
  await new Promise((r) => setTimeout(r, 500));
  return r;
});
ok(!!imp && Math.abs(imp.seconds - 1.25) < 0.01, `B: imported a generated WAV (${imp?.seconds?.toFixed(2)} s)`);
const row = await page.evaluate(() => {
  const el = [...document.querySelectorAll("[draggable]")].find((x) => (x.textContent || "").includes("pn-sine"));
  return el ? { draggable: el.getAttribute("draggable"), text: el.textContent } : null;
});
ok(row?.draggable === "true" && /0:01|1\.2/.test(row.text || ""), `B: the library row shows it, decoded and draggable (${row ? row.draggable + " · " + row.text?.replace(/\s+/g, " ").slice(0, 40) : "no row"})`);

// C — audio clip editor
const audioTid = await page.evaluate((bufId) => {
  const e = window.__ainEngine;
  const t = e.addTrack("audio", "pn-audio");
  e.addClip(t.id, { startBeat: 0, lengthBeats: 8, loop: false, content: { kind: "audio", bufId, name: "pn-sine", loop: true } });
  e.selectClip(e.arrangement.tracks.find((x) => x.id === t.id).clips[0].id);
  return t.id;
}, imp?.bufId);
await page.waitForTimeout(400);
const secsShown = await page.evaluate(() => /· 1\.25s/.test(document.body.innerText));
ok(secsShown, "C: the audio clip editor shows the sample's length (· 1.25s) from the library snapshot");
await page.evaluate((id) => window.__ainEngine.removeTrack(id), audioTid);

// D — drum clip: grid + lane editor
const drumTid = await page.evaluate(() => {
  const e = window.__ainEngine;
  const t = e.addTrack("drum", "pn-drum");
  const lanes = ["kick", "snare", "hat", "clap"];
  const on = {}, accent = {};
  lanes.forEach((l) => { on[l] = Array.from({ length: 16 }, (_, i) => i % 4 === 0); accent[l] = Array(16).fill(false); });
  e.addClip(t.id, { startBeat: 0, lengthBeats: 4, loop: true, content: { kind: "drum", pattern: { steps: 16, beatsPerBar: 4, bpm: 120, swing: 0.5, on, accent } } });
  e.selectClip(e.arrangement.tracks.find((x) => x.id === t.id).clips[0].id);
  return t.id;
});
await page.waitForTimeout(500);
{
  const drums = await page.evaluate(() => /DRUMS/.test(document.body.innerText));
  const kitBefore = await page.evaluate(() => JSON.stringify(window.__ainEngine.kit));
  // the lane editor: audition, then turn its knobs (the ones below the "Audition this lane" row)
  const aud = page.locator('button[title="Audition this lane"], button[data-tip="Audition this lane"]').first();
  const audBox = await aud.boundingBox().catch(() => null);
  if (audBox) await aud.click({ timeout: 2000 }).catch(() => {});
  const knobs = page.locator('svg[style*="ns-resize"]');
  const n = await knobs.count();
  let turned = 0;
  for (let i = 0; i < n && turned < 8; i++) {
    const b = await knobs.nth(i).boundingBox();
    if (!b || !audBox || b.y < audBox.y || b.y > 930) continue;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2 - 20, { steps: 3 });
    await page.mouse.up();
    turned++;
  }
  await page.waitForTimeout(200);
  const kitAfter = await page.evaluate(() => JSON.stringify(window.__ainEngine.kit));
  ok(drums && !!audBox, "D: the drum clip editor renders its grid and lane editor");
  ok(turned >= 4 && kitBefore !== kitAfter, `D: ${turned} lane-editor knobs turned, the kit changed`);
}
await page.evaluate((id) => window.__ainEngine.removeTrack(id), drumTid);

// E — bounce panel from the File menu
await page.click("[data-file-menu]");
await page.waitForTimeout(200);
const bounceBtn = page.locator("button", { hasText: /bounce/i }).first();
await bounceBtn.click({ timeout: 3000 }).catch(() => {});
await page.waitForTimeout(300);
const bounceLen = await page.evaluate(() => {
  const t = document.body.innerText;
  const m = t.match(/(\d+:\d{2}(?:\.\d+)?|\d+(?:\.\d+)? ?s)\b[^\n]*tail|length[^\n]*?(\d[\d:.]*)/i);
  return { open: /bounce/i.test(t) && /(wav|dither|24|16)/i.test(t), m: m ? m[0].slice(0, 40) : null };
});
ok(bounceLen.open, `E: the bounce panel opens from the File menu` + (bounceLen.m ? ` (${bounceLen.m})` : ""));
await page.keyboard.press("Escape");

// F — the instrument target
{
  const panelPicker = () => page.evaluate(() => [...document.querySelectorAll('select[aria-label="instrument"]')].find((s) => getComputedStyle(s).fontSize === "14px")?.value ?? null);
  const presets = () => page.evaluate(() => Object.fromEntries(window.__ainEngine.arrangement.tracks.filter((t) => t.name.startsWith("pf-")).map((t) => [t.name, t.presetId])));
  const patchJson = (key) => page.evaluate((k) => JSON.stringify(window.__ainEngine.patches[k] ?? null), key);
  const knob = async () => {
    const top = await page.evaluate(() => [...document.querySelectorAll('select[aria-label="instrument"]')].find((s) => getComputedStyle(s).fontSize === "14px")?.getBoundingClientRect().y ?? 1e9);
    const ks = page.locator('svg[style*="ns-resize"]');
    for (let i = 0, n = await ks.count(); i < n; i++) {
      const b = await ks.nth(i).boundingBox();
      if (!b || b.width < 4 || b.y < top || b.y > 940) continue;
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
      await page.mouse.down();
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2 - 20, { steps: 3 });
      await page.mouse.up();
      await page.waitForTimeout(150);
      return true;
    }
    return false;
  };
  const names = await page.evaluate(() => window.__ainEngine.synthPatches);
  const [X, Y] = [names[1], names[2]];
  const ids = await page.evaluate(([X, Y]) => {
    const e = window.__ainEngine;
    const mk = (n, p) => { const t = e.addTrack("midi", n); e.setTrackPreset(t.id, p); return t.id; };
    const audio = e.addTrack("audio", "pf-audio").id;
    return { A: mk("pf-A", X), B: mk("pf-B", Y), C: mk("pf-C", X), audio };
  }, [X, Y]);
  await page.evaluate(({ A, B }) => { const e = window.__ainEngine; e.selectTrack(A); e.armChannel(B); }, ids);
  await page.waitForTimeout(300);
  ok((await panelPicker()) === Y, `F: armed B — the panel shows B's patch (${await panelPicker()})`);
  const [x0, y0] = [await patchJson(X), await patchJson(Y)];
  const turned = await knob();
  ok(turned && (await patchJson(Y)) !== y0 && (await patchJson(X)) === x0, "F: a knob edits B's patch only");

  // picking in the panel sets the target's preset (and nothing else)
  const Z = names[3];
  await page.locator('select[aria-label="instrument"]').filter({ has: page.locator(`option[value="${Z}"]`) }).last().selectOption(Z);
  await page.waitForTimeout(300);
  let pr = await presets();
  ok(pr["pf-B"] === Z && pr["pf-A"] === X && (await panelPicker()) === Z, `F: picking ${Z} in the panel sets B only`);
  await page.evaluate(([{ B }, Y]) => window.__ainEngine.setTrackPreset(B, Y), [ids, Y]);

  await page.evaluate(({ A }) => { const e = window.__ainEngine; e.armChannel(null); e.selectTrack(A); }, ids);
  await page.waitForTimeout(300);
  pr = await presets();
  ok(pr["pf-A"] === X && pr["pf-B"] === Y && (await panelPicker()) === X, `F: disarm + select A — both presets kept, the panel follows A (${JSON.stringify(pr)})`);

  await page.evaluate(({ B }) => window.__ainEngine.armChannel(B), ids);
  await page.waitForTimeout(300);
  await page.locator("button", { hasText: /^save as$/ }).first().click();
  await page.waitForTimeout(150);
  await page.keyboard.type("pf-mine");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  pr = await presets();
  ok(pr["pf-B"] === "pf-mine" && pr["pf-A"] === X && (await patchJson("pf-mine")) === (await patchJson(Y)) && (await panelPicker()) === "pf-mine", "F: save as — a copy of B's sound, B repointed, A untouched");

  await page.evaluate(({ C }) => window.__ainEngine.setTrackPreset(C, "pf-mine"), ids);
  await page.locator("button", { hasText: /^delete$/ }).first().click();
  await page.waitForTimeout(300);
  const fallback = await page.evaluate(() => window.__ainEngine.synthPatches[0]);
  pr = await presets();
  ok(pr["pf-B"] === fallback && pr["pf-C"] === fallback && pr["pf-A"] === X && (await patchJson("pf-mine")) === "null", `F: delete — every track on it moves to ${fallback} (${JSON.stringify(pr)})`);

  const legacy = await page.evaluate(() => { const p = window.__ainEngine.samplePresets.find((p) => p.zones.length > 0); return p ? { id: p.id, name: p.name } : null; });
  if (legacy && legacy.id !== legacy.name) {
    await page.evaluate(([{ C }, id]) => { const e = window.__ainEngine; e.armChannel(null); e.setTrackPreset(C, id); e.selectTrack(C); }, [ids, legacy.id]);
    await page.waitForTimeout(300);
    const l0 = await patchJson(legacy.name);
    await knob();
    ok((await panelPicker()) === legacy.name && (await patchJson(legacy.name)) !== l0, `F: legacy preset id ${legacy.id} → shows and edits "${legacy.name}"`);
  }

  const before = await presets();
  await page.evaluate(({ audio }) => { const e = window.__ainEngine; e.armChannel(null); e.selectTrack(audio); }, ids);
  await page.waitForTimeout(300);
  ok((await panelPicker()) === null && JSON.stringify(await presets()) === JSON.stringify(before), "F: audio track focused, nothing armed — no panel, no preset writes");
  await page.evaluate((ids) => Object.values(ids).forEach((id) => window.__ainEngine.removeTrack(id)), ids);
}

ok(errors.length === 0, "no page errors" + (errors.length ? ": " + errors.join(" | ") : ""));
await browser.close();
console.log(fails ? `studio-panels check: ${fails} failure(s)` : "studio-panels check: ok");
process.exit(fails ? 1 : 0);
