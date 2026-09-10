#!/usr/bin/env node
// Node test-suite for the DOM-free simulation modules (00..30). Usage: node test/sim.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'src');
const ctx = vm.createContext({ S: {}, console });
for (const f of ['00_core.js', '10_materials.js', '20_world.js', '30_physics.js']) {
  vm.runInContext(fs.readFileSync(path.join(SRC, f), 'utf8'), ctx, { filename: f });
}
const S = ctx.S;
const { world, physics, MAT, core } = S;
const I = MAT.ids;
const { F, WALL } = MAT;

// ---- helpers ------------------------------------------------------------------------------------
let failures = 0, passes = 0;
function test(name, fn) {
  try {
    fn();
    passes++;
    console.log(`PASS ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}\n     ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n     ') : e}`);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function eq(a, b, msg) { if (a !== b) throw new Error(`${msg || 'not equal'}: ${a} !== ${b}`); }

const SEED0 = Number(process.env.SEED || 1);
function fresh(W, H, seed = SEED0) {
  world.init(W, H);
  physics.reset();
  core.srand(seed);
}
function fill(x0, y0, x1, y1, mat, life) {
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) world.set(world.idx(x, y), mat, life);
}
function count(mat) {
  let n = 0;
  for (let y = 0; y < world.H; y++) for (let x = 0; x < world.W; x++) if (world.type[world.idx(x, y)] === mat) n++;
  return n;
}
function countBurning() {
  let n = 0;
  for (let y = 0; y < world.H; y++) for (let x = 0; x < world.W; x++) if (world.flags[world.idx(x, y)] & F.BURNING) n++;
  return n;
}
function at(x, y) { return world.type[world.idx(x, y)]; }
function run(n) { for (let k = 0; k < n; k++) physics.tick(); }
function find(mat) {
  const out = [];
  for (let y = 0; y < world.H; y++) for (let x = 0; x < world.W; x++) if (at(x, y) === mat) out.push([x, y]);
  return out;
}
function meanY(mat) { const p = find(mat); return p.reduce((s, q) => s + q[1], 0) / p.length; }
/** Every interior id is a valid, non-tool, non-wall material and the border is intact WALL. */
function assertGridSane() {
  const { W, H, SW, SH, type } = world;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const t = type[world.idx(x, y)];
    const m = MAT[t];
    assert(m && m.valid && !m.tool && t !== WALL && t !== I.ERASER && t !== I.PICKER, `invalid id ${t} at ${x},${y}`);
  }
  for (let x = 0; x < SW; x++) assert(type[x] === WALL && type[(SH - 1) * SW + x] === WALL, 'border broken (rows)');
  for (let y = 0; y < SH; y++) assert(type[y * SW] === WALL && type[y * SW + SW - 1] === WALL, 'border broken (cols)');
}
const ALL_MATS = MAT.list.filter((m) => !m.tool).map((m) => m.id);
function randomScene(W, H, blobs) {
  for (let b = 0; b < blobs; b++) {
    const m = ALL_MATS[core.rndInt(ALL_MATS.length)];
    world.paint(core.rndInt(W), core.rndInt(H), 2 + core.rndInt(6), m);
  }
}

// ---- tests --------------------------------------------------------------------------------------
test('sand column: conservation and stays in grid', () => {
  fresh(32, 32);
  fill(10, 0, 12, 20, I.SAND);
  const n0 = count(I.SAND);
  assert(n0 === 63, 'setup');
  for (let k = 0; k < 600; k++) {
    physics.tick();
    eq(count(I.SAND), n0, `sand count changed at tick ${k}`);
  }
  assertGridSane();
  // settled: nothing floating (every sand cell has sand or wall below)
  for (const [x, y] of find(I.SAND)) assert(y === world.H - 1 || at(x, y + 1) === I.SAND, `floating sand at ${x},${y}`);
});

test('painted sand falls on the very next tick (parity, R3)', () => {
  fresh(16, 16);
  while (at(8, 4) !== I.SAND) world.paint(8, 4, 0, I.SAND);   // brush fill chance is 50%
  eq(at(8, 4), I.SAND, 'painted');
  physics.tick();
  eq(at(8, 5), I.SAND, 'fell 1 row on first tick');
  eq(at(8, 4), 0, 'origin empty');
  run(3);
  // paint again mid-run (world.par is now the last tick's parity) and check the same
  while (at(2, 2) !== I.SAND) world.paint(2, 2, 0, I.SAND);
  physics.tick();
  eq(at(2, 3), I.SAND, 'fell 1 row on the tick right after painting');
  physics.tick();
  eq(at(2, 4), I.SAND, 'exactly one row per tick');
});

test('single smoke cell rises at most 1 row per tick', () => {
  fresh(16, 40);
  world.set(world.idx(8, 39), I.SMOKE, 1000);
  let prevY = 39;
  for (let k = 0; k < 60; k++) {
    physics.tick();
    const p = find(I.SMOKE);
    if (p.length === 0) break;   // reached the top and expired
    assert(p.length === 1, 'smoke duplicated');
    const y = p[0][1];
    assert(prevY - y <= 1 && prevY - y >= 0, `smoke moved ${prevY - y} rows in one tick`);
    prevY = y;
  }
  assert(prevY < 30, 'smoke did not rise');
});

