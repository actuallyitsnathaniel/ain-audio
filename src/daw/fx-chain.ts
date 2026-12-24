// ── FxChain — an ordered, reorderable list of FX devices between input → output ──
// The reusable unit behind both per-track FX and the master bus. Owns a list of live
// device instances; wires input → [dev0 → dev1 → …] → output. Add/remove/reorder rebuild
// the internal connections click-safely (duck the chain's own out gain over a short ramp).
// A device stays IN the chain when "off" (neutralized via its apply), so on/off never
// reconnects — only add/remove/reorder do.

import { FX_DEVICES, type FxDeviceType, type FxDeviceNodes } from "./fx-devices";
import type { FxVizSlot } from "./spectral-viz";

// serializable device state (persists in the track/master model)
export interface FxDeviceState {
  id: string;
  type: FxDeviceType;
  params: unknown;
}

// half-cosine from a → b with zero slope at both ends (for setValueCurveAtTime)
function cosineCurve(a: number, b: number, n = 64): Float32Array {
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((Math.PI * i) / (n - 1));
    c[i] = a + (b - a) * w;
  }
  return c;
}

// Off devices that are exactly transparent on a fresh context, so an offline chain can
// build them as a plain delay of their bypass latency (`pruneOff`). Measured bit-exact
// against the device built in place (scripts/offline-bounce.check.mjs). NOT here: filter,
// comp and disperser still color the signal when off (the comp keeps its lookahead, the
// disperser its allpass phase) — a bounce must match what you hear, so they stay built.
const PRUNABLE_OFF = new Set<FxDeviceType>([
  "delay", "chorus", "comb", "crush", "reverb", "eq",
  "impartialer", "speccomp", "centinel", "cliplim",
]);

let _fxid = 0;
export const newFxId = () => "fx" + (_fxid++).toString(36) + Date.now().toString(36);

interface LiveDevice {
  state: FxDeviceState;
  nodes: FxDeviceNodes;
}

export class FxChain {
  private live: LiveDevice[] = [];
  private ducker: GainNode; // a gain right before `output` we ramp for click-safe rewires
  // Rewire FSM (docs/refactor/03-STATE-MACHINES.md §15): stable → ducking → rewire →
  // restoring. While a deferred rewire is pending, further edits coalesce into it.
  private _rewireTimer: ReturnType<typeof setTimeout> | 0 = 0;
  private _duckEnd = 0; // ctx time at which the duck reaches 0
  private _retiring: LiveDevice[] = []; // removed devices, retired after the rewire
  // Fade lengths (s). Raised-cosine curves, not setTargetAtTime: an exponential never
  // reaches 0 (at one time constant it's still ~37% — the old duck was audible at
  // disconnect), and a linear ramp's corners leave a small kink. The cosine starts and
  // ends with zero slope.
  static readonly DUCK = 0.012;
  static readonly UNDUCK = 0.02;
  private static readonly FADE_OUT = cosineCurve(1, 0);
  private static readonly FADE_IN = cosineCurve(0, 1);
  constructor(
    private ctx: AudioContext,
    private input: AudioNode,
    private output: AudioNode,
    /**
     * Offline bounce only: a device that's off is built as a plain delay of its bypass
     * latency (unity gain when it has none) instead of the device neutralized in place.
     * On a fresh context an off device never moved its wet/dry gains, so it's exactly
     * transparent — pruning it renders the same bits without running its DSP (a
     * convolver into a wet gain of 0). Live chains keep the device so toggling is
     * click-free.
     */
    private opts: { pruneOff?: boolean } = {},
  ) {
    this.ducker = ctx.createGain();
    this.ducker.connect(output);
    this.wire(true); // input → ducker → output (empty chain = passthrough)
  }

  // Rebuild internal connections in device order. Click-safe (audit R2): ramp the
  // ducker to exactly 0, and only disconnect/reconnect once the AUDIO clock has
  // passed the end of that ramp; then ramp back up. `instant` (load / dispose /
  // a context that isn't running) rewires synchronously with no ramps.
  private wire(instant = false) {
    if (instant || this.ctx.state !== "running") {
      this.cancelPendingRewire();
      this.ducker.gain.cancelScheduledValues(0);
      this.ducker.gain.value = 0;
      this.connectAll();
      this.flushRetiring();
      this.ducker.gain.value = 1;
      return;
    }
    if (this._rewireTimer) return; // ducking already — this edit joins that rewire
    const g = this.ducker.gain;
    const t = this.ctx.currentTime;
    const from = g.value; // may be mid-fade-in if edits come in quick succession
    g.cancelScheduledValues(t);
    g.setValueCurveAtTime(
      from === 1 ? FxChain.FADE_OUT : FxChain.FADE_OUT.map((v) => v * from),
      t,
      FxChain.DUCK,
    );
    this._duckEnd = t + FxChain.DUCK;
    this.scheduleRewire();
  }

