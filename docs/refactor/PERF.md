# DSP performance baseline

Offline render speed of each custom DSP device (Rust/WASM, the only implementation since plan
2.6) at its default params.

- Measured: 2026-12-14, 158.0.8127.107, headless, `npm run dsp:perf`
- Signal: 20 s of the synthetic "vox" signal (stereo, 44.1 kHz), `OfflineAudioContext`
- Metric: best of 3 wall-clock renders; ×realtime = 20 s ÷ render time (higher is better)
- Machine: the 2-core cloud workspace the plan was written in. Absolute numbers vary by machine —
  compare runs **on the same machine**, not against this table.

| Device | Best render (ms) | Speed |
| --- | --- | --- |
| cliplim | 246 | 81.3× (×67 after the B7 second limiter stage, 2026-12-25) |
| speccomp | 172 | 116.1× |
| impartialer | 374 | 53.4× |
| centinel | 1306 | 15.3× |

Includes the device's native-node wrapper and one OfflineAudioContext graph; excludes worklet
module loading. A device rendering at N× realtime uses roughly 1/N of one core when live.

## Studio UI

How fast the studio repaints on an arrangement edit, and how busy the main thread is during a
MIDI take, on generated sessions loaded into the real engine (`npm run perf:studio`, against
`npm run dev`).

- Measured: 2027-01-01, 158.0.8127.107, headless (no GPU), dev server (StrictMode + dev React
  overstate React's share), the same 2-core workspace. Compare runs on one machine.
- rename: `renameTrack` → the header shows the new name (median of 15). take busy: share of a
  4 s MIDI take spent in long tasks (> 50 ms). 4x = Chromium CPU throttle, a phone stand-in.

| Session | Before #81 (`useEngine`) | #81 copy snapshot | versionedStore (now) |
| --- | --- | --- | --- |
| 2k notes — rename / take busy | 24 ms / 2% | 46 ms / 29% | 24 ms / 7% |
| 10k notes — rename / take busy | 44 ms / 18% | 112 ms / 77% | 31 ms / 25% |
| 51k notes — rename / take busy | 51 ms / 35% | 400 ms / 87% | 38 ms / 30% |
| 51k notes @4x — rename / take busy | 221 ms / 87% | 1334 ms / 98% | 160 ms / 87% |

The last row is the open problem: at phone-class CPU a big session is ~87% busy during a take
whichever store is used, because every arrangement event re-renders the whole studio.
