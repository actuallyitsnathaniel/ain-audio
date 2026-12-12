# DSP performance baseline

Offline render speed of each custom DSP device at its default params, as implemented today
(**JavaScript** AudioWorklet processors). This is the number the Rust → WASM ports must beat
(plan §2 Phase 1.6 / 2.2).

- Measured: 2026-12-11, 158.0.8127.107, headless, `npm run dsp:perf`
- Signal: 20 s of the synthetic "vox" signal (stereo, 44.1 kHz), `OfflineAudioContext`
- Metric: best of 3 wall-clock renders; ×realtime = 20 s ÷ render time (higher is better)
- Machine: the 2-core cloud workspace the plan was written in. Absolute numbers vary by machine —
  compare JS vs WASM **on the same machine in the same run**, not against this table.

| Device | Best render (ms) | Speed |
| --- | --- | --- |
| cliplim | 740 | 27× |
| speccomp | 501 | 39.9× |
| impartialer | 1104 | 18.1× |
| centinel | 3968 | 5× |

Includes the device's native-node wrapper and one OfflineAudioContext graph; excludes worklet
module loading. A device rendering at N× realtime uses roughly 1/N of one core when live.
