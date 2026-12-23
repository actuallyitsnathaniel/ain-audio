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
// Parameter descriptors live here (the retired JS processors had their own copies): worklet
// modules are copied to build/ unbundled, so they can't import shared code. fx-devices.ts drives
// them by name — keep the two in step.

const ABI_VERSION = 6;
const QUANTUM = 128; // max frames per ain_process call; longer render quanta are chunked
const VIZ_POST_EVERY = 4; // quanta (≈ 86 Hz at 44.1 kHz: above display rate)
const FLAG_ON = 0;
const FLAG_VIZ = 1;
const FLAG_KEY = 2;
const FLAG_SCALE = 3;
const FLAG_MODE = 4;
const FLAG_MIDI_FOLLOW = 5;
const FLAG_INPUT_TYPE = 6;
const FLAG_RESET = 7;
const PROC_STEREO_OUT = 1;
const CENTINEL_SCALES = { major: 0, minor: 1, dorian: 2, chromatic: 3, custom: 4 };
const CENTINEL_INPUT = { soprano: 0, altoTenor: 1, lowMale: 2, instrument: 3, bassInst: 4 };

/** Write numbers into the f64 staging area (ain_curves_ptr) and return how many were written. */
function stageF64(proc, values) {
  const ex = proc._ex;
  const cap = ex.ain_max_curves() * 6;
  const n = Math.min(values.length, cap);
  const f = new Float64Array(ex.memory.buffer, ex.ain_curves_ptr(), cap);
  for (let i = 0; i < n; i++) f[i] = Number(values[i]);
  return n;
}
const IMPARTIALER_SCALES = { major: 0, minor: 1, dorian: 2, chromatic: 3 };
const IMPARTIALER_MODES = { off: 0, snap: 1, remap: 2 };

