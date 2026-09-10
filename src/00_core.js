S.core = (() => {
  'use strict';
  // ---- xorshift32 PRNG: fast, seedable (deterministic tests), no floats in the hot loop.
  // The state and the result are kept as *signed* int32 on purpose: a uint32 above 2^30 does not fit a Smi, so
  // storing or returning it makes V8 allocate a HeapNumber per call (~1 MB of garbage per 300 ticks). Callers
  // only ever mask bits out of the result, which is sign-agnostic; rndInt() reinterprets as unsigned itself.
  let seed = 0x9e3779b9 | 0;
  function srand(s) { seed = (s | 0) || 1; }
  /** Random int32 (all 32 bits are random; the sign bit is bit 31). */
  function rnd() {
    let x = seed;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    seed = x | 0;
    return x;
  }
  /** true with probability p255/256 (p255 in 0..255). chance(255) is ~99.6%, chance(0) never. */
  function chance(p255) { return (rnd() & 255) < p255; }
  /** integer in [0, n) for 0 < n < 65536: a 16-bit random scaled by n (a multiply-shift; no integer modulo). */
  function rndInt(n) { return ((rnd() & 0xffff) * n) >>> 16; }

  // ---- tiny pub/sub. Listeners live for the page, so there is no off(). Events (PLAN §11): material, brush,
  // pause, speed, uihidden-toggle, layout, resize, toast, undo, undo-available, escape.
  const bus = (() => {
    const map = new Map();
    return {
      on(evt, fn) { (map.get(evt) || map.set(evt, []).get(evt)).push(fn); return fn; },
      emit(evt, ...args) { const l = map.get(evt); if (l) for (let k = 0; k < l.length; k++) l[k](...args); },
    };
  })();

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  /** '#rgb' | '#rrggbb' -> [r,g,b] */
  function hexToRgb(h) {
    h = h.replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    const n = parseInt(h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  return { srand, rnd, chance, rndInt, bus, clamp, hexToRgb };
})();