test('water above oil ends with oil on top (density)', () => {
  fresh(30, 30);
  fill(5, 20, 24, 24, I.OIL);
  fill(5, 14, 24, 19, I.WATER);
  run(600);
  assert(meanY(I.OIL) < meanY(I.WATER), `oil meanY ${meanY(I.OIL)} should be above water ${meanY(I.WATER)}`);
  const top = find(I.OIL).reduce((m, p) => Math.min(m, p[1]), 99);
  const waterTop = find(I.WATER).reduce((m, p) => Math.min(m, p[1]), 99);
  assert(top < waterTop, 'top-most oil should be above top-most water');
});

test('napalm floats on water', () => {
  fresh(30, 30);
  fill(5, 20, 24, 24, I.NAPALM);
  fill(5, 14, 24, 19, I.WATER);
  run(600);
  assert(meanY(I.NAPALM) < meanY(I.WATER), 'napalm should end above water');
  eq(count(I.NAPALM), 100, 'napalm conserved');
});

test('water in a stone basin levels within ±1 row', () => {
  fresh(40, 30);
  fill(0, 0, 9, 29, I.WATER);   // 300 cells -> 7.5 rows across 40 columns
  run(600);
  const heights = [];
  for (let x = 0; x < 40; x++) { let h = 0; for (let y = 0; y < 30; y++) if (at(x, y) === I.WATER) h++; heights.push(h); }
  const min = Math.min(...heights), max = Math.max(...heights);
  eq(count(I.WATER), 300, 'water conserved');
  assert(max - min <= 2, `not level: heights ${min}..${max}`);
  assert(min >= 6 && max <= 9, `unexpected heights ${min}..${max}`);
});

test('TNT ignited by fire destroys stone within 4 cells but not steel within 2 (and steel shields)', () => {
  fresh(50, 50);
  const cx = 25, cy = 25;
  world.set(world.idx(cx, cy), I.TNT);
  world.set(world.idx(cx, cy + 1), I.FIRE);
  world.set(world.idx(cx - 4, cy), I.STONE);        // left, distance 4, exposed
  world.set(world.idx(cx, cy - 4), I.STONE);        // up, distance 4, exposed
  fill(cx + 2, cy - 8, cx + 2, cy + 8, I.STEEL);    // steel wall at distance 2 on the right
  world.set(world.idx(cx + 5, cy), I.STONE);        // shielded stone behind the wall
  fill(cx + 4, cy - 1, cx + 4, cy + 1, I.WOOD);     // shielded wood behind the wall
  let exploded = false;
  for (let k = 0; k < 60 && !exploded; k++) { physics.tick(); if (count(I.TNT) === 0) exploded = true; }
  assert(exploded, 'TNT never detonated');
  run(5);
  assert(at(cx - 4, cy) !== I.STONE, 'exposed stone (left, d=4) should be destroyed');
  assert(at(cx, cy - 4) !== I.STONE, 'exposed stone (up, d=4) should be destroyed');
  eq(count(I.STEEL), 17, 'steel intact');
  eq(at(cx + 5, cy), I.STONE, 'stone behind steel survives');
  eq(count(I.WOOD), 3, 'wood behind steel survives');
  assert(physics.stats().blasts >= 1, 'blast counted');
});

test('three separated TNT cells (gap 3) all detonate within 10 ticks of the first', () => {
  fresh(60, 20);
  world.set(world.idx(20, 10), I.TNT);
  world.set(world.idx(24, 10), I.TNT);
  world.set(world.idx(28, 10), I.TNT);
  world.set(world.idx(20, 11), I.FIRE);
  let first = -1;
  for (let k = 1; k <= 80; k++) {
    physics.tick();
    const n = count(I.TNT);
    if (first < 0 && n < 3) first = k;
    if (n === 0) {
      assert(k - first <= 10, `chain took ${k - first} ticks`);
      return;
    }
  }
  throw new Error(`TNT remaining: ${count(I.TNT)} (first went at ${first})`);
});

test('20x20 TNT block ignited at a corner fully detonates within 60 ticks', () => {
  fresh(60, 60);
  fill(20, 20, 39, 39, I.TNT);
  assert(world.ignite(world.idx(20, 20)), 'ignite');
  let ticks = 0;
  for (; ticks < 60; ticks++) { physics.tick(); if (count(I.TNT) === 0) break; }
  eq(count(I.TNT), 0, 'TNT left');
  run(10);
  eq(physics.stats().queued, 0, 'queue drained');
  eq(physics.stats().blasts, 400, 'every cell detonated exactly once');
  assertGridSane();
});