  // wait (main-thread timer) until the audio clock has passed the duck's end.
  // Re-checks ctx time rather than trusting the timer, since the two clocks drift.
  private scheduleRewire() {
    const remainingMs = Math.max(0, (this._duckEnd - this.ctx.currentTime) * 1000);
    this._rewireTimer = setTimeout(() => {
      this._rewireTimer = 0;
      if (this.ctx.state === "running" && this.ctx.currentTime < this._duckEnd) {
        this.scheduleRewire(); // timer beat the audio clock — wait a little longer
        return;
      }
      this.connectAll();
      this.flushRetiring();
      const g = this.ducker.gain;
      const t = this.ctx.currentTime;
      g.cancelScheduledValues(t);
      g.setValueCurveAtTime(FxChain.FADE_IN, t, FxChain.UNDUCK);
    }, remainingMs + 4);
  }

  private cancelPendingRewire() {
    if (this._rewireTimer) clearTimeout(this._rewireTimer);
    this._rewireTimer = 0;
  }

  // input → dev0 → … → devN → ducker, from the CURRENT `live` order
  private connectAll() {
    try { this.input.disconnect(); } catch { /* nothing wired */ }
    for (const d of this.live) {
      try { d.nodes.out.disconnect(); } catch { /* not wired */ }
    }
    let prev: AudioNode = this.input;
    for (const d of this.live) {
      prev.connect(d.nodes.in);
      prev = d.nodes.out;
    }
    prev.connect(this.ducker);
  }

  private flushRetiring() {
    const r = this._retiring;
    this._retiring = [];
    for (const d of r) this.retire(d);
  }

  // Take a device out of the graph for good. `connectAll()` only disconnects devices
  // still in `live`, so anything spliced out must come through here — otherwise its
  // out stays wired downstream and worklet processors keep running (audit R6).
  private retire(d: LiveDevice) {
    try { d.nodes.in.disconnect(); } catch { /* not wired */ }
    try { d.nodes.out.disconnect(); } catch { /* not wired */ }
    try { d.nodes.dispose?.(); } catch { /* best effort */ }
  }

  // set the whole chain from serialized state (rebuilds live devices; used on load)
  setDevices(states: FxDeviceState[]) {
    this._retiring.push(...this.live); // retired by the instant rewire below
    this.live = states.map((s) => ({ state: s, nodes: this.build(s) }));
    this.wire(true);
    this.applyAll(120);
  }

  private build(s: FxDeviceState): FxDeviceNodes {
    const def = FX_DEVICES[s.type];
    if (
      !this.opts.pruneOff ||
      !PRUNABLE_OFF.has(s.type) ||
      (s.params as { on?: boolean } | null)?.on !== false
    )
      return def.build(this.ctx);
    const sr = this.ctx.sampleRate;
    const L = FxChain.latencyOf([s], sr);
    let node: AudioNode;
    if (L > 0) {
      const d = this.ctx.createDelay(Math.max(1, L / sr + 0.01));
      d.delayTime.value = L / sr;
      node = d;
    } else node = this.ctx.createGain();
    return { in: node, out: node, apply: () => {} } as unknown as FxDeviceNodes;
  }

  /**
   * Bring the chain in line with `states` with the least work. Same devices in the
   * same order (ids + types match) → just re-apply params; anything structural →
   * full `setDevices`. Undo/redo uses this so a knob tweak doesn't rebuild — and
   * re-instantiate every worklet in — the whole chain.
   */
  syncStates(states: FxDeviceState[], bpm: number) {
    const sameShape =
      states.length === this.live.length &&
      states.every((s, i) => s.id === this.live[i].state.id && s.type === this.live[i].state.type);
    if (!sameShape) {
      this.setDevices(states);
      this.applyAll(bpm);
      return;
    }
    states.forEach((s, i) => {
      this.live[i].state.params = s.params;
    });
    this.applyAll(bpm);
  }

