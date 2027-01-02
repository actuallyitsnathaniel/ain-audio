import { useEffect, useRef } from "react";

// Runs fn() every animation frame, with a fallback interval so a throttled or
// hidden tab (where rAF is suspended) still ticks. Ported from daw-ui.jsx.
//
// fn(rendered): `rendered` is true on the first tick after the component re-rendered (the
// latest fn is a new closure), so a loop that only draws on change can redraw for new props /
// state without a `useEffect` that flags every render.
export function useRafLoop(fn: (rendered: boolean) => void) {
  const fnRef = useRef(fn);
  // keep the latest callback without re-subscribing the rAF loop
  useEffect(() => {
    fnRef.current = fn;
  });
  useEffect(() => {
    let id = 0;
    let lastRaf = 0;
    let lastFn: ((rendered: boolean) => void) | null = null;
    const tick = () => {
      const f = fnRef.current;
      const rendered = f !== lastFn;
      lastFn = f;
      f(rendered);
    };
    const loop = () => {
      lastRaf = performance.now();
      tick();
      id = requestAnimationFrame(loop);
    };
    id = requestAnimationFrame(loop);
    const iv = window.setInterval(() => {
      if (performance.now() - lastRaf > 300) tick();
    }, 120);
    return () => {
      cancelAnimationFrame(id);
      clearInterval(iv);
    };
  }, []);
}