test('painting FIRE onto wood sets BURNING; fire consumes a wood block (< 2500 ticks)', () => {
  fresh(60, 40);
  fill(20, 28, 31, 39, I.WOOD);   // 12x12 block on the floor
  const n0 = count(I.WOOD);
  eq(n0, 144, 'setup');
  for (let k = 0; k < 10 && countBurning() === 0; k++) world.paint(20, 28, 2, I.FIRE);
  assert(countBurning() > 0, 'painting fire on wood should ignite it');
  eq(count(I.WOOD), n0, 'painting fire must not replace wood');
  let ticks = 0;
  for (; ticks < 2500; ticks++) {
    physics.tick();
    if (count(I.WOOD) === 0 && countBurning() === 0) break;
  }
  eq(count(I.WOOD), 0, `wood remaining after ${ticks} ticks`);
  const allowed = new Set([0, I.ASH, I.SMOKE, I.FIRE]);
  for (let y = 0; y < world.H; y++) for (let x = 0; x < world.W; x++) assert(allowed.has(at(x, y)), `unexpected ${MAT[at(x, y)].name} at ${x},${y}`);
  console.log(`     (wood block burnt out in ${ticks} ticks, ${count(I.ASH)} ash)`);
});

test('acid dissolves stone but not glass/steel', () => {
  fresh(40, 30);
  fill(5, 20, 14, 29, I.STONE);
  fill(20, 20, 24, 29, I.GLASS);
  fill(30, 20, 34, 29, I.STEEL);
  fill(5, 10, 14, 15, I.ACID);
  fill(20, 10, 24, 15, I.ACID);
  fill(30, 10, 34, 15, I.ACID);
  const stone0 = count(I.STONE), glass0 = count(I.GLASS), steel0 = count(I.STEEL);
  run(600);
  assert(count(I.STONE) < stone0 - 10, `stone barely dissolved: ${stone0} -> ${count(I.STONE)}`);
  eq(count(I.GLASS), glass0, 'glass intact');
  eq(count(I.STEEL), steel0, 'steel intact');
});

test('lava + water -> stone / steam', () => {
  fresh(30, 30);
  fill(5, 24, 24, 29, I.LAVA);
  fill(5, 16, 24, 21, I.WATER);
  let sawSteam = false;
  for (let k = 0; k < 120; k++) { physics.tick(); if (count(I.STEAM) > 0) sawSteam = true; }
  assert(count(I.STONE) > 0, 'no stone formed');
  assert(sawSteam, 'no steam formed');
  assert(count(I.WATER) < 120, 'water not consumed');
});

test('RLE round-trip is identity', () => {
  fresh(64, 48, 7);
  randomScene(64, 48, 60);
  run(50);
  const before = Uint8Array.from(world.type);
  const bytes = world.encode();
  assert(world.decode(bytes, 64, 48), 'decode ok');
  for (let y = 0; y < 48; y++) for (let x = 0; x < 64; x++) {
    const i = world.idx(x, y);
    eq(world.type[i], before[i], `cell ${x},${y}`);
  }
  console.log(`     (${64 * 48} cells -> ${bytes.length} bytes)`);
});

test('no invalid type ids after 1000 random ticks', () => {
  fresh(64, 64, 3);
  for (let k = 0; k < 1000; k++) {
    if (k % 10 === 0) randomScene(64, 64, 2);
    physics.tick();
    if (k % 100 === 0) assertGridSane();
  }
  assertGridSane();
});

test('determinism: seeded runs are byte-equal after 500 ticks', () => {
  const build = () => { fresh(64, 64, 1); randomScene(64, 64, 40); run(500); return Uint8Array.from(world.type); };
  const a = build(), b = build();
  assert(a.length === b.length, 'length');
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) throw new Error(`differs at ${i}`);
  assert(count(0) < 64 * 64, 'scene is not empty');
});

test('primed explosives that move (gunpowder, methane) still detonate; no DETONATING bits linger', () => {
  fresh(40, 40);
  fill(15, 0, 24, 3, I.GUNPOWDER);                 // falls 25 rows onto a pinned flame
  fill(0, 30, 39, 30, I.STONE);                    // shelf
  world.set(world.idx(20, 30), I.FIRE, 5000);      // flame pinned in a stone pocket (can't rise)
  fill(10, 36, 29, 39, I.METHANE);
  world.set(world.idx(20, 38), I.FIRE, 5000);      // flame inside the methane pool
  run(400);
  eq(count(I.GUNPOWDER), 0, 'gunpowder left');
  eq(count(I.METHANE), 0, 'methane left');
  eq(physics.stats().queued, 0, 'ring drained');
  for (let i = 0; i < world.N; i++) assert((world.flags[i] & F.DETONATING) === 0, `stale DETONATING bit at ${i}`);
  assert(physics.stats().blasts > 20, 'blasts');
});

test('timing: 200x150 random scene, 1000 ticks (informational, target <= 3 ms/100k cells)', () => {
  const W = 200, H = 150;
  fresh(W, H, 11);
  randomScene(W, H, 250);
  run(20);   // warm-up / JIT
  const t0 = process.hrtime.bigint();
  for (let k = 0; k < 1000; k++) { if (k % 25 === 0) randomScene(W, H, 3); physics.tick(); }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const perTick = ms / 1000, per100k = perTick / (W * H) * 1e5;
  console.log(`     ${perTick.toFixed(3)} ms/tick, ${per100k.toFixed(3)} ms per 100k cells (${count(0)} empty of ${W * H})`);
  assertGridSane();
});

console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
