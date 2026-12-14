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
| cliplim (js) | 685 | 29.2× |
| cliplim (wasm) | 200 | 100× |
| speccomp (js) | 528 | 37.9× |
| speccomp (wasm) | 153 | 130.7× |
| impartialer (js) | 1117 | 17.9× |
| impartialer (wasm) | 246 | 81.3× |
| centinel (js) | 4236 | 4.7× |
| centinel (wasm) | 1828 | 10.9× |
| centinel (wasm, g7c formant) | 1010 | 19.8× |

Includes the device's native-node wrapper and one OfflineAudioContext graph; excludes worklet
module loading. A device rendering at N× realtime uses roughly 1/N of one core when live.
