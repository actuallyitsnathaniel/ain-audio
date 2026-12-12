# Archive

Reference code kept on purpose but **not part of the app**: nothing here is imported,
registered, bundled or linted. It lives outside `src/` so tools, agents and the Rust/WASM
port don't treat it as live.

| File | What it is | Pinned by |
| --- | --- | --- |
| `spectral-smear-processor.js` | The former Centinel (YIN + phase-vocoder pitch shift), retired as a tuner. Seed for a future spectral-time / smear device. | `src/daw/SPECTRAL.md` §11 |

If one of these becomes a real device, port it (for custom DSP that means Rust → WASM, per
ADR-0001) rather than moving the JS back into `src/daw/worklets/`.
