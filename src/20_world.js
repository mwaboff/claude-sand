S.world = (() => {
  'use strict';
  const { rnd, rndInt, chance } = S.core;
  const MAT = S.MAT;
  const { K, F, WALL } = MAT;
  const { KIND, LIFE0, FLAM, EXPL, BURNTIME, FILL, PAINTOVER } = MAT.T;
  const EMPTY = 0;
  const ISFIRE = new Uint8Array(MAT.NMAT);   // 1 for FIRE-kind ids: set() flips w.hot when it writes one
  for (let t = 0; t < MAT.NMAT; t++) ISFIRE[t] = KIND[t] === K.FIRE ? 1 : 0;

  // Grid layout: interior W x H surrounded by a 1-cell WALL border, so physics never bounds-checks.
  // Interior cell (x, y) with 0 <= x < W, 0 <= y < H lives at idx(x, y) = (y + 1) * SW + (x + 1).
  // The four cell arrays are allocated once at a fixed capacity and never replaced: physics and render bind
  // them as constants, and init() only changes the dimensions. CAP covers render's 110k-cell budget plus the
  // border for any aspect ratio (a 6875x16 grid would need 123,786 cells); a bigger init() throws.
  const CAP = 1 << 17;
  const type = new Uint8Array(CAP), shade = new Uint8Array(CAP), life = new Uint16Array(CAP), flags = new Uint8Array(CAP);
  // hot: "the grid may contain FIRE or BURNING cells". Raised by set()/ignite()/restore(), lowered by the renderer
  // when a full pass finds none, so calm scenes skip the per-cell flame checks (see render.draw).
  const w = { W: 0, H: 0, SW: 0, SH: 0, N: 0, type, shade, life, flags, par: 0, hot: 1 };
  let par = 0;       // mirror of w.par: the parity physics stamps on cells it creates this tick (F.PARITY >> 1)
  let snap = null;   // single-level undo

  function init(W, H) {
    const N = (W + 2) * (H + 2);
    if (!(W >= 1 && H >= 1 && N <= CAP)) throw new RangeError(`world.init: ${W}x${H} exceeds the ${CAP}-cell capacity`);
    w.W = W; w.H = H; w.SW = W + 2; w.SH = H + 2; w.N = N;
    snap = null;
    reset();
  }

  function reset() {
    const { N, SW, SH } = w;
    type.fill(EMPTY, 0, N); shade.fill(0, 0, N); life.fill(0, 0, N); flags.fill(0, 0, N);
    w.hot = 0;
    for (let x = 0; x < SW; x++) { type[x] = WALL; type[(SH - 1) * SW + x] = WALL; }
    for (let y = 0; y < SH; y++) { type[y * SW] = WALL; type[y * SW + SW - 1] = WALL; }
  }

  const idx = (x, y) => (y + 1) * w.SW + x + 1;
  /** Physics sets this at the start of every tick so cells created mid-tick are neither frozen nor double-updated. */
  function setPar(p) { par = p; w.par = p; }

  /** Overwrite cell i with material `mat`: fresh random shade, life from the table (+0..50% jitter), clean flags. */
  function set(i, mat, lifeOverride) {
    type[i] = mat;
    shade[i] = rnd() & 255;
    const l0 = LIFE0[mat];
    life[i] = lifeOverride !== undefined ? lifeOverride : l0 ? l0 + rndInt((l0 >> 1) + 1) : 0;
    flags[i] = par << 1;
    w.hot |= ISFIRE[mat];
  }

  /** The one ignition path (explosives get a 4-tick fuse; flammables burn for BURNTIME). Returns true if ignited. */
  function ignite(i) {
    const t = type[i];
    if (flags[i] & F.BURNING) return false;
    if (EXPL[t] > 0) { flags[i] |= F.BURNING; life[i] = 4; w.hot = 1; return true; }
    if (BURNTIME[t] > 0) {
      flags[i] |= F.BURNING; w.hot = 1;
      // A cell that was extinguished mid-burn keeps its remaining life (oil on water burns out, not forever).
      if (!(life[i] > 0 && life[i] < BURNTIME[t])) life[i] = BURNTIME[t];
      return true;
    }
    return false;
  }

  /** Circle brush of radius r (interior coords). Eraser paints over anything; other materials only fill EMPTY;
   *  FIRE additionally ignites flammable cells it is painted onto. */
  function paint(cx, cy, r, mat) {
    cx |= 0; cy |= 0; r |= 0;
    const { W, H, SW } = w;
    const fill = FILL[mat], over = PAINTOVER[mat], isFire = KIND[mat] === K.FIRE;
    const r2 = r * r;
    const y0 = Math.max(0, cy - r), y1 = Math.min(H - 1, cy + r);
    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      const hw = Math.sqrt(r2 - dy * dy) | 0;   // half-width of the disc on this row: no per-cell circle test
      const x0 = Math.max(0, cx - hw), x1 = Math.min(W - 1, cx + hw);
      let i = (y + 1) * SW + x0 + 1;
      for (let x = x0; x <= x1; x++, i++) {
        const t = type[i];
        if (over) { if (t !== EMPTY) set(i, EMPTY); continue; }
        if (fill < 255 && !chance(fill)) continue;
        if (t === EMPTY) set(i, mat);
        else if (isFire && FLAM[t] > 0) ignite(i);
      }
    }
  }

  /** Stroke from (x0,y0) to (x1,y1): paint() at points spaced so circles overlap. */
  function line(x0, y0, x1, y1, r, mat) {
    const dx = x1 - x0, dy = y1 - y0;
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / Math.max(1, r >> 1)));
    for (let s = 0; s <= steps; s++) {
      paint(Math.round(x0 + dx * s / steps), Math.round(y0 + dy * s / steps), r, mat);
    }
  }

  function snapshot() {
    const N = w.N;
    if (!snap) snap = { type: new Uint8Array(N), shade: new Uint8Array(N), life: new Uint16Array(N), flags: new Uint8Array(N) };
    snap.type.set(type.subarray(0, N)); snap.shade.set(shade.subarray(0, N));
    snap.life.set(life.subarray(0, N)); snap.flags.set(flags.subarray(0, N));
    snap.valid = true;
  }
  function canRestore() { return !!(snap && snap.valid); }
  /** Restore the snapshot. Callers must follow with physics.reset(): the ring and the DETONATING / parity bits
   *  in the restored flags belong to the old timeline (R28). */
  function restore() {
    if (!canRestore()) return false;
    type.set(snap.type); shade.set(snap.shade); life.set(snap.life); flags.set(snap.flags);
    snap.valid = false;
    w.hot = 1;
    return true;
  }

  function countNonEmpty() {
    const { W, H, SW } = w;
    let n = 0;
    for (let y = 1; y <= H; y++) { const b = y * SW; for (let x = 1; x <= W; x++) if (type[b + x] !== EMPTY) n++; }
    return n;
  }

  // ---- RLE of the interior `type` array (row-major). Bytes: [id, run varint (7 bits/byte, LSB first)]*.
  function encode() {
    const { W, H, SW } = w;
    const out = [];
    let cur = -1, run = 0;
    const flush = () => {
      if (run === 0) return;
      out.push(cur);
      let n = run;
      while (n >= 128) { out.push((n & 127) | 128); n >>>= 7; }
      out.push(n);
    };
    for (let y = 1; y <= H; y++) {
      const b = y * SW;
      for (let x = 1; x <= W; x++) {
        const t = type[b + x];
        if (t === cur) run++; else { flush(); cur = t; run = 1; }
      }
    }
    flush();
    return Uint8Array.from(out);
  }

  /** Decode bytes produced by encode() for a grid of sw x sh into this grid (bottom-left anchored overlap).
   *  Returns false on malformed data (grid is reset first either way). Unknown ids become EMPTY. */
  function decode(bytes, sw, sh) {
    const { W, H } = w;
    reset();
    if (!(sw >= 1 && sh >= 1 && sw <= 4096 && sh <= 4096 && sw * sh <= 4e6)) return false;
    const cells = new Uint8Array(sw * sh);
    let p = 0, o = 0;
    while (p < bytes.length) {
      const id = bytes[p++];
      let run = 0, shift = 0, b;
      do {
        if (p >= bytes.length) return false;
        b = bytes[p++]; run |= (b & 127) << shift; shift += 7;
      } while (b & 128);
      if (o + run > cells.length) return false;
      const m = MAT[id];
      const t = m && m.valid && !m.hidden && (id === EMPTY || KIND[id] !== K.EMPTY) ? id : EMPTY;   // tools are not cells
      cells.fill(t, o, o + run);
      o += run;
    }
    if (o !== cells.length) return false;
    const cw = Math.min(W, sw), ch = Math.min(H, sh);
    for (let y = 0; y < ch; y++) {
      const sy = sh - ch + y, dy = H - ch + y;
      for (let x = 0; x < cw; x++) {
        const t = cells[sy * sw + x];
        if (t !== EMPTY) set(idx(x, dy), t);
      }
    }
    return true;
  }

  return Object.assign(w, {
    init, reset, idx, setPar, set, ignite, paint, line,
    snapshot, restore, canRestore, countNonEmpty, encode, decode,
  });
})();
