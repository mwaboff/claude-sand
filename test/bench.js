#!/usr/bin/env node
// Stress bench for the simulation + renderer. Usage: node test/bench.js [--ticks N] [--scene name] [--json]
// BENCH_SRC=<dir> benchmarks another checkout's src/ with the same scenes (before/after comparisons).
// Loads src/00..40 through vm like sim.test.js. Rendering runs against a stub 2D context (the pixel loop is
// what costs; putImageData is a no-op here). Every scene is a 384x288 grid (110k cells) driven by a fixed seed,
// so numbers are reproducible run-to-run; compare before/after on the same machine only.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { PerformanceObserver } = require('perf_hooks');

// Re-exec with --expose-gc so allocation deltas are measured on a collected heap.
if (typeof global.gc !== 'function' && !process.env.BENCH_CHILD) {
  const { spawnSync } = require('child_process');
  const r = spawnSync(process.execPath, ['--expose-gc', __filename, ...process.argv.slice(2)],
    { stdio: 'inherit', env: Object.assign({}, process.env, { BENCH_CHILD: '1' }) });
  process.exit(r.status === null ? 1 : r.status);
}

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const TICKS = +opt('--ticks', 300);
const ONLY = opt('--scene', null);
const JSON_OUT = args.includes('--json');
const W = 384, H = 288;

// ---- load modules into a DOM-less context; render gets a stub canvas -------------------------------
const SRC = process.env.BENCH_SRC || path.join(__dirname, '..', 'src');
const fakeCtx = {
  createImageData(w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
  putImageData() {}, clearRect() {}, beginPath() {}, arc() {}, stroke() {}, fillRect() {}, drawImage() {},
};
const fakeEl = () => ({
  style: {}, width: 0, height: 0, clientWidth: W * 3, clientHeight: H * 3,
  getContext: () => fakeCtx, getBoundingClientRect: () => ({ left: 0, top: 0, width: W * 3, height: H * 3 }),
});
const ctx = vm.createContext({
  S: {}, console, performance,
  window: { devicePixelRatio: 1, innerWidth: W * 3, innerHeight: H * 3 },
});
for (const f of ['00_core.js', '10_materials.js', '20_world.js', '30_physics.js', '40_render.js']) {
  vm.runInContext(fs.readFileSync(path.join(SRC, f), 'utf8'), ctx, { filename: f });
}
const S = ctx.S;
const { world, physics, render, MAT, core } = S;
const I = MAT.ids;

// ---- scene helpers ---------------------------------------------------------------------------------
function fresh(seed) { world.init(W, H); physics.reset(); core.srand(seed); }
function rect(x0, y0, x1, y1, mat) {
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) world.set(world.idx(x, y), mat);
}
/** Fill a fraction of the cells in a row band with `mat` (random scatter, seeded). */
function scatter(y0, y1, frac, mats) {
  const p = Math.round(frac * 255);
  for (let y = y0; y <= y1; y++) for (let x = 0; x < W; x++) {
    if (core.chance(p)) world.set(world.idx(x, y), mats[core.rndInt(mats.length)]);
  }
}
function ignitePattern(mat) {
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = world.idx(x, y);
    if (world.type[i] === mat) world.ignite(i);
  }
}
function count(mat) {
  let n = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (world.type[world.idx(x, y)] === mat) n++;
  return n;
}
function charges(nTnt, nC4) {
  for (let k = 0; k < nTnt + nC4; k++) {
    const mat = k < nTnt ? I.TNT : I.C4;
    const cx = 4 + core.rndInt(W - 8), cy = 4 + core.rndInt(H - 8);
    rect(cx - 1, cy - 1, cx + 1, cy + 1, mat);
  }
}
function staircase() {
  const steps = 12, sw = Math.floor(W / steps), sh = Math.floor(H * 0.35 / steps);
  for (let s = 0; s < steps; s++) rect(s * sw, H - 1 - (s + 1) * sh, Math.min(W - 1, (s + 1) * sw - 1), H - 1, I.STONE);
}
function stoneWoodScene() {
  // Alternating stone / wood slabs with gaps, so blasts have something to break and fire something to eat.
  const slab = 16;
  for (let y = 8; y < H - 8; y += slab * 2) {
    for (let x = 0; x < W; x += slab * 2) rect(x, y, Math.min(W - 1, x + slab - 1), Math.min(H - 1, y + slab - 1), ((x / slab + y / slab) & 2) ? I.WOOD : I.STONE);
  }
}

const SCENES = {
  water_stairs: { desc: '60% water over a stone staircase', build() {
    fresh(101); staircase(); scatter(0, Math.round(H * 0.6) - 1, 1, [I.WATER]);
  } },
  sand_water: { desc: '40% sand sinking through 30% water', build() {
    fresh(102); scatter(0, Math.round(H * 0.4) - 1, 1, [I.SAND]); scatter(Math.round(H * 0.4), Math.round(H * 0.7) - 1, 1, [I.WATER]);
  } },
  explosions: { desc: '200 TNT + 50 C4 in stone/wood, all lit at t=0', build() {
    fresh(103); stoneWoodScene(); charges(200, 50);
    ignitePattern(I.TNT);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {   // C4 is fire-proof: prime it directly
      const i = world.idx(x, y); if (world.type[i] === I.C4) physics.queueDetonate(i, MAT.T.EXPL[I.C4]);
    }
  } },
  big_fire: { desc: '30% wood, every wood cell ignited', build() {
    fresh(104); scatter(0, H - 1, 0.3, [I.WOOD]); ignitePattern(I.WOOD);
  } },
  gas: { desc: '40% smoke/steam/methane', build() {
    fresh(105); scatter(0, H - 1, 0.4, [I.SMOKE, I.STEAM, I.METHANE]);
  } },
  everything: { desc: 'stairs + water + sand + gas + burning wood + 100 TNT/25 C4', build() {
    fresh(106); staircase();
    scatter(0, Math.round(H * 0.25) - 1, 0.8, [I.SAND, I.WATER, I.OIL]);
    scatter(Math.round(H * 0.25), Math.round(H * 0.5) - 1, 0.6, [I.SMOKE, I.STEAM, I.METHANE]);
    scatter(Math.round(H * 0.5), Math.round(H * 0.65) - 1, 0.5, [I.WOOD]);
    charges(100, 25);
    ignitePattern(I.WOOD); ignitePattern(I.TNT);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = world.idx(x, y); if (world.type[i] === I.C4) physics.queueDetonate(i, MAT.T.EXPL[I.C4]);
    }
  } },
};

