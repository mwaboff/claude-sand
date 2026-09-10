S.physics = (() => {
  'use strict';
  const { rnd, rndInt, chance } = S.core;
  const MAT = S.MAT;
  const world = S.world;
  const { K, F, WALL, NMAT } = MAT;
  const { KIND, DENSITY, SPREAD, SLIP, FLAM, HEAT, HARD, EXPL, LIFE0, BURNINTO, BURNALT, BURNALTP, SPECIAL } = MAT.T;
  const { RA, RB, RC, RAC, RBC } = MAT;
  const I = MAT.ids;
  const EMPTY = 0, FIRE = MAT.FIRE, SMOKE = I.SMOKE, STEAM = I.STEAM, WATER = I.WATER;
  const BURNING = F.BURNING, PARITY = F.PARITY, DET = F.DETONATING;
  const set = world.set, ignite = world.ignite;

  // Derived per-material tables (built once):
  //   ACTIVE = needs the per-cell update even when not burning (everything except plain solids; R30)
  //   HASRX  = is `a` in at least one reaction, so checkReactions() can be skipped for the rest
  //   FLAMH  = FLAM halved for burning (not fire) cells; 255 ("always") stays 255 so fuses burn reliably
  //   SINK   = density a falling powder/liquid must beat to move into a cell: -128 for EMPTY (always), the real
  //            density for fluids (liquid/gas/fire), 127 for everything else (never). One compare, no branches.
  //   FLOW   = same for a liquid's sideways moves, which only pass through EMPTY or a strictly lighter liquid
  //   RISE   = mirror image for gases moving up: 127 for EMPTY, density for fluids, -128 otherwise
  const ACTIVE = new Uint8Array(NMAT), HASRX = new Uint8Array(NMAT), FLAMH = new Uint8Array(NMAT);
  const SINK = new Int8Array(NMAT), FLOW = new Int8Array(NMAT), RISE = new Int8Array(NMAT);
  for (let t = 0; t < NMAT; t++) {
    const k = KIND[t];
    const fluid = k === K.LIQUID || k === K.GAS || k === K.FIRE;
    SINK[t] = t === EMPTY ? -128 : fluid ? DENSITY[t] : 127;
    FLOW[t] = t === EMPTY ? -128 : k === K.LIQUID ? DENSITY[t] : 127;
    RISE[t] = t === EMPTY ? 127 : fluid ? DENSITY[t] : -128;
    ACTIVE[t] = (k !== K.SOLID || SPECIAL[t] !== 0) && k !== K.EMPTY && t !== WALL ? 1 : 0;
    FLAMH[t] = FLAM[t] === 255 ? 255 : FLAM[t] >> 1;
    for (let b = 0; b < NMAT; b++) if (RC[(t << 6) | b] !== 0) { HASRX[t] = 1; break; }
  }
  HASRX[WATER] = 1;   // the hard-coded extinguish rule (R29) lives in checkReactions too
  // 256 ray directions for explosions, pre-rounded to integer offsets per step: RX/RY[(dir << 5) | d], d < 32.
  const RMAX = 31;
  const RX = new Int8Array(256 * 32), RY = new Int8Array(256 * 32);
  for (let a = 0; a < 256; a++) {
    const c = Math.cos(a * Math.PI / 128), s = Math.sin(a * Math.PI / 128);
    for (let d = 0; d <= RMAX; d++) { RX[(a << 5) | d] = Math.round(c * d); RY[(a << 5) | d] = Math.round(s * d); }
  }

  // ---- Explosion ring (R26): at most PER_TICK detonations *and* STEP_BUDGET ray steps per tick; the rest carry
  // over to following ticks. The step budget is what bounds the worst frame: a C4 blast walks ~4k ray steps, a
  // gunpowder grain ~130, so 64 C4 charges in one tick would otherwise cost 20x more than 64 grains. 40k steps
  // is ~10 C4 or ~20 TNT blasts per tick (about 1 ms on a desktop core); a 250-charge chain staggers over ~2 s.
  const CAP = 1 << 16, MASK = CAP - 1, PER_TICK = 64, STEP_BUDGET = 60000;
  const qi = new Int32Array(CAP), qr = new Uint8Array(CAP);
  let qh = 0, qn = 0;
  let frame = 0, blasts = 0, steps = 0;

  // The grid arrays are allocated once by world (fixed capacity, see world.init) so they can be bound here as
  // `const`: V8 then treats them as constants inside the hot loop instead of re-loading a mutable closure slot
  // after every call. Only the dimensions change per init and are re-read by bind().
  const type = world.type, shade = world.shade, life = world.life, flags = world.flags;
  const stamp = new Int32Array(type.length);   // per-blast visited mask: stamp[j] === stampId inside detonate()
  let stampId = 0;
  const NB = new Int32Array(4);                // cardinal neighbour offsets: up, down, left, right (set by bind)
  let SW = 0, W = 0, H = 0;
  let pbit = 0;                                // this tick's parity bit (F.PARITY or 0), stamped by swap()
  function bind() {
    if (SW === world.SW && H === world.H) return;
    SW = world.SW; W = world.W; H = world.H;
    NB[0] = -SW; NB[1] = SW; NB[2] = -1; NB[3] = 1;
  }

  /** Queue a blast of radius r at cell i. No-op (false) if the cell is already DETONATING or the ring is full. */
  function queueDetonate(i, r) {
    bind();
    if (flags[i] & DET) return false;
    if (qn >= CAP) return false;
    flags[i] |= DET;
    const p = (qh + qn) & MASK;
    qi[p] = i; qr[p] = r; qn++;
    return true;
  }

  function flushExplosions() {
    let n = qn < PER_TICK ? qn : PER_TICK;   // entries queued during this flush wait for the next tick
    steps = 0;
    while (n-- > 0 && steps < STEP_BUDGET) {
      const i = qi[qh], r = qr[qh];
      qh = (qh + 1) & MASK; qn--;
      if (!(flags[i] & DET)) continue;       // cell was replaced (dissolved, eaten by acid...) before it went off
      detonate(i, r);
    }
  }

  /** Instant raycast blast of radius r centred on cell ci (R26). Cells this blast has already destroyed are
   *  stamped and treated as free passage by later rays (they are FIRE/SMOKE/EMPTY, hardness 0, either way), so
   *  the ~20 rays that all cross the same inner cells do not re-roll and re-write them. */
  function detonate(ci, r) {
    bind();
    blasts++;
    if (r > RMAX) r = RMAX;
    set(ci, FIRE);                            // clears DETONATING
    stampId = (stampId + 1) | 0;
    if (stampId === 0) { stamp.fill(0); stampId = 1; }   // wrapped after 2^32 blasts: restart the stamp space
    const sid = stampId;
    stamp[ci] = sid;
    let rays = r * 6; if (rays < 32) rays = 32; else if (rays > 180) rays = 180;
    const e0 = 0.5 + r / 36;                  // gunpowder .61, TNT 1.0, C4 1.22 (C4 cracks stone much deeper)
    const fall = 1 / r, inner = r * 0.45;
    let n = 0;
    for (let a = 0; a < rays; a++) {
      const base = (((a << 8) / rays) | 0) << 5;
      let e = e0;
      for (let d = 1; d <= r; d++) {
        n++;
        e -= fall;
        const j = ci + RY[base | d] * SW + RX[base | d];
        const t = type[j];
        if (EXPL[t] !== 0) { queueDetonate(j, EXPL[t]); continue; }   // chain: never consumed in place
        // Spent rays (gunpowder/methane start below full energy) still carry the chain through empty cells.
        if (e <= 1e-6) { if (t === EMPTY) continue; break; }
        if (stamp[j] === sid) continue;       // destroyed earlier in this blast
        if (t === EMPTY || (HARD[t] < e && HARD[t] < 1)) {   // hardness 1 (steel, wall) is never destroyed
          if (d < inner) set(j, FIRE, 4 + rndInt(12));
          else if (chance(89)) set(j, SMOKE);
          else if (t !== EMPTY) set(j, EMPTY);   // an EMPTY cell staying EMPTY needs no write
          stamp[j] = sid;
          e -= HARD[t] * 0.5;
        } else break;                         // hard cell (steel, wall, distant stone) stops the ray
      }
    }
    steps += n;
  }

  /** Swap two cells and stamp both with this tick's parity. Also drops DETONATING: the ring stores cell
   *  indices, so a primed cell that gets displaced (a fluid sinking through primed methane) must become
   *  re-queueable instead of carrying a bit whose ring entry now points elsewhere. */
  function swap(i, j) {
    const pb = pbit;
    let t = type[i]; type[i] = type[j]; type[j] = t;
    t = shade[i]; shade[i] = shade[j]; shade[j] = t;
    t = life[i]; life[i] = life[j]; life[j] = t;
    t = flags[i]; flags[i] = (flags[j] & ~(PARITY | DET)) | pb; flags[j] = (t & ~(PARITY | DET)) | pb;
  }

  /** Try to ignite the 4 cardinal + 2 random diagonal neighbours. `P` is the per-material chance table: FLAM
   *  for fire and lava, FLAMH (halved) for burning cells. Two 32-bit randoms supply all six 8-bit rolls. */
  function igniteAround(i, P) {
    const r1 = rnd();
    let j = i - SW;
    if ((r1 & 255) < P[type[j]]) ignite(j);
    j = i + SW;
    if (((r1 >>> 8) & 255) < P[type[j]]) ignite(j);
    j = i - 1;
    if (((r1 >>> 16) & 255) < P[type[j]]) ignite(j);
    j = i + 1;
    if ((r1 >>> 24) < P[type[j]]) ignite(j);
    const r2 = rnd();
    j = i - SW + ((r2 & 1) << 1) - 1;       // bit 0 / bit 1 pick the diagonal side: +1 or -1, no branch
    if (((r2 >>> 8) & 255) < P[type[j]]) ignite(j);
    j = i + SW + (r2 & 2) - 1;
    if (((r2 >>> 16) & 255) < P[type[j]]) ignite(j);
  }

  /** One random cardinal neighbour reaction (R9) plus the hard-coded water-extinguish rule (R29). */
  function checkReactions(i, t, rv) {
    const j = i + NB[rv & 3];
    const tj = type[j];
    if (t === WATER && (flags[j] & BURNING) !== 0 && chance(38)) {
      flags[j] &= ~BURNING;
      if (chance(20)) { set(i, STEAM); return; }
    }
    const k = (t << 6) | tj;
    const c = RC[k];
    if (c !== 0 && ((rv >>> 2) & 255) < c) {
      if (RB[k] >= 0 && chance(RBC[k])) set(j, RB[k]);
      if (RA[k] >= 0 && chance(RAC[k])) set(i, RA[k]);
    }
  }

  /** Advance a BURNING cell. Returns true if the cell must skip movement this tick (queued or converted). */
  function burn(i, t) {
    let l = life[i];
    if (l > 0) { l--; life[i] = l; }
    if (l === 0) {
      if (EXPL[t] !== 0) { queueDetonate(i, EXPL[t]); return true; }   // R27: no-op if already queued
      set(i, chance(BURNALTP[t]) ? BURNALT[t] : BURNINTO[t]);
      return true;
    }
    const up = i - SW;
    if (type[up] === EMPTY) {
      if (chance(64)) set(up, FIRE, 10 + rndInt(12));
      else if (chance(10)) set(up, SMOKE);
    }
    igniteAround(i, FLAMH);
    return false;
  }

  // Behaviours slice bits from the cell's 32-bit random rv: bits 0-1 neighbour, 2-9 reaction roll, 10 direction
  // (((rv >>> 9) & 2) - 1 is +1 or -1 without a branch), 11-18 slip/move roll. Rare paths call chance().
  function updatePowder(i, t, rv) {
    const d = DENSITY[t];
    let j = i + SW;
    if (SINK[type[j]] < d) { swap(i, j); return; }
    // Diagonal slide: the slip roll is independent of the target, so test the target first (cheaper).
    j += ((rv >>> 9) & 2) - 1;
    if (SINK[type[j]] < d && ((rv >>> 11) & 255) < SLIP[t]) swap(i, j);
  }

  function updateLiquid(i, t, rv) {
    if (HEAT[t] !== 0) igniteAround(i, FLAM);   // lava
    const d = DENSITY[t];
    let j = i + SW;
    if (SINK[type[j]] < d) { swap(i, j); return; }
    const dir = ((rv >>> 9) & 2) - 1;
    j += dir;
    if (FLOW[type[j]] < d) { swap(i, j); return; }
    // Horizontal spread: walk up to SPREAD cells through EMPTY / strictly lighter liquid, move to the farthest.
    const n = SPREAD[t];
    let best = 0;
    j = i;
    for (let s = 0; s < n; s++) {
      j += dir;
      if (FLOW[type[j]] < d) best = j; else break;
    }
    if (best !== 0) swap(i, best);
  }

  function updateGas(i, t, rv) {
    if (LIFE0[t] !== 0) {
      let l = life[i];
      if (l === 0 || --l === 0) {
        set(i, t === STEAM && chance(77) ? WATER : EMPTY);
        return;
      }
      life[i] = l;
    }
    const up = i - SW;
    const tj = type[up];
    if (tj === WALL) {                        // top row (R4)
      if (t === SMOKE) { set(i, EMPTY); return; }
      if (t === STEAM) { set(i, chance(26) ? WATER : EMPTY); return; }
    }
    if (((rv >>> 11) & 255) >= 153) return;   // 60% chance to move
    if (RISE[tj] > DENSITY[t]) { swap(i, up); return; }
    const dir = ((rv >>> 9) & 2) - 1;
    let j = up + dir;
    if (type[j] === EMPTY) { swap(i, j); return; }
    j = i + dir;
    if (type[j] === EMPTY) swap(i, j);
  }

  function updateFire(i, rv) {
    let l = life[i];
    if (l === 0 || --l === 0) { set(i, chance(51) ? SMOKE : EMPTY); return; }
    life[i] = l;
    igniteAround(i, FLAM);
    if (((rv >>> 11) & 255) >= 179) return;   // 70% chance to rise
    const up = i - SW;
    if (type[up] === EMPTY) { swap(i, up); return; }
    const j = up + ((rv >>> 9) & 2) - 1;
    if (type[j] === EMPTY) swap(i, j);
  }

  const POWDER = K.POWDER, LIQUID = K.LIQUID, GAS = K.GAS, FIREK = K.FIRE;
  function tick() {
    bind();
    frame++;
    const par = frame & 1;
    world.setPar(par);
    const pb = par << 1;
    pbit = pb;
    for (let y = H; y >= 1; y--) {            // storage rows; interior is 1..H, scanned bottom-up
      const row = y * SW;
      const ltr = (frame + y) & 1;            // alternate direction per row and frame: no left/right bias
      const step = ltr ? 1 : -1;
      const end = ltr ? row + W + 1 : row;
      for (let i = ltr ? row + 1 : row + W; i !== end; i += step) {
        const t = type[i];
        let fl = flags[i];
        // R30: EMPTY and non-burning plain solids are free (no parity write, no reaction check).
        if (ACTIVE[t] === 0 && (fl & BURNING) === 0) continue;
        if ((fl & PARITY) === pb) continue;   // already moved into / created in this cell this tick
        fl = (fl & ~PARITY) | pb;
        flags[i] = fl;
        if ((fl & DET) !== 0) continue;       // primed explosive: frozen until flushExplosions() sets it off
        const rv = rnd();                     // one 32-bit random per cell (bit layout above)
        if (HASRX[t] !== 0) {
          checkReactions(i, t, rv);
          if (type[i] !== t) continue;        // reaction replaced this cell; the new cell carries the parity stamp
        }
        if ((fl & BURNING) !== 0 && burn(i, t)) continue;
        const kind = KIND[t];
        if (kind === POWDER) updatePowder(i, t, rv);
        else if (kind === LIQUID) updateLiquid(i, t, rv);
        else if (kind === GAS) updateGas(i, t, rv);
        else if (kind === FIREK) updateFire(i, rv);
        // SOLID specials (ice, plant): reactions only
      }
    }
    flushExplosions();
  }

  /** Drain the blast ring and restart the frame counter (R28). Also clears DETONATING and parity bits so cells
   *  restored by undo / load are all processed on the very next tick. */
  function reset() {
    qh = 0; qn = 0; frame = 0; blasts = 0; steps = 0;
    bind();
    for (let i = 0, n = world.N; i < n; i++) flags[i] &= ~(DET | PARITY);
    world.setPar(0);
  }

  function stats() { return { frame, blasts, queued: qn, steps }; }

  return { tick, detonate, queueDetonate, reset, stats };
})();
