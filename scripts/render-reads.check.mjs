#!/usr/bin/env node
/**
 * Render-reads check (02-PLAN 3.4): no component reads engine state DURING RENDER — strict.
 *
 * Render reads the snapshot hooks only (useTransport(), useArrangement(), useMixer(),
 * useSession(), useLibrary(), useInstrument() …); `useEngine()` — subscribe + re-render — is gone.
 * The engine itself may still be read where the live value is what you want: event handlers,
 * effects, rAF loops, timers.
 *
 * How: the TypeScript compiler parses every .tsx/.ts under src/daw (not engine.ts or engine/),
 * finds EVERY `engine.x` read, and walks up to the nearest enclosing function:
 *   - a component (function / arrow named Capitalized), a hook (named use…), a callback passed
 *     to useMemo, or a callback invoked inside JSX — that's render: FAIL
 *   - any other nested function (onClick, useEffect, useRafLoop, setTimeout …) — allowed
 *   - top level of a module — allowed (runs once, not per render)
 * CHECKED maps fields to their module only so a failure can name the hook to use.
 *
 *   node scripts/render-reads.check.mjs
 */
import ts from "typescript";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const SRC = join(ROOT, "src/daw");

// module → fields (properties, or methods when the name ends in "()")
const CHECKED = {
  transport: [
    "playing", "sequencePlaying", "arrangeMode", "transportMode", "bouncing", "bounceId",
    "bounceProgress", "bouncePhase", "recording", "recordArming", "loopOn", "bpm", "countInBars", "metronome",
    "followPlayhead", "launchQuant", "pendingLaunch()", "libraryPreviewing()",
    "transportState()", "contextState()",
  ],
  lab: ["track", "buffers", "loading", "ready", "error", "duration", "levelMatch", "lmDb", "wet"],
  session: ["audioNudges", "midiStatus", "hasMidiInput", "inputStatus", "audioPrefs", "inputDevices", "outputDevices", "audioDevicesLabeled", "calibrateStatus", "lastCalibrateMs", "supportsSinkId()", "selectedInputLabel()", "estimatedLatencyMs()", "effectiveLatencyMs()", "monitorFxLatencyMs()", "audioCapabilityReport()", "saveStatus", "saveError", "masterMeterPost"],
  mixer: ["masterVol", "limiter", "masterDevices()", "trackDevices()", "hasFxClipboard()", "fxClipboardLabel()"],
  arrangement: ["arrangement", "insertBeat", "selTrackId", "selClip", "armedChannel", "braceFocus", "timeSel", "selClips", "primaryClip()", "getArrClip()", "undoStamp", "recordStamp"],
};
const FIELDS = new Map();
for (const [mod, list] of Object.entries(CHECKED))
  for (const f of list) FIELDS.set(f.replace("()", ""), { mod, call: f.endsWith("()") });

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "engine" || name === "node_modules") continue;
      walk(p, out);
    } else if (/\.(tsx|ts)$/.test(name) && !/\.d\.ts$/.test(name) && name !== "engine.ts") out.push(p);
  }
  return out;
}

const fnName = (fn) => {
  if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  const p = fn.parent;
  if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  // export default function () {} / memo(function X …) etc.
  if (p && ts.isCallExpression(p)) {
    const q = p.parent;
    if (q && ts.isVariableDeclaration(q) && ts.isIdentifier(q.name)) return q.name.text;
  }
  return null;
};
const calleeName = (call) => {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  return null;
};

/** null = allowed; otherwise why it's a render read */
function renderContext(node) {
  for (let p = node.parent; p; p = p.parent) {
    const isFn =
      ts.isArrowFunction(p) || ts.isFunctionExpression(p) || ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p);
    if (!isFn) continue;
    const name = fnName(p);
    if (name && /^[A-Z]/.test(name)) return `render of <${name}>`;
    if (name && /^use[A-Z]/.test(name)) return `hook ${name}`;
    const call = p.parent && ts.isCallExpression(p.parent) ? p.parent : null;
    if (call && calleeName(call) === "useMemo") return "useMemo (runs in render)";
    // render-prop / map callback inside JSX still runs during render
    if (call && ts.isJsxExpression(call.parent ?? {}) ) return "a callback called while rendering JSX";
    if (call && ["map", "filter", "some", "every", "find", "reduce", "flatMap"].includes(calleeName(call) ?? "")) {
      // a .map() in render: keep walking up — whatever encloses it decides
      continue;
    }
    return null; // a handler / effect / timer / rAF callback
  }
  return null; // module top level
}

const fails = [];
let reads = 0;
for (const file of walk(SRC)) {
  const text = readFileSync(file, "utf8");
  if (!/\bengine\b/.test(text)) continue;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const holders = new Set(["engine"]);
  const visit = (n) => {
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && holders.has(n.expression.text)) {
      // strict: ANY engine member read during render fails — the field table only names the
      // hook to use instead
      const isCall = ts.isCallExpression(n.parent) && n.parent.expression === n;
      const known = FIELDS.get(n.name.text);
      const f = { mod: known?.mod ?? "engine", call: isCall };
      {
        const isWrite = ts.isBinaryExpression(n.parent) && n.parent.left === n && n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
        if (!isWrite) {
          reads++;
          const why = renderContext(n);
          if (why) {
            const { line } = sf.getLineAndCharacterOfPosition(n.getStart());
            fails.push(`${relative(ROOT, file)}:${line + 1}  ${n.getText()}${f.call ? "()" : ""} — ${f.mod} field read in ${why}`);
          }
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

if (fails.length) {
  console.error(`render-reads check: ${fails.length} render read(s) of engine state — read a snapshot hook instead (useTransport(), useArrangement(), useMixer(), useSession(), useLibrary(), useInstrument() …):\n  ` + fails.join("\n  "));
  process.exit(1);
}
console.log(`render-reads check: ok (${reads} engine reads, none during render)`);
