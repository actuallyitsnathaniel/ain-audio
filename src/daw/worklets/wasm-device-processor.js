// Generic AudioWorklet shim for the Rust DSP devices in ain_dsp.wasm (refactor plan 1.2/1.3).
//
// The main thread compiles ain_dsp.wasm ONCE (src/daw/dsp-wasm.ts) and passes the
// WebAssembly.Module in processorOptions.module; each processor instantiates its own
// instance (own linear memory, one device). The worklet scope has no fetch, and
// instantiating a precompiled Module is synchronous and cheap.
//
// process() follows .cursor/rules/audio-thread.mdc: copy in → ain_process → copy out.
// No allocation, closures or postMessage per block. The one exception is viz telemetry:
// at most one message every VIZ_POST_EVERY quanta, only when the histories changed,
// copied from preallocated buffers (the plan's fallback until the SAB telemetry ring).
//
// Parameter descriptors are duplicated from each JS processor on purpose: worklet modules
// are copied to build/ unbundled, so they can't import shared code. `npm run dsp:null`
// fails if a descriptor list drifts from the JS processor's.

const ABI_VERSION = 1;
const QUANTUM = 128; // max frames per ain_process call; longer render quanta are chunked
const VIZ_POST_EVERY = 4; // quanta (≈ 86 Hz at 44.1 kHz: above display rate)
const FLAG_ON = 0;
const FLAG_VIZ = 1;
const PROC_STEREO_OUT = 1;

const DEVICES = {
  "ain-cliplim-wasm": {
    id: 1,
    params: [
      { name: "ceiling", defaultValue: -0.5, minValue: -24, maxValue: 0, automationRate: "k-rate" },
      { name: "soft", defaultValue: 0.35, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      { name: "preserve", defaultValue: 0.55, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      { name: "lookahead", defaultValue: 2, minValue: 0, maxValue: 20, automationRate: "k-rate" },
      { name: "release", defaultValue: 80, minValue: 5, maxValue: 500, automationRate: "k-rate" },
      { name: "mix", defaultValue: 1, minValue: 0, maxValue: 1, automationRate: "k-rate" },
    ],
  },
};

class WasmDeviceProcessor extends AudioWorkletProcessor {
  constructor(options, device) {
    super();
    this._ok = false;
    this._disposed = false;
    this._names = device.params.map((p) => p.name);
    this._vizTick = 0;
    this._vizSeq = 0;
    this._viz = true;

    try {
      const mod = options && options.processorOptions && options.processorOptions.module;
      if (!(mod instanceof WebAssembly.Module)) throw new Error("processorOptions.module missing");
      const ex = new WebAssembly.Instance(mod, {}).exports;
      if (ex.ain_abi_version() !== ABI_VERSION) throw new Error(`ABI ${ex.ain_abi_version()} ≠ ${ABI_VERSION}`);
      const rc = ex.ain_init(device.id, sampleRate, QUANTUM);
      if (rc !== 0) throw new Error(`ain_init failed (${rc})`);
      // ain_init sealed the allocator: memory never grows again, so these views stay valid.
      const buf = ex.memory.buffer;
      this._ex = ex;
      this._inL = new Float32Array(buf, ex.ain_in_ptr(0), QUANTUM);
      this._inR = new Float32Array(buf, ex.ain_in_ptr(1), QUANTUM);
      this._outL = new Float32Array(buf, ex.ain_out_ptr(0), QUANTUM);
      this._outR = new Float32Array(buf, ex.ain_out_ptr(1), QUANTUM);
      this._params = new Float32Array(buf, ex.ain_params_ptr(), this._names.length);
      const vn = ex.ain_viz_len();
      this._vizN = vn;
      this._vizA = vn ? new Float32Array(buf, ex.ain_viz_ptr(0), vn) : null;
      this._vizB = vn ? new Float32Array(buf, ex.ain_viz_ptr(1), vn) : null;
      this._vizOutA = new Float32Array(vn);
      this._vizOutB = new Float32Array(vn);
      this._vizMsg = { type: "viz", n: vn, a: this._vizOutA, b: this._vizOutB };
      this._zeros = new Float32Array(QUANTUM);
      this._ok = true;
    } catch (e) {
      this.port.postMessage({ type: "error", where: "init", message: String(e) });
    }

    this.port.onmessage = (ev) => {
      const d = ev.data || {};
      if (d.type === "dispose") {
        // FxChain retired this device: stop processing so the node can be collected
        this._disposed = true;
        return;
      }
      if (d.type !== "config" || !this._ok) return;
      if (typeof d.on === "boolean") this._ex.ain_set_flag(FLAG_ON, d.on ? 1 : 0);
      if (typeof d.viz === "boolean") {
        this._viz = d.viz;
        this._ex.ain_set_flag(FLAG_VIZ, d.viz ? 1 : 0);
      }
    };
  }

  process(inputs, outputs, parameters) {
    if (this._disposed) return false;
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const outL = output[0];
    const outR = output[1] || null;
    if (!this._ok) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return true;
    }

    // k-rate params: element 0 of each array (same as the JS processors)
    const names = this._names;
    for (let i = 0; i < names.length; i++) this._params[i] = parameters[names[i]][0];

    const input = inputs[0];
    const srcL = (input && input[0]) || this._zeros;
    const srcR = (input && input[1]) || srcL;
    const n = outL.length;
    const flags = outR ? PROC_STEREO_OUT : 0;
    const ex = this._ex;

    for (let o = 0; o < n; o += QUANTUM) {
      const len = n - o < QUANTUM ? n - o : QUANTUM;
      for (let i = 0; i < len; i++) {
        this._inL[i] = srcL[o + i];
        this._inR[i] = srcR[o + i];
      }
      let rc;
      try {
        rc = ex.ain_process(len, flags);
      } catch (e) {
        rc = -100; // trap (e.g. an allocation after the allocator was sealed)
        this.port.postMessage({ type: "error", where: "process", message: String(e) });
      }
      if (rc !== 0) {
        // bad state: silence from now on, never throw on the audio thread
        this._ok = false;
        outL.fill(0);
        if (outR) outR.fill(0);
        return true;
      }
      for (let i = 0; i < len; i++) outL[o + i] = this._outL[i];
      if (outR) for (let i = 0; i < len; i++) outR[o + i] = this._outR[i];
    }

    if (this._viz && this._vizN && ++this._vizTick >= VIZ_POST_EVERY) {
      this._vizTick = 0;
      const seq = ex.ain_viz_seq();
      if (seq !== this._vizSeq) {
        this._vizSeq = seq;
        this._vizOutA.set(this._vizA);
        this._vizOutB.set(this._vizB);
        this.port.postMessage(this._vizMsg);
      }
    }
    return true;
  }
}

for (const name of Object.keys(DEVICES)) {
  const device = DEVICES[name];
  registerProcessor(
    name,
    class extends WasmDeviceProcessor {
      static get parameterDescriptors() {
        return device.params;
      }
      constructor(options) {
        super(options, device);
      }
    },
  );
}
