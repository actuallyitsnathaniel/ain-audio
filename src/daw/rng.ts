// ── rng — the engine's randomness, seedable for offline bounces ──
// Live playback stays random (Math.random). An offline bounce seeds it so the same
// session renders the same bits every time — synth unison phases, sampler humanize,
// drum noise offsets and generated reverb IRs included.

let next: () => number = Math.random;

/** A float in [0, 1), like `Math.random()`. */
export const rand = (): number => next();

/** A standalone mulberry32 stream: floats in [0, 1), the same sequence for the same seed. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic `rand()` until `unseed()`. */
export function seedRandom(seed: number): void {
  next = prng(seed);
}

/** Back to `Math.random`. */
export function unseed(): void {
  next = Math.random;
}
