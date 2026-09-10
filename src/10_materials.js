S.MAT = (() => {
  'use strict';
  // Behaviour kinds. Physics switches on KIND[type]; everything else is numbers from the tables below.
  const K = { EMPTY: 0, POWDER: 1, LIQUID: 2, GAS: 3, SOLID: 4, FIRE: 5 };
  const NMAT = 64;               // ids are 0..63; 63 is the WALL border
  const WALL = 63;

  // Every field has a default; entries list only what differs.
  const DEFAULTS = {
    name: 'Unused', valid: false, hidden: false, category: 'Solids', kind: K.SOLID,
    colors: ['#f0f'],
    density: 10,       // heavier sinks through lighter (powders/liquids). Gases/fire negative. Solids never swap.
    spread: 0,         // liquids: max horizontal cells walked per tick (5 = water, 1 = lava)
    slip: 0.6,         // powders: chance to slide diagonally when blocked
    flammable: 0,      // 0..1 chance/tick to ignite when touching fire/heat/burning
    burnTime: 0,       // ticks a burning cell lasts
    burnsInto: 0,      // id after burning
    burnsIntoAlt: 0,   // alternative product (e.g. wood -> ash) ...
    burnsIntoAltP: 0,  // ... with this probability (0..1)
    heat: 0,           // 1 = ignites neighbours like fire (FIRE, LAVA)
    hardness: 0.5,     // 0..1 blast resistance. 1 = indestructible
    explosive: 0,      // > 0: blast radius when detonated
    life0: 0,          // initial life counter (fire lifetime, gas TTL); randomised +0..50% in world.set
    fill: 1,           // brush fill probability 0..1
    paintOver: false,  // brush replaces non-empty cells (eraser)
    tool: '',          // non-painting tools: 'pick' (eyedropper). Never stored in the grid.
    desc: '',          // one-line tooltip
  };

  // ---- Roster. Ids are sparse by category so new materials slot in without renumbering.
  const P = 'Powders', L = 'Liquids', SO = 'Solids', EX = 'Explosives', G = 'Gases', T = 'Tools';
  const RAW = {
    0:  { name: 'Empty', kind: K.EMPTY, density: 0, hardness: 0, colors: ['#0b0d12'], hidden: true },
    // Powders
    1:  { name: 'Sand', category: P, kind: K.POWDER, colors: ['#e0c080', '#d9b56f', '#e8cc90', '#cfa860'], density: 20, slip: 0.7, hardness: 0.3, fill: 0.5, desc: 'Falls and piles. Lava turns it to glass.' },
    2:  { name: 'Salt', category: P, kind: K.POWDER, colors: ['#f0f0f0', '#e4e4e8', '#f8f8fa'], density: 18, slip: 0.6, hardness: 0.2, fill: 0.5, desc: 'Dissolves slowly in water.' },
    3:  { name: 'Dirt', category: P, kind: K.POWDER, colors: ['#6b4a2b', '#5c3f22', '#7a5533'], density: 22, slip: 0.3, hardness: 0.3, fill: 0.5, desc: 'Heavy soil that piles steeply.' },
    4:  { name: 'Gunpowder', category: EX, kind: K.POWDER, colors: ['#2e2e33', '#3a3a40', '#26262a'], density: 16, slip: 0.6, flammable: 0.6, explosive: 4, hardness: 0.1, fill: 0.5, desc: 'Flashes and pops when lit. Chain reacts.' },
    5:  { name: 'Ash', category: P, kind: K.POWDER, colors: ['#8a8a8a', '#9a9a9a', '#767676'], density: 6, slip: 0.9, hardness: 0.05, fill: 0.5, desc: 'Light residue of burnt wood and plants.' },
    6:  { name: 'Snow', category: P, kind: K.POWDER, colors: ['#f4f8ff', '#e8f0fb', '#ffffff'], density: 8, slip: 0.2, hardness: 0.1, fill: 0.5, desc: 'Melts near heat.' },
    // Liquids
    10: { name: 'Water', category: L, kind: K.LIQUID, colors: ['#2f6fd8', '#3579e6', '#2a63c4'], density: 10, spread: 5, hardness: 0, fill: 0.5, desc: 'Flows, puts out fire, cools lava to stone.' },
    11: { name: 'Oil', category: L, kind: K.LIQUID, colors: ['#3b2f22', '#463726', '#2f251a'], density: 8, spread: 3, flammable: 0.4, burnTime: 120, burnsInto: 40, hardness: 0, fill: 0.5, desc: 'Floats on water. Very flammable.' },
    12: { name: 'Lava', category: L, kind: K.LIQUID, colors: ['#ff5a1a', '#ff7a20', '#e8420c', '#ffa030'], density: 30, spread: 1, heat: 1, hardness: 0.9, fill: 0.5, desc: 'Ignites everything it touches. Water hardens it.' },
    13: { name: 'Acid', category: L, kind: K.LIQUID, colors: ['#8cff3a', '#7de830', '#a0ff55'], density: 12, spread: 4, hardness: 0.1, fill: 0.5, desc: 'Dissolves most things. Glass and steel resist it.' },
    14: { name: 'Napalm', category: L, kind: K.LIQUID, colors: ['#d8842a', '#e39338', '#c97620'], density: 9, spread: 1, flammable: 0.9, burnTime: 600, burnsInto: 40, hardness: 0, fill: 0.5, desc: 'Sticky, burns long and hot.' },
    // Solids
    20: { name: 'Stone', category: SO, colors: ['#7d7f86', '#71737a', '#888a92'], hardness: 0.7, desc: 'Sturdy. Only big blasts break it.' },
    21: { name: 'Steel', category: SO, colors: ['#b8bcc6', '#aab0bb', '#c6cad3'], hardness: 1, desc: 'Indestructible. Shields from blasts.' },
    22: { name: 'Wood', category: SO, colors: ['#8b5a2b', '#7f5024', '#96633a', '#835429'], flammable: 0.08, burnTime: 400, burnsInto: 0, burnsIntoAlt: 5, burnsIntoAltP: 0.3, hardness: 0.4, desc: 'Burns slowly, leaves ash.' },
    26: { name: 'Glass', category: SO, colors: ['#a9d5e8', '#b9dff0', '#9cc9de'], hardness: 0.35, desc: 'Brittle but acid-proof.' },
    27: { name: 'Ice', category: SO, colors: ['#bfe6ff', '#aee0ff', '#d0eeff'], hardness: 0.3, desc: 'Melts near heat, slowly freezes water.' },
    28: { name: 'Plant', category: SO, colors: ['#3fae3f', '#36a136', '#4bbf4b', '#2f8f2f'], flammable: 0.15, burnTime: 90, burnsInto: 0, burnsIntoAlt: 5, burnsIntoAltP: 0.5, hardness: 0.1, desc: 'Grows into water. Burns fast.' },
    // Explosives
    23: { name: 'TNT', category: EX, colors: ['#d92b2b', '#c42323', '#e33333'], flammable: 1, explosive: 18, hardness: 0.2, desc: 'Big blast when lit or hit by another blast.' },
    24: { name: 'C4', category: EX, colors: ['#d9c9a0', '#cfbf95', '#e2d3ab'], flammable: 0, explosive: 26, hardness: 0.95, desc: 'Fire-proof. Only another blast sets it off.' },
    25: { name: 'Fuse', category: EX, colors: ['#b0a070', '#a89868'], flammable: 1, burnTime: 6, burnsInto: 0, hardness: 0.2, desc: 'Burns quickly along its length.' },
    // Gases & energy
    40: { name: 'Smoke', category: G, kind: K.GAS, colors: ['#5a5a60', '#66666c', '#4e4e54'], density: -1, life0: 180, hardness: 0, fill: 0.35, desc: 'Rises and fades.' },
    41: { name: 'Steam', category: G, kind: K.GAS, colors: ['#c8d3dd', '#d4dde6', '#bcc8d3'], density: -2, life0: 300, hardness: 0, fill: 0.35, desc: 'Rises, condenses back into water.' },
    42: { name: 'Methane', category: G, kind: K.GAS, colors: ['#7ea8a0', '#88b3aa', '#749e96'], density: -1, flammable: 0.9, burnTime: 2, burnsInto: 0, explosive: 3, life0: 0, hardness: 0, fill: 0.35, desc: 'Flammable gas. Flashes when lit.' },
    50: { name: 'Fire', category: G, kind: K.FIRE, colors: ['#ffd23a', '#ff9a1e', '#ff5a10', '#d92a0a'], density: -3, life0: 26, heat: 1, hardness: 0, fill: 1, desc: 'Ignites flammable materials.' },
    // Tools
    60: { name: 'Eraser', category: T, kind: K.EMPTY, colors: ['#0b0d12', '#1a1d26'], density: 0, hardness: 0, paintOver: true, desc: 'Removes anything.' },
    61: { name: 'Picker', category: T, kind: K.EMPTY, colors: ['#3a3f52', '#4a5068'], density: 0, hardness: 0, tool: 'pick', desc: 'Tap a cell to select its material.' },
    63: { name: 'Wall', kind: K.SOLID, colors: ['#000'], hardness: 1, hidden: true },
  };

  const CATEGORIES = [P, L, SO, EX, G, T];

  // ---- Normalise into a dense 64-entry array.
  const MAT = new Array(NMAT);
  for (let id = 0; id < NMAT; id++) {
    const raw = RAW[id];
    MAT[id] = Object.assign({ id }, DEFAULTS, raw || {}, raw ? { valid: true } : {});
  }
  // Selectable materials in display order (by category, then id).
  const list = [];
  for (const cat of CATEGORIES) for (let id = 0; id < NMAT; id++) {
    const m = MAT[id];
    if (m.valid && !m.hidden && m.category === cat) list.push(m);
  }
  const ids = {};
  for (const m of MAT) if (m.valid) ids[m.name.toUpperCase()] = m.id;

  // ---- Derived typed tables for the hot loop (physics reads these, never the objects).
  const p255 = (p) => Math.round(Math.max(0, Math.min(1, p)) * 255);
  const T_ = {
    KIND: new Uint8Array(NMAT), DENSITY: new Int8Array(NMAT), SPREAD: new Uint8Array(NMAT),
    SLIP: new Uint8Array(NMAT), FLAM: new Uint8Array(NMAT), HEAT: new Uint8Array(NMAT),
    HARD: new Float32Array(NMAT), EXPL: new Uint8Array(NMAT), LIFE0: new Uint16Array(NMAT),
    BURNTIME: new Uint16Array(NMAT), BURNINTO: new Uint8Array(NMAT), BURNALT: new Uint8Array(NMAT),
    BURNALTP: new Uint8Array(NMAT), FILL: new Uint8Array(NMAT), PAINTOVER: new Uint8Array(NMAT),
  };
  for (let id = 0; id < NMAT; id++) {
    const m = MAT[id];
    T_.KIND[id] = m.kind; T_.DENSITY[id] = m.density; T_.SPREAD[id] = m.spread;
    T_.SLIP[id] = p255(m.slip); T_.FLAM[id] = p255(m.flammable); T_.HEAT[id] = m.heat;
    T_.HARD[id] = m.hardness; T_.EXPL[id] = m.explosive; T_.LIFE0[id] = m.life0;
    T_.BURNTIME[id] = m.burnTime; T_.BURNINTO[id] = m.burnsInto; T_.BURNALT[id] = m.burnsIntoAlt;
    T_.BURNALTP[id] = p255(m.burnsIntoAltP); T_.FILL[id] = p255(m.fill); T_.PAINTOVER[id] = m.paintOver ? 1 : 0;
  }

  // ---- Reactions: "cell a touching neighbour b". Stored both ways (roles swapped).
  // RA[a*64+b] = what a becomes (-1 = unchanged), RB = what b becomes, RC = chance the rule fires (0-255),
  // RAC / RBC = chance a / b actually changes given the rule fired (lets acid survive most of its bites).
  // Physics: if chance(RC[k]) { if (RB[k] >= 0 && chance(RBC[k])) set(nb, RB[k]); if (RA[k] >= 0 && chance(RAC[k])) set(i, RA[k]); }
  const RA = new Int16Array(NMAT * NMAT).fill(-1);
  const RB = new Int16Array(NMAT * NMAT).fill(-1);
  const RC = new Uint8Array(NMAT * NMAT);
  const RAC = new Uint8Array(NMAT * NMAT).fill(255);
  const RBC = new Uint8Array(NMAT * NMAT).fill(255);
  function put(a, b, aInto, bInto, c, ac, bc) {
    const k = a * NMAT + b;
    RA[k] = aInto; RB[k] = bInto; RC[k] = p255(c); RAC[k] = p255(ac); RBC[k] = p255(bc);
  }
  /** R(a, b, {aInto, bInto, chance, aChance, bChance, except, oneWay}) — b may be '*' (every valid id except
   *  those in `except`). Registered both ways unless oneWay (then only a's turn triggers it). */
  function R(a, b, o) {
    const aInto = o.aInto === undefined ? -1 : o.aInto;
    const bInto = o.bInto === undefined ? -1 : o.bInto;
    const c = o.chance === undefined ? 1 : o.chance;
    const ac = o.aChance === undefined ? 1 : o.aChance;
    const bc = o.bChance === undefined ? 1 : o.bChance;
    const bs = b === '*' ? MAT.filter((m) => m.valid && !(o.except || []).includes(m.id)).map((m) => m.id) : [b];
    for (const bb of bs) { put(a, bb, aInto, bInto, c, ac, bc); if (!o.oneWay) put(bb, a, bInto, aInto, c, bc, ac); }
  }
  const I = ids;
  // wildcards first, specifics after (specifics override)
  R(I.ACID, '*', { bInto: I.EMPTY, aInto: I.EMPTY, chance: 0.2, aChance: 0.35, oneWay: true,
    except: [I.ACID, I.GLASS, I.STEEL, I.EMPTY, I.FIRE, I.SMOKE, I.STEAM, WALL] });
  R(I.WATER, I.LAVA, { aInto: I.STEAM, bInto: I.STONE, chance: 1 });
  R(I.WATER, I.FIRE, { bInto: I.STEAM, chance: 1 });
  R(I.ACID, I.WATER, { chance: 0 });                    // acid is diluted: no reaction with water
  R(I.ACID, I.LAVA, { aInto: I.STEAM, chance: 0.5 });   // acid boils off on lava
  R(I.ICE, I.FIRE, { aInto: I.WATER, chance: 0.3 });
  R(I.ICE, I.LAVA, { aInto: I.WATER, chance: 1 });
  R(I.SNOW, I.FIRE, { aInto: I.WATER, chance: 0.5 });
  R(I.SNOW, I.LAVA, { aInto: I.WATER, chance: 1 });
  R(I.WATER, I.ICE, { aInto: I.ICE, chance: 0.003 });
  R(I.STEAM, I.ICE, { aInto: I.WATER, chance: 0.2 });
  R(I.SAND, I.LAVA, { aInto: I.GLASS, chance: 0.02 });
  R(I.SALT, I.WATER, { aInto: I.EMPTY, chance: 0.01 });
  R(I.PLANT, I.WATER, { bInto: I.PLANT, chance: 0.012 });

  // Solids that need a per-tick update: any solid that is `a` in some reaction. Physics skips other
  // non-burning solids entirely (no parity write, no reaction check) — static stone scenes are nearly free.
  const SPECIAL = new Uint8Array(NMAT);
  for (let a = 0; a < NMAT; a++) if (T_.KIND[a] === K.SOLID) {
    for (let b = 0; b < NMAT; b++) if (RC[a * NMAT + b]) { SPECIAL[a] = 1; break; }
  }
  T_.SPECIAL = SPECIAL;

  // Flag bits on world.flags
  const F = { BURNING: 1, PARITY: 2, DETONATING: 8 };

  return Object.assign(MAT, { K, F, NMAT, WALL, EMPTY: 0, FIRE: I.FIRE, list, ids, CATEGORIES, T: T_, RA, RB, RC, RAC, RBC });
})();
