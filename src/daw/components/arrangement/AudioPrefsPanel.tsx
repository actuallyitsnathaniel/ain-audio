// ── AUDIO PREFS — Ableton-style panel: prefs | system (capability probe)

import { useCallback, useRef, useState } from "react";
import {
  AUDIO_BUFFER_SIZES,
  INPUT_CHANNEL_MODES,
  engine,
  type AudioBufferSize,
  type InputChannelMode,
} from "../../engine";
import { shortDeviceLabel } from "../../audio-capability";
import { useSession } from "../../hooks/useSession";
import { writeText, writeStyle } from "../../dom-write";
import { useRafLoop } from "../../hooks/useRafLoop";
import { requestMidiEnable } from "../midi-gate-bus";

const ctl =
  "flex h-9 items-center justify-center rounded-sm border font-mono text-[12.5px] transition-colors ";
const idle = "border-line2 text-dim hover:border-accent hover:text-accent";
const onOff = (on: boolean) =>
  on
    ? "border-accent text-accent"
    : "border-line2 text-faint hover:border-accent hover:text-dim";
const field =
  "h-9 w-full cursor-pointer appearance-none rounded-sm border border-line2 bg-panel2 px-2 font-mono text-[12.5px] text-daw-text hover:border-accent focus:border-accent focus:outline-none";
const numIn =
  "h-9 w-18 rounded-sm border border-line2 bg-panel2 text-center font-mono text-[12.5px] text-daw-text focus:border-accent focus:outline-none";
const cap = "font-mono text-[11.5px] tracking-[0.06em] text-faint";

const STATUS: Record<string, string> = {
  idle: "idle — arm an audio track to open input",
  pending: "opening input…",
  live: "live",
  denied: "denied — allow mic in the browser",
  unsupported: "unsupported in this browser",
};

const CALIB: Record<string, string> = {
  idle: "",
  running: "listening for clap…",
  done: "calibrated",
  failed: "no peak — clap louder / closer",
  needInput: "arm an audio track / allow mic first",
  unsupported: "input unsupported in this browser",
};

const CH_LABEL: Record<InputChannelMode, string> = {
  stereo: "stereo L/R",
  left: "mono ← L (in 1)",
  right: "mono ← R (in 2)",
  sum: "mono sum L+R",
};

const CEILINGS_BASE = [
  "No ASIO / Core Audio buffer control — the browser picks I/O buffering.",
  "USB/OS round-trip is invisible to the page; auto latency is approximate.",
  "Heavy FX + many tracks + tiny buffer can glitch on weaker machines.",
];

function ceilingMonitorLine(report: {
  inputDeviceKind: string;
  inputDeviceLabel: string | null;
}): string {
  if (report.inputDeviceKind === "interface" && report.inputDeviceLabel) {
    return `Software monitor cannot beat ${shortDeviceLabel(report.inputDeviceLabel)}’s hardware direct monitor.`;
  }
  if (report.inputDeviceKind === "builtin") {
    return "Built-in mics have no hardware direct monitor — software monitor is the only path.";
  }
  return "Software monitor cannot beat an interface’s hardware direct monitor.";
}

// The capability report's live part — UI frame time / load, heap, and the "frame pacing is
// struggling" warning — written straight to the DOM at 4 Hz (dom-write: unchanged text isn't
// rewritten). It changes every frame, so it isn't in the session snapshot, and the panel no
// longer re-renders itself 4 times a second to refresh it (audit U4).
const FRAME_STRUGGLE_MS = 32; // audio-capability.ts's threshold for the same warning
function useLiveUiMetrics() {
  const frames = useRef<HTMLSpanElement>(null);
  const heap = useRef<HTMLSpanElement>(null);
  const warn = useRef<HTMLLIElement>(null);
  const last = useRef(0);
  useRafLoop(() => {
    const now = performance.now();
    if (now - last.current < 250) return;
    last.current = now;
    const r = engine.audioCapabilityReport();
    writeText(frames.current, `UI frames ~${r.uiFrameAvgMs} ms (${r.uiFrameLoadPct}% load — not DSP)`);
    writeText(heap.current, r.heapMb != null ? ` · heap ${r.heapMb} MB` : "");
    writeStyle(warn.current, "display", r.uiFrameAvgMs > FRAME_STRUGGLE_MS ? "" : "none");
  });
  return { frames, heap, warn };
}