// Per device: `id` (DEVICE_* in dsp/wasm), `params` (its parameter descriptors, same
// order as the Rust Params), optional `option(processorOptions)` → ain_init's option,
// optional `config(data, processor)` for device-specific port messages (runs in onmessage),
// optional `vizExtra`: more viz buffers as `[field, ain_viz_ptr index, length]` (length
// "cap" = ain_viz_cap()), with `vizCount: [countField, sourceField]` = entries ≥ 0 in source,
// optional `message(data, processor)` for non-config port messages, and `initConfig: true` to
// apply processorOptions through `config` once after init (offline renders pass key/scale there).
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
  "ain-speccomp-wasm": {
    id: 2,
    params: [
      { name: "threshold", defaultValue: -24, minValue: -60, maxValue: 0, automationRate: "k-rate" },
      { name: "ratio", defaultValue: 4, minValue: 1, maxValue: 20, automationRate: "k-rate" },
      { name: "attack", defaultValue: 0.01, minValue: 0.001, maxValue: 0.5, automationRate: "k-rate" },
      { name: "release", defaultValue: 0.12, minValue: 0.01, maxValue: 2, automationRate: "k-rate" },
      { name: "knee", defaultValue: 6, minValue: 0, maxValue: 24, automationRate: "k-rate" },
      { name: "makeup", defaultValue: 0, minValue: 0, maxValue: 24, automationRate: "k-rate" },
      { name: "mix", defaultValue: 1, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      { name: "tilt", defaultValue: 0, minValue: -1, maxValue: 1, automationRate: "k-rate" },
      { name: "focus", defaultValue: 0.35, minValue: 0, maxValue: 1, automationRate: "k-rate" },
    ],
    // JS: PRESETS[quality] || PRESETS.low
    option: (o) => (o && o.quality === "high" ? 1 : 0),
    // Dynamic nodes → the f64 staging area, JS values as-is (Number(): undefined → NaN; the
    // Rust side applies the same `||` fallbacks the retired JS processor did). `!c || c.on === false`
    // → skipped, exactly like _curveAt.
    config(d, proc) {
      if (!Array.isArray(d.curves)) return;
      const ex = proc._ex;
      const max = ex.ain_max_curves();
      if (d.curves.length > max && !proc._warnedCurves) {
        proc._warnedCurves = true;
        proc.port.postMessage({ type: "error", where: "config", message: `only ${max} dynamic nodes are used` });
      }
      const n = Math.min(d.curves.length, max);
      const f = new Float64Array(ex.memory.buffer, ex.ain_curves_ptr(), max * 6);
      for (let i = 0; i < n; i++) {
        const c = d.curves[i];
        const o = i * 6;
        f[o] = !c || c.on === false ? 0 : 1;
        f[o + 1] = c ? Number(c.freq) : NaN;
        f[o + 2] = c ? Number(c.q) : NaN;
        f[o + 3] = c ? Number(c.threshold) : NaN;
        f[o + 4] = c ? Number(c.range) : NaN;
        f[o + 5] = c ? Number(c.ratio) : NaN;
      }
      ex.ain_set_curves(n);
    },
  },
  "ain-impartialer-wasm": {
    id: 3,
    params: [
      { name: "strength", defaultValue: 0.7, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      { name: "transpose", defaultValue: 0, minValue: -24, maxValue: 24, automationRate: "k-rate" },
      { name: "maxShift", defaultValue: 1, minValue: 1, maxValue: 12, automationRate: "k-rate" },
      { name: "residual", defaultValue: 1, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      { name: "floor", defaultValue: 0.08, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      { name: "bandLo", defaultValue: 1, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      { name: "bandMid", defaultValue: 1, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      { name: "bandHi", defaultValue: 0.4, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      { name: "hits", defaultValue: 0.75, minValue: 0, maxValue: 1, automationRate: "k-rate" },
    ],
    option: (o) => (o && o.quality === "high" ? 1 : 0),
    // key wraps to 0–11, unknown scale ignored, mode string as-is
    // (anything but snap/remap maps nothing)
    config(d, proc) {
      const ex = proc._ex;
      if (typeof d.key === "number") ex.ain_set_flag(FLAG_KEY, (((d.key | 0) % 12) + 12) % 12);
      if (typeof d.scale === "string" && d.scale in IMPARTIALER_SCALES) {
        ex.ain_set_flag(FLAG_SCALE, IMPARTIALER_SCALES[d.scale]);
      }
      if (typeof d.mode === "string") ex.ain_set_flag(FLAG_MODE, IMPARTIALER_MODES[d.mode] ?? 0);
    },
    vizExtra: [
      ["xa", 2, "cap"],
      ["xb", 3, "cap"],
      ["f0", 4, 4],
    ],
    vizCount: ["f0N", "f0"],
  },
  "ain-centinel-wasm": {
    id: 4,
    params: [
      { name: "mix", defaultValue: 1, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      { name: "amount", defaultValue: 1, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      { name: "speed", defaultValue: 20, minValue: 0, maxValue: 400, automationRate: "k-rate" },
      { name: "flex", defaultValue: 0, minValue: 0, maxValue: 100, automationRate: "k-rate" },
      { name: "humanize", defaultValue: 0, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      { name: "vibrato", defaultValue: 0, minValue: -12, maxValue: 12, automationRate: "k-rate" },
      { name: "tracking", defaultValue: 50, minValue: 1, maxValue: 100, automationRate: "k-rate" },
      { name: "preserve", defaultValue: 0, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      { name: "transpose", defaultValue: 0, minValue: -12, maxValue: 12, automationRate: "k-rate" },
      { name: "formant", defaultValue: 0, minValue: -12, maxValue: 12, automationRate: "k-rate" },
      { name: "detune", defaultValue: 440, minValue: 415.3, maxValue: 466.2, automationRate: "k-rate" },
      { name: "lowLatency", defaultValue: 0, minValue: 0, maxValue: 1, automationRate: "k-rate" },
    ],
    initConfig: true,
    // key wraps to 0–11; any scale string (unknown → major); customPcs and
    // bypassPcs filtered to 0–11 on the Rust side; inputType only when known.
    config(d, proc) {
      const ex = proc._ex;
      if (typeof d.key === "number") ex.ain_set_flag(FLAG_KEY, (((d.key | 0) % 12) + 12) % 12);
      if (typeof d.scale === "string") ex.ain_set_flag(FLAG_SCALE, CENTINEL_SCALES[d.scale] ?? 0);
      if (Array.isArray(d.customPcs)) ex.ain_set_custom_pcs(stageF64(proc, d.customPcs));
      if (Array.isArray(d.bypassPcs)) ex.ain_set_bypass_pcs(stageF64(proc, d.bypassPcs));
      if (typeof d.midiFollow === "boolean") ex.ain_set_flag(FLAG_MIDI_FOLLOW, d.midiFollow ? 1 : 0);
      if (typeof d.inputType === "string" && d.inputType in CENTINEL_INPUT) {
        ex.ain_set_flag(FLAG_INPUT_TYPE, CENTINEL_INPUT[d.inputType]);
      }
    },
    message(d, proc) {
      if (d.type === "midi") proc._ex.ain_set_midi_notes(stageF64(proc, Array.isArray(d.notes) ? d.notes : []));
      else if (d.type === "reset") proc._ex.ain_set_flag(FLAG_RESET, 1);
    },
    vizExtra: [["xa", 2, "cap"]],
  },
};

class WasmDeviceProcessor extends AudioWorkletProcessor {
  constructor(options, device) {
    super();
    this._ok = false;
    this._disposed = false;
    this._names = device.params.map((p) => p.name);
    this._device = device;
    this._vizTick = 0;
    this._vizSeq = 0;
    this._viz = true;

    try {
      const mod = options && options.processorOptions && options.processorOptions.module;
      if (!(mod instanceof WebAssembly.Module)) throw new Error("processorOptions.module missing");
      const ex = new WebAssembly.Instance(mod, {}).exports;
      if (ex.ain_abi_version() !== ABI_VERSION) throw new Error(`ABI ${ex.ain_abi_version()} ≠ ${ABI_VERSION}`);
      const opts = options && options.processorOptions;
      const rc = ex.ain_init(device.id, sampleRate, QUANTUM, device.option ? device.option(opts) : 0);
      if (rc !== 0) throw new Error(`ain_init failed (${rc})`);
      // ain_init sealed the allocator: memory never grows again, so these views stay valid.
      const buf = ex.memory.buffer;
      this._ex = ex;
      this._inL = new Float32Array(buf, ex.ain_in_ptr(0), QUANTUM);
      this._inR = new Float32Array(buf, ex.ain_in_ptr(1), QUANTUM);
      this._outL = new Float32Array(buf, ex.ain_out_ptr(0), QUANTUM);
      this._outR = new Float32Array(buf, ex.ain_out_ptr(1), QUANTUM);
      this._params = new Float32Array(buf, ex.ain_params_ptr(), this._names.length);
      // viz buffers have a fixed address and capacity; the valid length (ain_viz_len) can
      // change between updates (speccomp's band count follows `focus`)
      const cap = ex.ain_viz_cap();
      this._vizN = cap;
      this._vizA = cap ? new Float32Array(buf, ex.ain_viz_ptr(0), cap) : null;
      this._vizB = cap ? new Float32Array(buf, ex.ain_viz_ptr(1), cap) : null;
      this._vizOutA = new Float32Array(cap);
      this._vizOutB = new Float32Array(cap);
      // optional x-axis (speccomp: cap + 1 band edges in Hz), posted as `e`
      const axis = ex.ain_viz_axis_ptr();
      this._vizAxis = axis ? new Float32Array(buf, axis, cap + 1) : null;
      this._vizOutE = axis ? new Float32Array(cap + 1) : null;
      this._vizExtra = (device.vizExtra || []).map(([field, which, len]) => {
        const l = len === "cap" ? cap : len;
        return { field, view: new Float32Array(buf, ex.ain_viz_ptr(which), l), out: new Float32Array(l) };
      });
      this._zeros = new Float32Array(QUANTUM);
      this._ok = true;
      if (device.initConfig && device.config && opts) {
        if (typeof opts.on === "boolean") ex.ain_set_flag(FLAG_ON, opts.on ? 1 : 0);
        device.config(opts, this);
      }
    } catch (e) {
      this.port.postMessage({ type: "error", where: "init", message: String(e) });
    }

    this.port.onmessage = (ev) => {
      const d = ev.data || {};
      try {
        this._onMessage(d);
      } finally {
        // offline bounce: the render waits for this before resuming, so the message
        // lands on a known frame instead of wherever the render had got to
        if (d.ack != null) this.port.postMessage({ type: "ack", ack: d.ack });
      }
    };
  }

  _onMessage(d) {
    {
      if (d.type === "dispose") {
        // FxChain retired this device: stop processing so the node can be collected
        this._disposed = true;
        return;
      }
      if (!this._ok) return;
      if (d.type !== "config") {
        if (this._device.message) this._device.message(d, this);
        return;
      }
      if (typeof d.on === "boolean") this._ex.ain_set_flag(FLAG_ON, d.on ? 1 : 0);
      if (typeof d.viz === "boolean") {
        this._viz = d.viz;
        this._ex.ain_set_flag(FLAG_VIZ, d.viz ? 1 : 0);
      }
      if (this._device.config) this._device.config(d, this);
    }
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

    // k-rate params: element 0 of each array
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
        const n = ex.ain_viz_len();
        this._vizOutA.set(this._vizA);
        this._vizOutB.set(this._vizB);
        // the views are part of the rate-limited fallback message (see header); posting
        // copies them, so the preallocated buffers are reused next time
        const msg = {
          type: "viz",
          n,
          a: n === this._vizN ? this._vizOutA : this._vizOutA.subarray(0, n),
          b: n === this._vizN ? this._vizOutB : this._vizOutB.subarray(0, n),
        };
        if (this._vizAxis) {
          this._vizOutE.set(this._vizAxis);
          msg.e = this._vizOutE.subarray(0, n + 1);
        }
        for (let i = 0; i < this._vizExtra.length; i++) {
          const x = this._vizExtra[i];
          x.out.set(x.view);
          msg[x.field] = x.out;
        }
        const vc = this._device.vizCount;
        if (vc) {
          const src = msg[vc[1]];
          let c = 0;
          for (let i = 0; i < src.length; i++) if (src[i] >= 0) c++;
          msg[vc[0]] = c;
        }
        this.port.postMessage(msg);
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
