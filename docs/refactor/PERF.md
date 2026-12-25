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