// ---- measurement -----------------------------------------------------------------------------------
let gcCount = 0;
const obs = new PerformanceObserver((list) => { gcCount += list.getEntries().length; });
obs.observe({ entryTypes: ['gc'] });

const now = () => Number(process.hrtime.bigint()) / 1e6;
function timeLoop(n, fn) {
  const t = new Float64Array(n);
  for (let k = 0; k < n; k++) { const t0 = now(); fn(k); t[k] = now() - t0; }
  let min = Infinity, max = 0, sum = 0;
  for (let k = 0; k < n; k++) { const v = t[k]; sum += v; if (v < min) min = v; if (v > max) max = v; }
  const sorted = Array.from(t).sort((a, b) => a - b);
  return { min, avg: sum / n, max, p95: sorted[Math.floor(n * 0.95)] };
}
/** Time n calls of fn. If `rebuild` is given, the scene is rebuilt and n more untimed calls measure allocation
 *  (heap growth + GC count) with no timing overhead in the loop. */
function measure(fn, n, rebuild) {
  const r = timeLoop(n, fn);
  if (rebuild) rebuild();
  global.gc();
  const heap0 = process.memoryUsage().heapUsed;
  const gc0 = gcCount;
  for (let k = 0; k < n; k++) fn(k);
  r.heapKB = Math.round((process.memoryUsage().heapUsed - heap0) / 1024);
  r.gcs = gcCount - gc0;
  return r;
}

const fmt = (r) => `${r.min.toFixed(2)}/${r.avg.toFixed(2)}/${r.max.toFixed(2)} (p95 ${r.p95.toFixed(2)})`;
const results = {};

// Warm-up: one full scene through the JIT before anything is timed (both draw loops: with and without fire).
SCENES.everything.build(); for (let k = 0; k < 100; k++) physics.tick();
render.init(fakeEl(), fakeEl(), null); for (let k = 0; k < 20; k++) render.draw();
SCENES.water_stairs.build(); for (let k = 0; k < 20; k++) render.draw();

console.log(`grid ${W}x${H} = ${W * H} cells, ${TICKS} ticks per scene, node ${process.version}\n`);
console.log('scene           physics ms/tick min/avg/max          draw ms/frame min/avg/max          heap  gcs  note');
for (const name of Object.keys(SCENES)) {
  if (ONLY && name !== ONLY) continue;
  const sc = SCENES[name];
  sc.build();
  const blasts0 = physics.stats().blasts;
  const phys = measure(() => physics.tick(), TICKS, () => sc.build());
  const blasts = physics.stats().blasts - blasts0;
  // draw on the end state of the scene (fire/burning cells drive the flicker path)
  const draw = measure(() => render.draw(), 60, null);
  results[name] = { phys, draw, blasts, nonEmpty: world.countNonEmpty(), queued: physics.stats().queued };
  const note = `${results[name].nonEmpty} cells` + (blasts ? `, ${blasts} blasts` : '') + (results[name].queued ? `, ${results[name].queued} queued` : '');
  console.log(`${name.padEnd(15)} ${fmt(phys).padEnd(36)} ${fmt(draw).padEnd(36)} ${String(phys.heapKB + 'K').padStart(6)} ${String(phys.gcs).padStart(4)}  ${note}`);
}

// Brush strokes: one full-width stroke per call with the biggest brush (what a fat-finger swipe costs per event),
// and a single paint() alternating water / eraser so every call does real work.
if (!ONLY || ONLY === 'stroke') {
  const mats = [I.WATER, I.SAND, I.STONE, I.ERASER];
  const line = (k) => { const m = mats[k & 3]; world.line(10, 20 + (k % 50), W - 10, 60 + (k % 50), 40, m); };
  const paint1 = (k) => world.paint(W >> 1, H >> 1, 40, (k & 1) ? I.ERASER : I.WATER);
  fresh(107); for (let k = 0; k < 200; k++) line(k);   // JIT warm-up
  fresh(107);
  const stroke = measure(line, 200, () => fresh(107));
  results.stroke = stroke;
  console.log(`\nstroke r=40     ${fmt(stroke)} ms per full-width line (${stroke.heapKB}K heap, ${stroke.gcs} gcs)`);
  fresh(108);
  const paint = measure(paint1, 400, () => fresh(108));
  results.paint = paint;
  console.log(`paint r=40      ${fmt(paint)} ms per paint() (${paint.heapKB}K heap, ${paint.gcs} gcs)`);
}
if (JSON_OUT) console.log('\n' + JSON.stringify(results));
obs.disconnect();
