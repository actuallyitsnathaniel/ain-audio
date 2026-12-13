# DSP performance baseline

Offline render speed of each custom DSP device at its default params. Unmarked rows are the
**JavaScript** AudioWorklet processors; devices with a Rust port get a `(js)` and a `(wasm)` row
from the same run. Each port must at least match its JS row (plan §2 Phase 1.6 / 2.2).

- Measured: 2026-12-13, 158.0.8127.107, headless, `npm run dsp:perf`
- Signal: 20 s of the synthetic "vox" signal (stereo, 44.1 kHz), `OfflineAudioContext`
- Metric: best of 3 wall-clock renders; ×realtime = 20 s ÷ render time (higher is better)
- Machine: the 2-core cloud workspace the plan was written in. Absolute numbers vary by machine —
  compare JS vs WASM **on the same machine in the same run**, not against this table.

| Device | Best render (ms) | Speed |
| --- | --- | --- |
| cliplim (js) | 633 | 31.6× |
| cliplim (wasm) | 181 | 110.5× |
| speccomp (js) | 543 | 36.9× |
| speccomp (wasm) | 126 | 159.1× |
| impartialer (js) | 1255 | 15.9× |
| impartialer (wasm) | 244 | 81.8× |
| centinel | 4157 | 4.8× |

Includes the device's native-node wrapper and one OfflineAudioContext graph; excludes worklet
module loading. A device rendering at N× realtime uses roughly 1/N of one core when live.