  addDevice(type: FxDeviceType): FxDeviceState {
    // an EXPLICITLY added device powers ON (defaults are bypassed for pre-seeded racks
    // — adding an effect and hearing nothing was a support ticket)
    const state: FxDeviceState = { id: newFxId(), type, params: { ...(FX_DEVICES[type].defaults() as object), on: true } };
    this.live.push({ state, nodes: FX_DEVICES[type].build(this.ctx) });
    this.wire();
    this.applyOne(this.live.length - 1, 120);
    return state;
  }

  /** Paste / duplicate — new id, cloned params (never reuse source id). */
  insertDevice(
    src: { type: FxDeviceType; params: unknown },
    atIndex?: number,
  ): FxDeviceState {
    const state: FxDeviceState = {
      id: newFxId(),
      type: src.type,
      params: structuredClone(src.params),
    };
    const entry: LiveDevice = { state, nodes: FX_DEVICES[src.type].build(this.ctx) };
    const i =
      atIndex == null
        ? this.live.length
        : Math.max(0, Math.min(atIndex | 0, this.live.length));
    this.live.splice(i, 0, entry);
    this.wire();
    this.applyOne(i, 120);
    return state;
  }

  removeDevice(id: string) {
    const i = this.live.findIndex((d) => d.state.id === id);
    if (i < 0) return;
    const [d] = this.live.splice(i, 1);
    // stays connected (under the duck) until the deferred rewire, then retires
    this._retiring.push(d);
    this.wire();
  }

  // move a device to a new index (drag reorder)
  moveDevice(id: string, toIndex: number) {
    const i = this.live.findIndex((d) => d.state.id === id);
    if (i < 0) return;
    const [d] = this.live.splice(i, 1);
    this.live.splice(Math.max(0, Math.min(toIndex, this.live.length)), 0, d);
    this.wire();
  }

  // update one device's params (from the UI) + re-apply it
  setParams(id: string, params: unknown, bpm: number) {
    const d = this.live.find((x) => x.state.id === id);
    if (!d) return;
    d.state.params = params;
    d.nodes.apply(params, this.ctx, bpm);
  }

  private applyOne(i: number, bpm: number) {
    const d = this.live[i];
    if (d) d.nodes.apply(d.state.params, this.ctx, bpm);
  }
  applyAll(bpm: number) {
    for (const d of this.live) d.nodes.apply(d.state.params, this.ctx, bpm);
  }

  /**
   * Sum of reported device latencies (samples). Devices that keep a constant
   * delay when bypassed (STFT / lookahead) still count — matches neutralize-in-place.
   */
  latencySamples(sampleRate = this.ctx.sampleRate): number {
    return FxChain.latencyOf(
      this.live.map((d) => d.state),
      sampleRate,
    );
  }

  /** Reported latency (samples) of a chain built from `states`, without building it. */
  static latencyOf(states: FxDeviceState[], sampleRate: number): number {
    let sum = 0;
    for (const st of states) {
      const def = FX_DEVICES[st.type];
      if (def.latencySamples == null) continue;
      const L =
        typeof def.latencySamples === "function"
          ? def.latencySamples(st.params, sampleRate)
          : def.latencySamples;
      sum += Math.max(0, L | 0);
    }
    return sum;
  }

  // serializable snapshot of the chain
  states(): FxDeviceState[] {
    return this.live.map((d) => ({ ...d.state, params: structuredClone(d.state.params) }));
  }

  /** Latest spectral viz slot for a device (null if missing / non-spectral). */
  readViz(id: string): FxVizSlot | null {
    return this.live.find((d) => d.state.id === id)?.nodes.viz ?? null;
  }

  /** Continuous work for devices that need it (EQ dynamics / analyser). */
  tick() {
    for (const d of this.live) d.nodes.tick?.(this.ctx);
  }

  /** Push MIDI note targets into listening devices (centinel midi-follow). */
  setMidiTargets(notes: number[]) {
    for (const d of this.live) d.nodes.setMidiTargets?.(notes);
  }

  /** Seek / loop wrap: clear sticky pitch corrector state. */
  resetCorrection() {
    for (const d of this.live) d.nodes.resetCorrection?.();
  }

  // tear down (track removed): disconnect everything from the graph
  dispose() {
    this.cancelPendingRewire();
    try { this.input.disconnect(); } catch { /* fine */ }
    this.flushRetiring();
    for (const d of this.live) this.retire(d);
    try { this.ducker.disconnect(); } catch { /* fine */ }
    this.live = [];
  }
}
