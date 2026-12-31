// AudioContext lifecycle controller — owns the live AudioContext and drives the FSM in
// `context-fsm.ts` from the browser's own events. 03-STATE-MACHINES §1; README.md here.
//
// The engine still holds `this.ctx` (and swaps an OfflineAudioContext into it during a
// bounce); this controller only ever sees the live context, so a bounce never touches it.

import {
  CTX_INITIAL,
  transition,
  type BrowserCtxState,
  type CtxEvent,
  type CtxState,
} from "./context-fsm";

export type CtxListener = (next: CtxState, prev: CtxState, event: CtxEvent) => void;

type LiveCtx = AudioContext & {
  setSinkId?: (id: string) => Promise<void>;
  sinkId?: string | object;
};

const message = (e: unknown) =>
  e instanceof Error ? e.message || e.name : typeof e === "string" ? e : "unknown error";

export class AudioContextLifecycle {
  private _state: CtxState = CTX_INITIAL;
  private _ctx: LiveCtx | null = null;
  private _resuming: Promise<boolean> | null = null;
  /** setSinkId() calls in flight. The spec's setSinkId takes a running context through
   * suspended → running (with statechange events) while it moves devices; that is not the
   * clock dying, so those events are absorbed and the settled state is dispatched after. */
  private _switching = 0;
  private _ls = new Set<CtxListener>();

  get state(): CtxState {
    return this._state;
  }
  get ctx(): AudioContext | null {
    return this._ctx;
  }

  /** Every dispatched event (legal ones), including no-op transitions — a failed resume while
   * interrupted changes nothing here but still means the transport can't be playing. */
  onChange(fn: CtxListener): () => void {
    this._ls.add(fn);
    return () => this._ls.delete(fn);
  }

  private dispatch(e: CtxEvent) {
    const prev = this._state;
    const next = transition(prev, e);
    if (!next) {
      const msg = `AudioContext lifecycle: illegal ${e.type} in "${prev.phase}"`;
      if (import.meta.env.DEV) throw new Error(msg);
      console.warn(msg);
      return;
    }
    this._state = next;
    this._ls.forEach((f) => f(next, prev, e));
  }

  /** Create the live context (synchronously — callers rely on this inside a click handler, e.g.
   * before `requestMIDIAccess`). Throws if the constructor does, after moving to `failed`. */
  create(opts: AudioContextOptions): AudioContext {
    if (this._ctx) return this._ctx;
    this.dispatch({ type: "CREATE" });
    let c: LiveCtx;
    try {
      const Ctor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      c = new Ctor(opts) as LiveCtx;
    } catch (err) {
      this.dispatch({ type: "CREATE_FAILED", error: message(err) });
      throw err;
    }
    this._ctx = c;
    c.addEventListener("statechange", () => {
      if (this._ctx !== c || this._switching) return;
      this.dispatch({ type: "STATE", state: c.state as BrowserCtxState });
    });
    // Chromium 128+: the output device failed while the context was live (unplugged, driver
    // reset, invalid sink). The context also leaves "running" — that arrives as a statechange.
    c.addEventListener("error", (ev) => {
      // during a deliberate device switch the setSinkId() caller gets the rejection instead
      if (this._ctx !== c || this._switching) return;
      const err = (ev as Event & { error?: unknown }).error;
      this.dispatch({ type: "DEVICE_ERROR", error: err ? message(err) : "audio device error" });
    });
    this.dispatch({ type: "STATE", state: c.state as BrowserCtxState });
    return c;
  }

  /** Resume, awaited, with failure surfaced through the FSM. Concurrent calls share one
   * attempt. Resolves true once the context is running. */
  resume(): Promise<boolean> {
    const c = this._ctx;
    if (!c) return Promise.resolve(false);
    if (c.state === "running") return Promise.resolve(true);
    if (this._state.phase === "closed") return Promise.resolve(false);
    if (this._resuming) {
      // still call it: an attempt made before a user gesture can stay pending (autoplay
      // policy), and only a resume() inside the gesture lets the context start
      c.resume().catch(() => {});
      return this._resuming;
    }
    this.dispatch({ type: "RESUME" });
    const attempt = c.resume().then(
      () => {
        // resolved, but the context can still be held (e.g. interrupted): trust its state
        const s = c.state as BrowserCtxState;
        this.dispatch({ type: "STATE", state: s });
        return s === "running";
      },
      (err: unknown) => {
        this.dispatch({ type: "RESUME_FAILED", error: message(err) });
        return false;
      },
    );
    this._resuming = attempt.finally(() => {
      this._resuming = null;
    });
    return this._resuming;
  }

  /** Route output to a device ("" = system default). Rejects if the browser refuses. A switch
   * to the device it's already on is skipped (it would still bounce the context). */
  async setSink(id: string): Promise<void> {
    const c = this._ctx;
    if (!c || typeof c.setSinkId !== "function") return;
    const cur = typeof c.sinkId === "string" ? c.sinkId : null; // an object = "none" sink
    if (cur === id) return;
    this._switching++;
    try {
      await c.setSinkId(id);
    } finally {
      this._switching--;
      if (!this._switching && this._ctx === c)
        this.dispatch({ type: "STATE", state: c.state as BrowserCtxState });
    }
  }

  supportsSink(): boolean {
    return (
      typeof this._ctx?.setSinkId === "function" ||
      typeof (AudioContext.prototype as unknown as { setSinkId?: unknown }).setSinkId ===
        "function"
    );
  }
}
