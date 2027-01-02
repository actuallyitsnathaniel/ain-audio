// Imperative per-frame DOM writes that only touch the DOM when the value changed (audit P8).
//
// Meters and readouts run in rAF loops. Writing `textContent` replaces the text node even when
// the string is the same, and every style write is a chance to invalidate style / layout — at
// 60 fps across dozens of meters that kept the stopped studio rendering every frame. These
// helpers remember the last value written per element (not read back: the browser may serialize
// a style differently from what was set) and skip identical writes.

const lastText = new WeakMap<Node, string>();
const lastStyle = new WeakMap<HTMLElement, Map<string, string>>();

/** Set an element's text if it differs from the last text written through here. */
export function writeText(el: Node | null, text: string): void {
  if (!el || lastText.get(el) === text) return;
  lastText.set(el, text);
  el.textContent = text;
}

/** Set one inline style property (kebab-case, e.g. "width") if it differs from the last write. */
export function writeStyle(el: HTMLElement | null, prop: string, value: string): void {
  if (!el) return;
  let m = lastStyle.get(el);
  if (!m) lastStyle.set(el, (m = new Map()));
  if (m.get(prop) === value) return;
  m.set(prop, value);
  el.style.setProperty(prop, value);
}

/** A 0..1 fraction as a CSS percentage, rounded to 0.01% — finer than any pixel, so meters
 * that settle (silence, a held peak) stop writing. */
export const pct = (frac: number): string => Math.round(frac * 10000) / 100 + "%";
