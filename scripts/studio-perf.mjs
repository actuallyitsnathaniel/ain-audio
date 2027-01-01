#!/usr/bin/env node
/**
 * Studio UI performance (docs/refactor/PERF.md, "Studio UI"). Not a CI gate — compare runs on
 * the same machine. Loads generated sessions (8×8×32, 16×16×40, 32×32×50 notes) into the real
 * engine and measures, at 1× and 4× CPU throttle (a phone stand-in):
 *   rename — renameTrack → the header repaints (median / worst of 15)
 *   take   — a 4 s MIDI take with notes: % of the main thread in long tasks, longest task,
 *            frames over 34 ms, worst frame
 * Dev server (StrictMode, dev React) overstates React's share; frame numbers in headless
 * Chromium (no GPU) are noisy — rename and busy % are the signal.
 *
 *   npm run dev   # then:
 *   npm run perf:studio [-- --base=http://127.0.0.1:3000]
 */
import { chromium } from "playwright";

const arg = process.argv.find((a) => a.startsWith("--base="));
const base = arg ? arg.slice(7) : "http://127.0.0.1:3000";
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ["--autoplay-policy=no-user-gesture-required", "--no-sandbox"],
});
const results = {};
for (const [label, tracks, clips, notes] of [
  ["small 2k notes", 8, 8, 32],
  ["medium 10k notes", 16, 16, 40],
  ["big 51k notes", 32, 32, 50],
]) {
  for (const throttle of [1, 4]) {
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
    await page.goto(base + "/studio", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => !!window.__ainEngine?.studioOpen, null, { timeout: 30000 });
    await page.evaluate(async ([T, C, N]) => {
      const e = window.__ainEngine;
      for (let i = 0; i < 100 && e.saveStatus === "hydrating"; i++) await new Promise((r) => setTimeout(r, 20));
      await e.ensureCtx().resume();
      const proto = structuredClone(e.addTrack("midi", "proto"));
      const doc = structuredClone(e.arrangement);
      doc.tracks = Array.from({ length: T }, (_, t) => ({
        ...structuredClone(proto), id: "bt" + t, name: "track " + t,
        clips: Array.from({ length: C }, (_, c) => ({
          id: "bc" + t + "-" + c, startBeat: c * 16, lengthBeats: 16, loop: false,
          content: { kind: "midi", clip: { bars: 4, beatsPerBar: 4, notes: Array.from({ length: N }, (_, j) => ({ id: "n" + t + "-" + c + "-" + j, pitch: 48 + (j % 24), start: (j * 0.25) % 16, length: 0.25, vel: 0.8 })), autos: [] } },
        })),
      }));
      e.applyStoredArrangement(doc);
      e.emit?.("arrange");
      await new Promise((r) => setTimeout(r, 1500));
    }, [tracks, clips, notes]);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: throttle });
    await page.waitForTimeout(500);

    const r = await page.evaluate(async () => {
      const e = window.__ainEngine;
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const rename = [];
      const btn = (name) => [...document.querySelectorAll('button[title="rename"], button[data-tip="rename"]')].some((b) => b.textContent?.trim() === name);
      for (let i = 0; i < 15; i++) {
        const name = "track 0 r" + i;
        const t0 = performance.now();
        e.renameTrack("bt0", name);
        while (!btn(name) && performance.now() - t0 < 5000) await new Promise((r) => requestAnimationFrame(r));
        rename.push(performance.now() - t0);
        await wait(50);
      }
      rename.sort((a, b) => a - b);

      // record a take with notes, watch long tasks + frame gaps
      const long = [];
      const po = new PerformanceObserver((l) => l.getEntries().forEach((x) => long.push(x.duration)));
      po.observe({ type: "longtask", buffered: false });
      e.armChannel("bt1");
      await wait(100);
      e.toggleRecord();
      for (let i = 0; i < 100 && !e.recording; i++) await wait(30);
      const frames = [];
      let last = performance.now(), run = true;
      const loop = (t) => { frames.push(t - last); last = t; if (run) requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
      const t0 = performance.now();
      const ps = [60, 64, 67, 72];
      for (let i = 0; i < 32; i++) { const p = ps[i % 4]; e.noteOn(p, 100); await wait(60); e.noteOff(p); await wait(65); }
      const recMs = performance.now() - t0;
      run = false;
      if (e.recording) e.toggleRecord();
      e.stopArrangement();
      po.disconnect();
      const longSum = long.reduce((a, b) => a + b, 0);
      const dropped = frames.filter((f) => f > 34).length;
      return {
        renameMedianMs: +rename[7].toFixed(1),
        renameWorstMs: +rename[14].toFixed(1),
        recBusyPct: Math.round((100 * longSum) / recMs),
        recLongestTaskMs: Math.round(Math.max(0, ...long)),
        recFramesOver34ms: dropped + "/" + frames.length,
        recWorstFrameMs: Math.round(Math.max(...frames)),
      };
    });
    results[`${label} @${throttle}x`] = r;
    console.log(`${label} @${throttle}x  rename ${r.renameMedianMs} / ${r.renameWorstMs} ms · take busy ${r.recBusyPct}% · longest ${r.recLongestTaskMs} ms · frames>34ms ${r.recFramesOver34ms} · worst ${r.recWorstFrameMs} ms`);
    await page.close();
  }
}
await browser.close();