export function AudioPrefsPanel({
  onOpenChange,
  onRereadAccept,
}: {
  /** the parent's open-state setter — stable, so the panel's lifetime hooks attach once */
  onOpenChange: (open: boolean) => void;
  onRereadAccept?: () => void;
}) {
  const ses = useSession();
  const prefs = ses.prefs;
  const [tab, setTab] = useState<"prefs" | "system">("prefs");
  const lastSample = useRef(0);
  const { frames: framesRef, heap: heapRef, warn: warnRef } = useLiveUiMetrics();

  // Everything that lasts as long as the panel is open hangs off its root element — a React 19
  // ref callback with cleanup, not effects (audit U4): refresh the device list once on open,
  // and close on Esc / a click outside.
  const rootRef = useCallback(
    (el: HTMLDivElement | null) => {
      if (!el) return;
      void (async () => {
        await engine.refreshAudioDevices();
        // If the browser already granted mic (labels present) we're done. If not,
        // don't auto-prompt — the allow button below unlocks the real device list.
        void engine.probePersistCodec();
      })();
      const close = () => onOpenChange(false);
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") close();
      };
      const onPtr = (e: PointerEvent) => {
        const t = e.target as Node;
        if (el.contains(t)) return;
        if ((t as HTMLElement).closest?.("[data-audio-prefs-open]")) return;
        if ((t as HTMLElement).closest?.("[data-file-menu]")) return;
        if ((t as HTMLElement).closest?.("[data-audio-accept]")) return;
        close();
      };
      window.addEventListener("keydown", onKey);
      window.addEventListener("pointerdown", onPtr, true);
      return () => {
        window.removeEventListener("keydown", onKey);
        window.removeEventListener("pointerdown", onPtr, true);
      };
    },
    [onOpenChange],
  );

  useRafLoop(() => {
    const now = performance.now();
    if (!lastSample.current) {
      lastSample.current = now;
      return;
    }
    const dt = now - lastSample.current;
    lastSample.current = now;
    engine.sampleUiFrame(dt);
  });

  const est = ses.estimatedLatencyMs;
  const eff = ses.effectiveLatencyMs;
  const report = ses.report;

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-label="audio preferences"
      className="absolute top-[calc(100%+6px)] left-0 z-40 w-[min(340px,calc(100vw-24px))] rounded-sm border border-line bg-[#0e0e12] p-3 shadow-[0_12px_40px_rgba(0,0,0,0.55)]"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            className={ctl + "px-2.5 " + onOff(tab === "prefs")}
            onClick={() => setTab("prefs")}
          >
            prefs
          </button>
          <button
            type="button"
            className={ctl + "px-2.5 " + onOff(tab === "system")}
            onClick={() => setTab("system")}
          >
            system
          </button>
        </div>
        <span className={cap}>{STATUS[ses.inputStatus] || ses.inputStatus}</span>
      </div>

      {tab === "prefs" ? (
        <>
          {!ses.devicesLabeled && ses.inputStatus !== "unsupported" && (
            <div className="mb-2.5 flex flex-col gap-1">
              <button
                type="button"
                className={
                  ctl +
                  "px-2.5 " +
                  onOff(ses.inputStatus === "live" || ses.inputStatus === "pending")
                }
                disabled={ses.inputStatus === "pending"}
                onClick={() => void engine.unlockAudioDevices()}
                title="Browser needs microphone permission before it will name USB interfaces / built-in mics"
              >
                {ses.inputStatus === "pending"
                  ? "allowing mic…"
                  : ses.inputStatus === "denied"
                    ? "mic denied — retry allow"
                    : "allow mic to list devices…"}
              </button>
              <span className={cap}>
                without this, the browser hides interface names (and may look
                like nothing is connected)
              </span>
            </div>
          )}

          <label className="mb-2.5 flex flex-col gap-1">
            <span className={cap}>input</span>
            <select
              className={field}
              value={prefs.inputDeviceId || ""}
              onChange={(e) =>
                engine.setAudioPrefs({
                  inputDeviceId: e.target.value || null,
                })
              }
              title="audio input device"
            >
              <option value="">Default</option>
              {prefs.inputDeviceId &&
                !ses.inputDevices.some(
                  (d) => d.deviceId === prefs.inputDeviceId,
                ) && (
                  <option value={prefs.inputDeviceId}>
                    saved device — allow mic to resolve
                  </option>
                )}
              {ses.inputDevices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label}
                </option>
              ))}
            </select>
            {ses.devicesLabeled && ses.inputDevices.length === 0 && (
              <span className={cap}>no audio inputs reported by the browser</span>
            )}
          </label>

          <label className="mb-2.5 flex flex-col gap-1">
            <span className={cap}>output</span>
            <select
              className={field}
              value={prefs.outputDeviceId || ""}
              disabled={!ses.sinkIdSupported}
              onChange={(e) =>
                engine.setAudioPrefs({
                  outputDeviceId: e.target.value || null,
                })
              }
              title={
                ses.sinkIdSupported
                  ? "audio output device (AudioContext.setSinkId)"
                  : "setSinkId not supported in this browser — system default only"
              }
            >
              <option value="">Default</option>
              {prefs.outputDeviceId &&
                !ses.outputDevices.some(
                  (d) => d.deviceId === prefs.outputDeviceId,
                ) && (
                  <option value={prefs.outputDeviceId}>
                    saved device — allow mic to resolve
                  </option>
                )}
              {ses.outputDevices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label}
                </option>
              ))}
            </select>
            {!ses.sinkIdSupported && (
              <span className={cap}>
                this browser can’t pick an output sink — system default
              </span>
            )}
          </label>

          <div className="mb-2.5 flex flex-col gap-1">
            <span className={cap}>midi</span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className={
                  ctl +
                  "flex-1 px-2.5 " +
                  onOff(ses.hasMidiInput)
                }
                onClick={() => requestMidiEnable()}
                title="Connect a hardware MIDI keyboard / controller (Web MIDI)"
              >
                {ses.midiStatus === "idle"
                  ? "connect MIDI…"
                  : ses.midiStatus === "unsupported"
                    ? "MIDI unsupported"
                    : ses.midiStatus === "denied"
                      ? "MIDI denied — retry"
                      : ses.midiStatus === "no device"
                        ? "no device — retry"
                        : ses.midiStatus}
              </button>
              <button
                type="button"
                className={ctl + "px-2 " + idle}
                onClick={() => engine.panicMidiNotes()}
                title="All notes off — release stuck voices / clear sustain"
              >
                panic
              </button>
            </div>
          </div>

          <div className="mb-2.5 flex flex-col gap-1">
            <span className={cap}>synth voice</span>
            <button
              type="button"
              className={ctl + "px-2.5 " + onOff(prefs.voiceHumanize)}
              onClick={() =>
                engine.setAudioPrefs({
                  voiceHumanize: !prefs.voiceHumanize,
                })
              }
              title="Per-note osc phase jitter + sample humanize. Off (default) = identical MIDI / arrangement hits."
            >
              humanize {prefs.voiceHumanize ? "on" : "off"}
            </button>
            <span className={cap}>
              off = locked phase · on = random phase / sample detune each note
            </span>
          </div>

          <label className="mb-2.5 flex flex-col gap-1">
            <span className={cap}>channels</span>
            <select
              className={field}
              value={prefs.inputChannels}
              onChange={(e) =>
                engine.setAudioPrefs({
                  inputChannels: e.target.value as InputChannelMode,
                })
              }
              title="mic on interface input 1 → mono ← L · stereo keeps both channels"
            >
              {INPUT_CHANNEL_MODES.map((m) => (
                <option key={m} value={m}>
                  {CH_LABEL[m]}
                </option>
              ))}
            </select>
            <span className={cap}>
              interfaces usually look stereo — fold L for a mic on input 1
            </span>
          </label>

          <label className="mb-2.5 flex flex-col gap-1">
            <span className={cap}>buffer</span>
            <select
              className={field}
              value={prefs.bufferSize}
              onChange={(e) =>
                engine.setAudioPrefs({
                  bufferSize: Number(e.target.value) as AudioBufferSize,
                })
              }
              title="capture buffer size — smaller = lower latency, more CPU"
            >
              {AUDIO_BUFFER_SIZES.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>

          <div className="mb-2.5 flex flex-col gap-1">
            <span className={cap}>latency compensation</span>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                className={ctl + "px-2.5 " + onOff(prefs.latencyMode === "auto")}
                onClick={() => engine.setAudioPrefs({ latencyMode: "auto" })}
                title="estimate from buffer + AudioContext latencies"
              >
                auto
              </button>
              <button
                type="button"
                className={
                  ctl + "px-2.5 " + onOff(prefs.latencyMode === "manual")
                }
                onClick={() =>
                  engine.setAudioPrefs({
                    latencyMode: "manual",
                    latencyMs: prefs.latencyMs || est,
                  })
                }
                title="set compensation in milliseconds"
              >
                manual
              </button>
              {prefs.latencyMode === "manual" ? (
                <span className="flex items-center gap-1">
                  <input
                    type="number"
                    min={0}
                    max={500}
                    step={1}
                    value={prefs.latencyMs}
                    onChange={(e) =>
                      engine.setAudioPrefs({ latencyMs: Number(e.target.value) })
                    }
                    className={numIn}
                    title="compensation (ms)"
                  />
                  <span className={cap}>ms</span>
                </span>
              ) : (
                <span className="font-mono text-[12.5px] text-dim">~{est} ms</span>
              )}
              <button
                type="button"
                className={ctl + "px-2.5 " + idle}
                disabled={ses.calibrateStatus === "running"}
                onClick={() => void engine.calibrateLatency()}
                title="play a click — clap (or peak) against it to measure round-trip → sets manual ms"
              >
                calibrate
              </button>
            </div>
            <span className={cap}>
              takes shift earlier by ~{eff} ms · USB/OS buffers not included
              {ses.calibrateStatus !== "idle" && CALIB[ses.calibrateStatus]
                ? ` · ${CALIB[ses.calibrateStatus]}${
                    ses.calibrateStatus === "done" && ses.lastCalibrateMs != null
                      ? ` ${ses.lastCalibrateMs} ms`
                      : ""
                  }`
                : ses.lastCalibrateMs != null
                  ? ` · last calibrate ${ses.lastCalibrateMs} ms`
                  : ""}
            </span>
          </div>

          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className={ctl + "px-2.5 " + onOff(prefs.inputMonitor)}
                onClick={() =>
                  engine.setAudioPrefs({ inputMonitor: !prefs.inputMonitor })
                }
                title="route live input to the monitor bus (use headphones)"
              >
                monitor {prefs.inputMonitor ? "on" : "off"}
              </button>
              <button
                type="button"
                className={ctl + "px-2.5 " + onOff(prefs.monitorFx)}
                disabled={!prefs.inputMonitor}
                onClick={() => engine.setAudioPrefs({ monitorFx: !prefs.monitorFx })}
                title="hear the armed track's effects while you record (not the master chain); the take still records dry"
              >
                through fx {prefs.monitorFx ? "on" : "off"}
              </button>
              <button
                type="button"
                className={ctl + "px-2 " + idle}
                onClick={() => onOpenChange(false)}
                title="close"
              >
                ✕
              </button>
            </div>
            <span className={cap}>
              speakers can feedback — prefer headphones ·{" "}
              {prefs.monitorFx
                ? `through the track's fx, not master (+${ses.monitorFxLatencyMs} ms) · records dry`
                : "bypasses FX/limiter"}
            </span>
          </div>
        </>
      ) : (
        <div className="flex flex-col gap-2.5">
          {!ses.devicesLabeled && ses.inputStatus !== "unsupported" && (
            <button
              type="button"
              className={ctl + "px-2.5 " + idle}
              disabled={ses.inputStatus === "pending"}
              onClick={() => void engine.unlockAudioDevices()}
              title="Unlock enumerateDevices labels via getUserMedia"
            >
              {ses.inputStatus === "pending"
                ? "allowing mic…"
                : ses.inputStatus === "denied"
                  ? "mic denied — retry allow"
                  : "allow mic to list devices…"}
            </button>
          )}
          <div className="rounded-sm border border-line2 bg-panel2 px-2 py-1.5 font-mono text-[12.5px] text-dim">
            <div>
              {report.browser} · {report.os}
              {report.sampleRate != null ? ` · ${report.sampleRate} Hz` : ""}
            </div>
            <div className="mt-1 text-faint">
              input{" "}
              <span className="text-daw-text">
                {report.inputDeviceLabel
                  ? shortDeviceLabel(report.inputDeviceLabel, 42)
                  : report.inputDeviceKind === "default"
                    ? "Default"
                    : "—"}
              </span>
              {" · "}
              out{" "}
              <span className="text-daw-text">
                {report.sinkIdSupported
                  ? report.outputDeviceLabel
                    ? shortDeviceLabel(report.outputDeviceLabel, 28)
                    : "Default"
                  : "system default"}
              </span>
              {" · "}
              store{" "}
              <span className="text-daw-text">
                {report.persistCodec === "opus"
                  ? "Opus/WebM"
                  : report.persistCodec === "wav"
                    ? "WAV"
                    : "…"}
              </span>
              {" · "}
              capture{" "}
              <span className="text-daw-text">{report.capturePath}</span>
              {" · "}~{report.effectiveLatencyMs} ms comp
              {" · "}
              <span ref={framesRef}>UI frames …</span>
            </div>
            {(report.baseLatencyMs != null || report.outputLatencyMs != null) && (
              <div className="mt-1 text-faint">
                ctx base {report.baseLatencyMs ?? "—"} ms · out{" "}
                {report.outputLatencyMs ?? "—"} ms
                <span ref={heapRef} />
              </div>
            )}
          </div>

          <div>
            <span className={cap}>ceilings</span>
            <ul className="mt-1 flex flex-col gap-1">
              {[...CEILINGS_BASE, ceilingMonitorLine(report)].map((line) => (
                <li
                  key={line}
                  className="font-mono text-[12px] leading-snug text-faint"
                >
                  · {line}
                </li>
              ))}
            </ul>
          </div>

          <div>
            <span className={cap}>on this machine</span>
            <ul className="mt-1 flex flex-col gap-1.5">
              {report.recommendations.map((line) => (
                <li
                  key={line}
                  className="font-mono text-[12px] leading-snug text-dim"
                >
                  · {line}
                </li>
              ))}
              {/* the live-metric recommendation: shown / hidden by useLiveUiMetrics, not React */}
              <li ref={warnRef} style={{ display: "none" }} className="font-mono text-[12px] leading-snug text-dim">
                · UI frame pacing is struggling (not the same as audio DSP load). Close other tabs or simplify the session if playback stutters.
              </li>
            </ul>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className={ctl + "px-2.5 " + idle}
              disabled={ses.calibrateStatus === "running"}
              onClick={() => void engine.calibrateLatency()}
              title="play a click — clap against it to measure latency → manual ms"
            >
              calibrate latency
            </button>
            {onRereadAccept && (
              <button
                type="button"
                className={ctl + "px-2.5 " + idle}
                onClick={onRereadAccept}
              >
                re-read acceptance
              </button>
            )}
            <button
              type="button"
              className={ctl + "ml-auto px-2 " + idle}
              onClick={() => onOpenChange(false)}
              title="close"
            >
              ✕
            </button>
          </div>
          {(ses.calibrateStatus !== "idle" || ses.lastCalibrateMs != null) && (
            <span className={cap}>
              {ses.calibrateStatus !== "idle" && CALIB[ses.calibrateStatus]
                ? `${CALIB[ses.calibrateStatus]}${
                    ses.calibrateStatus === "done" && ses.lastCalibrateMs != null
                      ? ` ${ses.lastCalibrateMs} ms`
                      : ""
                  }`
                : ses.lastCalibrateMs != null
                  ? `last calibrate ${ses.lastCalibrateMs} ms`
                  : ""}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
