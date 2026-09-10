# Falling Sand Game — Implementation Plan

Deliverable: a single `index.html` (inline CSS + JS, no dependencies, no build at runtime) served by GitHub Pages.
Target size: < 70 KB uncompressed. Target perf: 60 ticks/s on a ~100k-cell grid on a mid-range phone.

Development happens in split source files under the scratchpad (`src/`) so several agents can work in
parallel without editing the same file; a tiny `build.js` concatenates them into `index.html`.
Only `index.html` is committed.

---

## 1. Architecture overview

```
index.html
├── <style>            src/style.css
├── <body> markup      src/markup.html
└── <script>           (concatenated, in this order, one IIFE around everything)
    ├── src/00_core.js       constants, PRNG, helpers, event bus (DOM-free)
    ├── src/10_materials.js  material table + derived lookup tables (DOM-free)
    ├── src/20_world.js      grid storage, get/set/swap, brush painting, RLE (DOM-free)
    ├── src/30_physics.js    per-kind behaviours, reactions, fire, explosions, tick() (DOM-free)
    ├── src/40_render.js     ImageData renderer, palettes, brush cursor overlay
    ├── src/50_input.js      pointer events -> brush strokes, keyboard shortcuts
    ├── src/60_ui.js         toolbar/palette DOM generated from material table, settings, toasts
    ├── src/70_storage.js    localStorage save/load of world + settings, PNG export
    └── src/90_main.js       boot: size grid, wire modules, rAF loop with fixed timestep
```

Every module attaches exactly one namespace object to a shared `S` (the "sandbox") object:
`S.core, S.MAT, S.world, S.physics, S.render, S.input, S.ui, S.storage`. Modules only talk to each other
through these namespaces and through `S.core.bus` (a 15-line pub/sub). Files 00–30 must never touch
`document`/`window` so they can be loaded and tested in Node (`test/sim.test.js`).

**Why one file but split source:** parallel agents cannot safely edit one 2,000-line file simultaneously.
`build.js` is ~30 lines: read files in order, wrap JS in `(()=>{'use strict'; const S={}; ... })();`, inline into
the template, write `index.html`. The build also checks that no file 00–30 contains `document`/`window`.

---

## 2. Data model

### 2.1 Grid (`S.world`)

Fixed-size grid chosen once at boot from the viewport (see §7). Storage is a Structure-of-Arrays of typed arrays,
indexed by `i = y * W + x`:

| array    | type          | meaning                                                                 |
|----------|---------------|-------------------------------------------------------------------------|
| `type`   | `Uint8Array`  | material id (0 = EMPTY)                                                 |
| `shade`  | `Uint8Array`  | 0–255 random chosen at placement; picks a palette variant, never changes |
| `life`   | `Uint16Array` | generic per-cell counter: fire lifetime, burn remaining, fuse, gas TTL   |
| `flags`  | `Uint8Array`  | bit0 BURNING, bit1 UPDATED-this-tick parity, bit2 WET (salt/dirt), bit3 reserved |

No per-cell velocity; motion is 1 cell/tick with probabilistic "slip" so it stays cheap and deterministic
enough. Explosions use an "instant" model (§4.6), not particles.

Helper API (all hot-path functions are plain functions closing over the arrays, not methods, so V8 inlines them):

```js
S.world = {
  W, H, N,                 // dimensions
  type, shade, life, flags,
  idx(x, y),               // y*W+x  (no bounds check; callers use inBounds)
  inBounds(x, y),
  set(i, mat, lifeOverride?),   // sets type, random shade, life=MAT[mat].life0, flags=0
  clear(i),                // set(i, EMPTY)
  swap(i, j),              // swaps all four arrays
  reset(),                 // fill EMPTY
  paint(cx, cy, r, mat, mode),  // circle brush, see §6
  line(x0, y0, x1, y1, r, mat, mode),   // Bresenham of paint()
  encode(), decode(str)    // RLE, see §8
};
```

### 2.2 Material table (`S.MAT`)

One declarative array. Everything material-specific is data here; behaviour code switches on `kind` and reads
numbers from the table. **Adding a material = adding one object** (plus optionally one reaction entry).

```js
const K = { EMPTY:0, POWDER:1, LIQUID:2, GAS:3, SOLID:4, FIRE:5 };   // behaviour kinds

// Every field has a default (applied by normalize()), so entries only list what differs.
const DEFAULTS = {
  kind: K.SOLID,
  colors: ['#f0f'],  // 1..n hex colours; shade picks one. More colours = grainier look.
  density: 10,       // powders/liquids: heavier sinks through lighter. gas: negative-ish rises. 0 = empty.
  spread: 0,         // liquids: max horizontal cells tried per tick (viscosity). 1 = lava, 5 = water.
  slip: 0.6,         // powders: chance to slide diagonally when blocked (0 = piles vertically, 1 = flows)
  flammable: 0,      // chance/tick to ignite when touching FIRE or a BURNING cell (0 = never)
  burnTime: 0,       // ticks a burning cell lasts before turning into burnsInto
  burnsInto: 0,      // material id after burning (EMPTY, ASH, SMOKE...)
  heat: 0,           // 0/1: this material ignites neighbours like fire (FIRE, LAVA)
  hardness: 0.5,     // 0..1 blast resistance: cell destroyed if blast energy at cell > hardness
  explosive: 0,      // >0: blast radius when triggered (by fire or a blast). TNT 18, gunpowder 4
  life0: 0,          // initial life counter (fire lifetime, gas TTL)
  fill: 1,           // brush fill probability (0.35 for liquids/powders/gas so pouring looks natural)
  paintOver: false,  // brush may replace non-empty cells (eraser, solids)
  category: 'Solid', // toolbar grouping
  hidden: false,     // true for by-products the user can't select (ASH? we let them select ASH; hidden = STEAM? no; hidden reserved)
};
```

#### Material roster (26 selectable + 2 tools)

| id | name      | kind   | key numbers                                                     | special behaviour (§4.5)                              |
|----|-----------|--------|-----------------------------------------------------------------|-------------------------------------------------------|
| 0  | Empty     | EMPTY  |                                                                 |                                                       |
| 1  | Sand      | POWDER | density 20, slip .7, hardness .3                                | +Lava/Fire-heat → Glass (low chance)                   |
| 2  | Salt      | POWDER | density 18, slip .6, hardness .2                                | dissolves in Water (→ SaltWater? no: → Empty, water shade whitens? keep simple: Salt + Water → Water, chance .02) |
| 3  | Dirt      | POWDER | density 22, slip .3, hardness .3                                | Plant grows into wet dirt                              |
| 4  | Gunpowder | POWDER | density 16, slip .6, flammable .6, explosive 4, hardness .1     | tiny blast when ignited; chain-reacts                  |
| 5  | Ash       | POWDER | density 6, slip .9, hardness .05                                | by-product of burnt wood/plant; also selectable        |
| 6  | Snow      | POWDER | density 8, slip .2, hardness .1                                 | melts to Water near heat; freezes water it touches? no |
| 10 | Water     | LIQUID | density 10, spread 5, hardness .0                               | extinguishes fire; +Lava → Stone+Steam; +Fire→Steam    |
| 11 | Oil       | LIQUID | density 8, spread 3, flammable .4, burnTime 120, burnsInto SMOKE| floats on water                                        |
| 12 | Lava      | LIQUID | density 30, spread 1, heat 1, hardness .9                       | ignites; +Water → Stone; +Sand → Glass; +Ice→Water; cools to Stone very slowly when no lava neighbours? (skip) |
| 13 | Acid      | LIQUID | density 12, spread 4, hardness .1                               | dissolves any non-Glass/Steel/Acid/Empty neighbour (chance .08), consumed with chance .3 |
| 14 | Napalm    | LIQUID | density 11, spread 1, flammable .9, burnTime 600, burnsInto SMOKE| sticky burning liquid (fire spawns upward while burning) |
| 20 | Stone     | SOLID  | hardness .7                                                     | melts to Lava if lava-neighbour chance .002? no — keep stone stable |
| 21 | Steel     | SOLID  | hardness 1.0                                                    | immune to blast and acid                               |
| 22 | Wood      | SOLID  | flammable .08, burnTime 400, burnsInto ASH? (Wood → EMPTY w/ 30% ASH) hardness .4 | |
| 23 | TNT       | SOLID  | flammable 1, explosive 18, hardness .2                          | detonates on ignition (life fuse 4 ticks) or when blasted |
| 24 | C4        | SOLID  | flammable 0, explosive 26, hardness .95                         | only detonates when hit by a blast (stable to fire)    |
| 25 | Fuse      | SOLID  | flammable 1, burnTime 6, burnsInto EMPTY, hardness .2           | fast-burning line for triggering TNT                   |
| 26 | Glass     | SOLID  | hardness .35                                                    | acid-immune, transparent-ish colour                    |
| 27 | Ice       | SOLID  | hardness .3                                                     | melts to Water near heat/lava/fire; Water touching ice freezes (chance .01) |
| 28 | Plant     | SOLID  | flammable .15, burnTime 90, burnsInto ASH, hardness .1          | grows into adjacent Water (consumes it, chance .02) and wet dirt |
| 29 | Wax       | SOLID  | flammable .02, burnTime 900, burnsInto EMPTY, hardness .3       | melts into Oil-like "molten wax"? Too much — Wax burns very slowly as a candle. (optional; cut if time) |
| 40 | Smoke     | GAS    | density -1, life0 180 (dissipates, random), hardness 0          | rises, drifts, expires                                 |
| 41 | Steam     | GAS    | density -2, life0 300                                           | rises; condenses to Water at top or when life expires (30%) |
| 42 | Methane   | GAS    | density -1, flammable .9, burnTime 2, burnsInto EMPTY, explosive 3, life0 0 (never expires) | flash-burns / small blast |
| 50 | Fire      | FIRE   | life0 26, heat 1, hardness 0, fill .6                           | rises/flickers, ignites, dies to Smoke (20%) or Empty  |
| 60 | Eraser    | tool   | paintOver true, kind EMPTY, fill 1                              | paints EMPTY                                           |
| 61 | Spark     | tool   | = Fire but fill .15                                             | (optional; cut) |

Categories for the palette: **Powders** (Sand, Salt, Dirt, Gunpowder, Ash, Snow), **Liquids** (Water, Oil, Lava,
Acid, Napalm), **Solids** (Stone, Steel, Wood, Glass, Ice, Plant), **Explosives** (TNT, C4, Fuse, Gunpowder-dup? no),
**Gases & Energy** (Smoke, Steam, Methane, Fire), **Tools** (Eraser).
Ids are sparse on purpose (room per category); table is stored as an array of 64 with holes filled by
`normalize()` so `MAT[id]` is O(1). Derived typed arrays for the hot loop (built once):
`KIND = Uint8Array(64)`, `DENSITY = Int8Array`, `SPREAD`, `SLIP` (0-255 scaled), `FLAM` (0-255), `HEAT`, `HARD`,
`EXPL`, `LIFE0`, `BURNT`, `BURNINTO`. Physics reads these, not the object table.

### 2.3 Reactions

Pairwise, order-independent table keyed `a*64+b`:

```js
// R(a, b, {aInto, bInto, chance})  — when cell of type a touches cell of type b
R(WATER, LAVA,  { aInto: STEAM, bInto: STONE, chance: 1 });
R(WATER, FIRE,  { aInto: WATER, bInto: STEAM, chance: 1 }); // fire dies, water partly boils (bInto steam replaces fire)
R(ICE,   FIRE,  { aInto: WATER, chance: .3 });
R(ICE,   LAVA,  { aInto: WATER, chance: 1 });
R(SNOW,  FIRE,  { aInto: WATER, chance: .5 });
R(SNOW,  LAVA,  { aInto: WATER, chance: 1 });
R(WATER, ICE,   { aInto: ICE, chance: .003 });
R(SAND,  LAVA,  { aInto: GLASS, chance: .02 });
R(SALT,  WATER, { aInto: EMPTY, chance: .01 });
R(PLANT, WATER, { bInto: PLANT, chance: .03 });
R(ACID,  '*',   { bInto: EMPTY, aInto: EMPTY (chance .35 else stays), chance: .1, except: [ACID, GLASS, STEEL, EMPTY, FIRE, SMOKE, STEAM] });
R(SMOKE|STEAM, top-row => EMPTY / WATER)  — handled in gas behaviour, not the table.
R(STEAM, '*solid/cold', { aInto: WATER, chance: .002 })  — condensation on contact with Ice/Stone/Steel: implement as: STEAM touching ICE → WATER chance .2.
```

Reactions are stored as `REACT[a*64+b] = {aInto, bInto, chance255}`; `'*'` expands to every id except `except`.
`checkReactions(i, a)` is called once per active cell per tick with one random neighbour (not all four) — cheap,
and probabilities are tuned for that.

---

## 3. Simulation loop (`S.physics.tick()`)

```js
function tick() {
  frame++;
  const par = frame & 1;                 // parity bit for "already updated this tick"
  for (let y = H - 1; y >= 0; y--) {     // bottom-up so falling cells don't get updated twice
    const ltr = (frame + y) & 1;         // alternate scan direction per row and per frame → no left/right bias
    for (let k = 0; k < W; k++) {
      const x = ltr ? k : W - 1 - k;
      const i = y * W + x;
      const t = type[i];
      if (t === 0) continue;
      if (((flags[i] >> 1) & 1) === par) continue;   // moved into this cell already this tick
      flags[i] = (flags[i] & ~2) | (par << 1);
      if (flags[i] & BURNING) burn(i, t);            // may change type; re-read t
      switch (KIND[type[i]]) {
        case K.POWDER: updatePowder(i, x, y); break;
        case K.LIQUID: updateLiquid(i, x, y); break;
        case K.GAS:    updateGas(i, x, y);    break;
        case K.FIRE:   updateFire(i, x, y);   break;
        case K.SOLID:  updateSolid(i, x, y);  break;   // only for specials: plant, ice, tnt fuse
      }
    }
  }
  flushExplosions();     // blasts queued during the pass execute here (deterministic + no mid-scan mutation chaos)
}
```

Parity trick: a cell that swaps downward lands in a row that was already scanned (fine), a cell that moves up (gas/fire)
lands in a row about to be scanned — the parity flag prevents it from being updated twice in one tick.

Timestep: `S.main` uses rAF with an accumulator at 60 ticks/s; at most 2 ticks per frame (never spiral); a "speed" setting
(0.5×/1×/2×) multiplies ticks per frame. Paused = 0 ticks but rendering & painting continue.

### 3.1 Random numbers

xorshift32 in `S.core`: `rnd()` → uint32, `rndF()` → [0,1), `chance(p255)` → `(rnd() & 255) < p255`. All material probabilities
are pre-scaled to 0–255 ints so the hot loop never does float compares.

---

## 4. Behaviours

All use `tryMove(i, j)` = swap if `type[j] === EMPTY`; and `trySink(i, j)` = swap if target is a non-solid,
non-empty kind with lower density (`DENSITY[type[j]] < DENSITY[t]`) — this is how sand sinks through water and
oil floats on water. Boundary: cells never move off-grid; bottom row is solid floor; gases at the top row expire.

### 4.1 Powder
```
below empty → fall (if slip chance fails and below is empty still fall: gravity always wins)
below liquid/gas of lower density → sink (swap)     (probability 1 for liquids density diff, gas always)
else pick random diagonal (dl/dr) if chance(SLIP): move if empty or lower-density liquid
Wet powders (flag WET, e.g. dirt/sand in water) get slip*0.5 (optional polish)
```

### 4.2 Liquid
```
below empty or lower-density liquid/gas → fall/sink
else diag (random side) empty → move
else horizontal: pick random dir; walk up to SPREAD cells while empty; move to farthest empty (this is what makes water level out quickly and lava creep)
Liquid of higher density above lower density swaps down (oil floats). Equal densities don't swap.
```

### 4.3 Gas
```
if LIFE0>0: life--; at 0 → expire (Smoke→EMPTY, Steam→WATER 30% else EMPTY)
with chance 0.6: up if empty; else random diagonal-up; else random horizontal
gas with negative density swaps with liquids above it (bubbles rise through water)
at top row: Smoke expires, Steam → WATER (10%) else expires
```

### 4.4 Fire
```
life--; 0 → SMOKE (20%) or EMPTY
neighbours (all 4 + 2 random diagonals): if FLAM[t] and chance(FLAM) → ignite(j)
   ignite(j): if EXPL[t] → detonate(j) (queue) ; else flags |= BURNING, life = BURNTIME[t]
move: chance .7 up if empty; else random up-diagonal; else stay. Fire in water: reaction table kills it.
render: colour picked from fire palette by (life, rnd) → yellow core → orange → dark red as life runs out
```

### 4.5 Burning cells (any kind with BURNING flag)
```
life--; if 0 → type = BURNINTO[t] (wood: 70% EMPTY 30% ASH via special-case), flags = 0
spawn: chance .25 → above cell if empty → FIRE (with life0*0.6); chance .04 → SMOKE
spread: like fire, ignite flammable neighbours (chance FLAM/2)
water/acid neighbour extinguishes (clears BURNING) — handled in reaction check (WATER, burning) → clear flag, spawn STEAM
burning liquids (oil/napalm) still flow (behaviour runs after burn()).
```

### 4.6 Explosions
Queued during tick as `{i, power}` (a small `Int32Array` ring; at most 256 per tick, remaining ones detonate next tick—natural chain-reaction stagger).

```
detonate(i, r):
  for a in 0..RAYS (RAYS = clamp(r*6, 32, 180)):  // raycast so steel shields work
     energy = 1.0; dx=cos, dy=sin
     for d in 1..r:
        x,y = round(cx+dx*d, cy+dy*d); if out of bounds break
        j = idx; t = type[j]
        energy -= 0.02 + (1/r)                     // distance falloff
        if t !== EMPTY: energy -= HARD[t]*0.5      // material absorbs
        if energy <= 0: break
        if HARD[t] < energy (or EMPTY):
            if EXPL[t] and t not already queued: queue(j, EXPL[t]) (chain)
            else: type[j] = d < r*0.45 ? FIRE : (chance .35 ? SMOKE : EMPTY); life random
        else: break   // hard wall stops this ray (energy already reduced)
  centre cell → FIRE.
```
Also: powders/liquids within r*1.3 not destroyed get "tossed": with chance .3 swap upward-outward one cell (cheap debris look). Optional; implement only if under budget.

Property semantics: `hardness` 1.0 = never destroyed (Steel). Glass .35 shatters near TNT, survives gunpowder. Stone .7 survives everything except being within ~40% of a TNT/C4 radius.

### 4.7 Solid specials (`updateSolid`)
Only invoked for ids in a `SPECIAL` bitset: PLANT (grow), ICE (freeze neighbours via reaction; nothing else), TNT/C4 fused (life>0: countdown then detonate). Everything else `return` immediately — cost is one array lookup.

---

## 5. Rendering (`S.render`)

- `<canvas id="c" width=W height=H>` CSS-scaled with `image-rendering: pixelated`, `object-fit: contain`, centred, letterboxed on a dark background.
- One `ImageData` + `Uint32Array` view (`pix`). Per frame: for each `i`: `pix[i] = PAL[type[i]][shade[i] & 7]`; if `flags & BURNING` blend to an orange-red from the fire palette every frame (flicker); FIRE uses `FIREPAL[min(7, life>>2)][rnd&3]`. Then `putImageData`. Full redraw of ≤ 120k pixels is ~1 ms.
- `PAL[id]` = 8 `Uint32` (ABGR order for little-endian — computed at boot from the hex colours plus ±6% brightness jitter so even one-colour materials look grainy). Endianness check at boot (write 0x01020304 into a test buffer).
- Brush cursor: separate absolutely-positioned overlay `<canvas>` sized to the CSS box (DPR-aware) drawing a circle outline at pointer position with radius `r * scale`. Hidden when no pointer or on touch after release. Overlay clears only the previous circle's rect.
- Optional glow: none (cost/complexity). Background colour #0b0d12.

---

## 6. Input (`S.input`)

- `pointerdown/move/up/cancel` on the overlay canvas, `touch-action: none`, `setPointerCapture`.
- Map client coords → grid: `gx = floor((clientX - rect.left) / rect.width * W)`; the canvas box is the letterboxed rect (compute from `object-fit: contain` manually: store `scale, offX, offY` on resize).
- Multi-pointer: `Map<pointerId, {x,y}>`; each pointer draws its own line from its previous point (two thumbs can pour at once).
- While a pointer is held and not moving, `world.paint` is re-applied every tick for non-solid materials (continuous pouring); for solids/eraser only on movement (avoids re-randomising shades).
- Paint modes: `fill` = chance per cell (from MAT.fill); `paintOver` false ⇒ only into EMPTY (except: FIRE may also be painted onto flammable cells to ignite them, eraser replaces anything).
- Right mouse button = eraser temporarily; middle drag no-op. Shift+click = straight line from last click (desktop nicety).
- Keyboard: `[`/`]` brush size, `Space` pause, `C` clear (with confirm), `H` hide UI, `1–9` quick-select first nine materials, `Esc` close palette.
- Wheel over canvas = brush size.

Brush: radius 1–40 (slider, exponential feel: slider 0–100 → r = round(1 + (v/100)^2 * 39)). Default 4.

---

## 7. UI / layout (`S.ui` + `style.css` + `markup.html`)

Design language: dark "lab" theme, monospace-ish UI font (system-ui fallback), material chips are rounded squares with
a colour swatch drawn from the material's palette (linear-gradient of its colours) and the name below. Selected chip
has a 2px accent ring. All tap targets ≥ 44×44 CSS px. Safe-area insets respected (`env(safe-area-inset-*)`).

```
┌──────────────────────────────────────────────────────┐
│ [≡] [■ Sand ▾]  brush ○ ─────●──── 6   [⏸] [🗑] [⋯]   │  <- top bar (auto-hides with UI toggle)
│                                                      │
│                    canvas (full viewport)            │
│                                                      │
│ ┌──────────────────────────────────────────────────┐ │
│ │ Powders  Liquids  Solids  Explosives  Gas  Tools │ │  <- palette drawer (bottom sheet), category tabs
│ │ [▩Sand][▩Salt][▩Dirt][▩Gunp][▩Ash][▩Snow]         │ │     chips wrap; scrolls if needed
│ └──────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────┘
```

- **Top bar**: hamburger/UI-hide toggle, current material chip (tap toggles palette drawer), brush size slider + numeric readout (+/- buttons on narrow screens), pause/play, clear, overflow menu (⋯) with: Save, Load, Speed (½/1/2), Export PNG, Reset grid size, About/help (shortcut list).
- **Palette drawer**: bottom sheet. Desktop (≥ 900px): permanently open as a bottom strip, categories as tabs on the left. Mobile: collapsed shows just the current category row as a horizontally scrollable strip (one row of chips, 56px tall), tapping the handle expands to all categories. Choosing a chip on mobile keeps the drawer as-is (user often switches rapidly). Swipe down on the sheet header collapses it.
- **Hide UI** (`H` or the ≡ button): everything hides except a single 44px translucent ≡ button top-left; canvas is fully unobstructed. State persisted.
- **Toasts**: small bottom-centre message for "Saved", "Loaded", "Cleared" (auto-dismiss 1.5 s).
- **Confirm** for Clear only when grid has > 500 non-empty cells (avoid nagging); confirm uses a tiny inline dialog, not `window.confirm` (blocked/ugly on some mobile).
- **FPS/cells readout** in the overflow menu (debug, off by default).
- Palette DOM is generated from `S.MAT` grouped by `category` — no hand-written per-material HTML.
- CSS: custom properties for colours/spacing; `prefers-reduced-motion` respected for drawer animation; no external fonts.
- All UI event handlers are delegated (one listener on the palette container reading `data-id`).

User journey:
1. Load → grid sized to viewport, empty; if a saved world exists in localStorage a toast offers "Restore last session?" (auto-dismisses in 6 s; tapping restores). Settings (material, brush, UI hidden, drawer state, speed) restore silently.
2. Pick material (default Sand), drag on canvas. Pinch-zoom is disabled on the canvas (`touch-action:none`) but not on the drawer.
3. Pause to draw structures precisely, resume.
4. Save (explicit) → RLE world → localStorage (`sand.world.v1`), plus `sand.settings.v1`. Autosave of settings on every change; world autosave every 30 s only if "Autosave" is on in the menu (default on) — so refreshing doesn't lose work.
5. Export PNG → canvas `toBlob` → download via `<a download>` (works on desktop, shares on mobile via `navigator.share` when `files` supported; otherwise opens the image in a new tab).
6. Resize/rotate → grid stays same size, canvas re-letterboxes. "Reset grid size" in menu re-derives dimensions (with confirm since it clears).

---

## 8. Persistence (`S.storage`)

- World: `encode()` → RLE over `type` as pairs `(id, runLength)` written into a `Uint8Array` (run length as varint), then base64. `life`/`flags` are not saved except BURNING flag ⇒ save burning cells as FIRE? Simplest: burning cells save as their type (they stop burning on load — acceptable). Fire saves as fire (life0 reset). Typical scene (100k cells) encodes to a few KB. Header: `v1:W:H:` then base64.
- Load into a different grid size: copy the overlapping rectangle anchored bottom-left (structures sit on the floor).
- Guard: try/catch around all localStorage access (private mode / quota); failures → toast "Couldn't save (storage unavailable)".
- Settings JSON: `{mat, brush, hidden, drawer, speed, autosave}`.

---

## 9. Performance & size budget

- Hot loop: no closures created per cell, no object allocation, all material props read from typed arrays, `switch` on kind.
- `Math.random` replaced by xorshift; probabilities are 0–255 ints.
- Grid size: cell size chosen so `W*H ≤ 110,000` (e.g. 1920×1080 → cell 5 px → 384×216 = 83k; phone 390×844 → cell 3 → 130×281 = 36k). Min cell size 3 CSS px, max 6.
- Rendering: full-frame `Uint32Array` write; no `fillRect` per cell.
- Idle optimisation (phase 2, only if needed): count moved cells per row; skip rows whose neighbourhood was static last tick.
- Size: aim < 70 KB. No libraries, no fonts, emoji-free icons (inline SVG paths, ~6 icons) so it looks consistent across OSes.

---

## 10. Testing

- `test/sim.test.js` (Node, no deps): loads 00–30 via `vm`, builds a 64×64 world, runs scripted scenarios for 600 ticks each and asserts:
  - sand column on floor stays (no cells lost / no cells outside grid), total sand count constant;
  - water above oil ends with oil on top (density);
  - TNT ignited by fire destroys stone within radius but not steel;
  - fire on wood eventually consumes it (< 2000 ticks) leaving ash/empty;
  - RLE round-trip is identity;
  - no cell ever has a `type` id with no material (`MAT[id]` undefined);
  - 1,000 ticks of a random 200×150 scene: no exception, and timing printed (budget: < 8 ms/tick on dev machine).
- Headless Chromium smoke: `chromium --headless --screenshot --window-size=1280,800 file://.../index.html` and a 390×844 shot; a run with `--dump-dom` + injected script that paints and ticks 300 frames then reads `console.error` count (via `--enable-logging=stderr`). Visual check by reading the screenshots.

---

## 11. Work breakdown (parallel)

Interfaces above are the contract. Phase A tasks touch disjoint files and run concurrently.

| Agent | Files | Deliverable |
|-------|-------|-------------|
| **A: sim-core** | `00_core.js`, `10_materials.js`, `20_world.js`, `30_physics.js`, `test/sim.test.js` | DOM-free simulation + tests passing in Node. Biggest task. |
| **B: render+input** | `40_render.js`, `50_input.js` | Palette build, ImageData renderer, letterbox math, cursor overlay, pointer/keyboard/wheel handling, continuous pour. Codes against the §2.1/§6 contract and a stub world for self-testing. |
| **C: ui+storage+shell** | `style.css`, `markup.html`, `60_ui.js`, `70_storage.js`, `90_main.js`, `build.js` | Layout, drawer, menu, toasts, settings, RLE persistence, boot & loop, build script. Uses stub for physics/render. |

Phase B (single integrator agent, after A–C): build, fix contract mismatches, run Node tests, headless screenshots desktop + mobile, tune material numbers (fire spread rate, explosion radii), size check.

Phase C: fresh adversarial reviewer reads `index.html` + runs tests/screenshots; integrator fixes; commit & push.

Contract details every agent must follow:
- Global sandbox `S` exists before any module; each module: `S.name = (() => { ...; return { publicApi } })();`
- `S.core.bus.on(evt, fn)`, `bus.emit(evt, ...args)`. Events: `material` (id), `brush` (r), `pause` (bool), `clear`, `uihidden` (bool), `speed` (n), `resize`, `toast` (msg).
- `S.MAT` = array (len 64) of normalised material objects; `S.MAT.list` = selectable materials in display order; `S.MAT.K` kinds; `S.MAT.ids` name→id map.
- `S.world` API exactly as §2.1; `S.physics = { tick, frame, detonate(i, r), stats() }`.
- `S.render = { init(canvas, overlay), draw(), resize(), setCursor(x, y, r|null), toGrid(clientX, clientY) → {x, y} | null }`.
- `S.input = { init(overlayEl), state: { material, brush, pointers }, setMaterial(id), setBrush(r) }` and it calls `world.line/paint` directly.
- `S.ui = { init() }` builds DOM, listens to bus, updates controls. `S.storage = { saveWorld, loadWorld, saveSettings, loadSettings, exportPNG }`.
- `S.main` boots: sizes grid, `render.init`, `input.init`, `ui.init`, `storage.loadSettings`, rAF loop.
- Code style: `'use strict'`, `const`/`let`, 2-space indent, no semicolon-free style, no `var`, every module ≤ ~400 lines, comments on the non-obvious (parity trick, endianness, letterbox math).

---

# 12. REVISIONS after adversarial review — AUTHORITATIVE where they conflict with sections 1–11

**R1. Explosion ray order (fixes: stone/C4 never destroyed).** Per ray step: (a) if `EXPL[t]` and cell not DETONATING → consume: if `d < r*0.6` set cell to FIRE and add +1 to this blast's radius bonus (cap +8, applied to subsequent rays); else queue it with chance .3 (set DETONATING flag first); (b) else if `t === EMPTY` or `HARD[t] < energy` → destroy (inner 45% → FIRE, outer → SMOKE 35% / EMPTY); (c) else stop ray. Only after (b) subtract `HARD[t]*0.5` from energy for the *next* cell. Distance falloff = `1/r` per step only. WALL (hardness 1) always stops rays.

**R2. Explosion queue.** `flags` bit3 = DETONATING. `queue(i, r)` is a no-op if bit3 set; sets bit3. Ring holds 64 entries/tick; overflow carries to next tick. `flushExplosions()` runs after the scan; each entry detonates once and clears bit3 (cell is then FIRE).

**R3. Parity in `set()`.** `world.par` (0/1) is written by physics at tick start via `world.setPar(par)`; `world.set()` writes `flags = par << 1` so freshly created/painted cells are neither frozen nor double-updated. Tests: single smoke cell rises exactly 1 row/tick; painted sand falls on the very next tick.

**R4. World API.** `world.init(W, H)` allocates; `S.physics.stats()` returns `{frame, moved?, blasts}` (no exported mutable primitives). Grid has a 1-cell WALL border (id 63, hardness 1, SOLID, hidden). Storage stride `SW = W+2`, `SH = H+2`, `N = SW*SH`, `idx(x,y) = (y+1)*SW + x+1`. Physics scans interior only with **no bounds checks**. Gases with WALL above behave as "top row". Renderer copies interior only; paint/encode/decode use interior coords.

**R5. Layout.** Flex column: top bar / canvas host / palette drawer. The canvas host is the remaining height; nothing overlays the canvas. Hide-UI collapses both bars to 0 height. Use `100dvh` with `100vh` fallback and `position:fixed; overflow:hidden` on body.

**R6. Commit `src/`, `build.js`, `test/` together with `index.html`.** The site still runs from the single `index.html`.

**R7. Liquids level under lighter liquids:** diagonal and horizontal moves may swap with a strictly lighter liquid; the spread walk stops at the first cell that is neither EMPTY nor a lighter liquid.

**R8. Ignition is one path.** `world.ignite(i)`: if `EXPL[t] > 0` → BURNING + `life = 4` (fuse); else if `BURNTIME[t] > 0` → BURNING + `life = BURNTIME[t]`; else no-op. `burn(i)` in physics decrements life; at 0: if `EXPL[t]` → `queue(i, EXPL[t])` else convert to `BURNINTO[t]` (Wood: 30% ASH else EMPTY — data field `burnsIntoAlt`/`burnsIntoAltChance`). Works for powders, solids, liquids, gases alike. No fuse code in `updateSolid`.

**R9. Reactions.** `R(a, b, opts)` registers both `(a,b)` and `(b,a)` with roles swapped. Wildcards registered before specifics (specifics override). Tables: `RA` (Int16, a→into or -1), `RB`, `RC` (chance 0–255 for the rule), `RAC` (chance that a itself changes given the rule fired; default 255). `checkReactions(i, t)` runs for every processed non-empty, non-WALL cell right after the parity write and before `burn()`, testing **one random cardinal neighbour**. Extra hard-coded rule: if self is WATER and neighbour has BURNING → clear neighbour's BURNING; with chance .3 self → STEAM. `SPECIAL` set for `updateSolid` = ids having any reaction as `a` ∪ {PLANT}. (Plant growth is a reaction entry, so effectively `updateSolid` = "run reactions"; solids with no reactions cost one lookup.)

**R10. `paint(cx, cy, r, mat)`** — no `mode`. Eraser = material with `paintOver`. Painting FIRE onto a non-empty cell with `FLAM[t] > 0` calls `world.ignite(i)`.

**R11. `S.input.tick()`** is called by main once per physics tick (before `physics.tick()`) to re-apply held pointers (continuous pour, non-solid materials only).

**R12. Single source of truth.** `S.input.state = {material, brush}`; only `input.setMaterial/setBrush` emit `material`/`brush`. `S.main = { paused, speed, setPaused(b), setSpeed(n), clear(), refit() }`; only main emits `pause`/`speed`. UI calls setters and re-renders on events; slider handler early-returns on unchanged value.

**R13. Restore silently on boot** when a saved world exists; toast "Restored last session [Start fresh]". Autosave world on `visibilitychange→hidden` and `pagehide`, plus every 30 s if autosave on (default on). Settings saved on every change.

**R14. Base64 in 8 KB chunks.** Load validates header `v1:W:H:`, decoded run total `== W*H`, unknown/invalid ids → EMPTY; any failure → toast + remove key.

**R15. Canvas sizing.** `cellDev = round(cellCss * DPR)`; `W = floor(hostDevW / cellDev)`, `H = floor(hostDevH / cellDev)`, capped so `W*H ≤ 110k` by raising cellCss; canvas CSS size set explicitly to `W*cellDev/DPR` × `H*cellDev/DPR` and centred in the host; overlay canvas has identical CSS box and `width = W*cellDev`. `toGrid = floor((clientX-rect.left)/rect.width*W)`. Rotation/resize: canvas keeps grid dims and rescales to fit (integer device px per cell where possible, else fractional); if host aspect changes > 30% show toast "Refit grid to screen?" → `main.refit()` copies overlapping rect bottom-left anchored.

**R16. Mobile hygiene.** `<meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover,user-scalable=no">`, `touch-action:none` on canvas host, `touch-action:manipulation` on buttons, `-webkit-touch-callout:none; user-select:none` on everything, `overscroll-behavior:none`, `contextmenu` prevented on canvas host. Pinch-zoom disabled everywhere.

**R17. Undo.** `world.snapshot()` / `world.restore()` (single level, copies all four arrays). Input snapshots on every pointerdown (first pointer only) and before Clear; Ctrl+Z / undo button restores. No confirm dialogs anywhere.

**R18. Timestep.** Accumulator clamped to 100 ms; ticks per frame cap = `2 * speed`; speed ∈ {0.5, 1, 2}.

**R19. File scoping rule.** Every `src/*.js` file contains exactly one top-level statement: `S.<name> = (() => { 'use strict'; ...; return {...}; })();` (`00_core.js` may also declare nothing else). `build.js` asserts this with a regex and wraps everything in `(() => { const S = {}; window.S = S; ... })();`. Node tests run each file with `vm.runInContext` in a context pre-seeded with `S = {}`.

**R20. Self-test mode.** `index.html?selftest` paints a scripted scene, runs 300 ticks synchronously at boot, writes JSON `{errors, ticksMs, nonEmpty, W, H}` into `<pre id="selftest">` and `console.log`. Headless check: `chromium --headless=new --virtual-time-budget=5000 --dump-dom 'file://…/index.html?selftest' | grep -o '<pre id="selftest">.*</pre>'` and `--screenshot --window-size=…` for desktop 1280×800 and mobile 390×844.

**R21. Fire density = -3** (treated as gas by sink rules). Smoke -1, Methane -1, Steam -2.

**R22. Cuts:** debris toss, WET flag / plant-in-wet-dirt, Wax, Spark, `navigator.share`. PNG export = `toBlob` of a 3× pixelated upscale → open in new tab. Keep speed setting, Shift+line, FPS readout (menu). **Adds:** eyedropper (Alt+click / long-press 500 ms without movement picks the material under the pointer), first-run demo scene (stone bowl + sand + water + a wood block) when no saved world.

**R23. Palettes flat:** `PAL = Uint32Array(64*8)`, index `(t<<3)|(shade&7)`. `FIREPAL = Uint32Array(8*4)` indexed by `(min(7,life>>2)<<2)|(rnd&3)`. Burning cells render as `FIREPAL` blended (just use the fire palette with `life` mapped to the burn fraction) — simple: burning cell draws `FIREPAL[( (frame+ shade) & 7 )<<2 | rnd&3]` every other frame and its own colour otherwise, giving a flicker.

**R24. Tests added:** determinism (seeded PRNG, byte-equal after 500 ticks), gas rises ≤1 row/tick, sand falls exactly 1 row/tick, water levels in a basin (±1 row), TNT chain (3 separated TNT within 10 ticks), 20×20 TNT block detonates without queue overflow errors, TNT adjacent stone destroyed / steel intact. Timing reported as ms per 100k cells.

**R25. Lead-written shared files (already present when agents start):** `src/00_core.js`, `src/10_materials.js`, `src/20_world.js` (real, not a stub), `build.js`. Agent A owns `30_physics.js` + tests and may amend `10_materials.js`/`20_world.js` if needed (it is the only agent allowed to touch them). Agents B and C treat those files as read-only.

---

# 13. SECOND-REVIEW REVISIONS — AUTHORITATIVE over sections 1–12 where they conflict

**R26. Explosions: always queue, never consume.** Drop the "consume within 0.6r" rule and the radius bonus entirely. Any explosive cell a ray reaches is queued via `queueDetonate(j, EXPL[t])` (bit3 DETONATING dedups; no-op if already set). Ring = 64 entries per tick *and* a 40k ray-step budget per tick (a C4 blast is ~4k steps, so ~10 C4 / ~20 TNT per tick) with carry-over to following ticks; inside one blast a cell destroyed by an earlier ray is free passage for later rays (visited stamp). Starting ray energy = `min(1, 0.5 + r/36)` (gunpowder r=4 → 0.61 so it never breaks stone/glass-at-distance; TNT/C4 → 1). Per step: energy −= 1/r; then (a) if `EXPL[t]` → queue; else (b) if EMPTY or `HARD[t] < energy` → destroy (d < 0.45r → FIRE, else SMOKE 35% / EMPTY); else (c) stop ray; after (b) energy −= `HARD[t]*0.5`. `flushExplosions()` pops each entry, calls `world.set(i, FIRE)` (which clears bit3) and runs the raycast. Chain reactions therefore stagger over ticks naturally.

**R27. Burn/queue interplay.** In `tick()`, when `burn(i)` queues a detonation the cell must `continue` (no movement this tick). `burn()` on a BURNING explosive whose life is already 0 must not loop: life 0 ⇒ queue (no-op if bit3 set) and return "skip".

**R28. `S.physics.reset()`** drains the ring and clears the frame counter. `S.main.clear()`, `S.main.undo()` and world load must call it (it is what clears bit3 after `world.restore()`).

**R29. Water extinguishing.** Hard-coded rule in `checkReactions`: self WATER, random neighbour has BURNING → with chance **0.15** clear neighbour's BURNING and with chance 0.3 self → STEAM. (Lets burning oil float on water for a while.)

**R30. SPECIAL solids.** The acid wildcard is registered one-way (acid's turn only), so `SPECIAL` = {Ice, Plant} (+ any future solid with reactions). Physics: for a SOLID cell that is neither SPECIAL nor BURNING, `continue` **before** the parity write and reaction check. (Explosive solids are only processed when BURNING — ignition sets BURNING.)

**R31. World API as implemented (supersedes §2.1/§8):**
```
world.init(W, H); world.reset(); world.idx(x, y); world.setPar(p)
world.set(i, mat, lifeOverride?)     // physics has its own swap (it also drops DETONATING); world has none
world.ignite(i) -> bool; world.paint(cx, cy, r, mat); world.line(x0, y0, x1, y1, r, mat)
world.snapshot(); world.restore() -> bool; world.canRestore() -> bool; world.countNonEmpty()
world.encode() -> Uint8Array (RLE of interior type, row-major, [id, varint run]*)
world.decode(bytes, savedW, savedH) -> bool   // resets grid, validates dims (≤4096², ≤4e6 cells), bottom-left overlap
fields: W, H, SW (=W+2), SH, N, type, shade, life, flags, par, hot   // arrays are allocated once (fixed capacity) and
                                                                    // never replaced; only the dims change on init()
```
Storage owns the header `v1:W:H:` + base64 (8 KB chunks) and passes the saved dims to `decode`. localStorage keys are prefixed `claude-sand.` (github.io shares one origin across a user's project pages).

**R32. Render API:** `S.render.fit(hostEl) -> {W, H, cellCss}` (pure: picks cellCss so `W*H ≤ 110k`, min 3 CSS px), `S.render.init(hostEl, canvasEl, overlayEl)`, `resize()` (re-letterbox to host, integer device px per cell when possible; refreshes the cached rect), `draw()`, `setCursor(gx, gy, r)` / `setCursor(null)` (grid coords), `toGrid(clientX, clientY) -> {x, y, inside}` (always clamped ints), `exportCanvas(scale)`, `stats()`. Main owns window `resize`/`orientationchange` → `render.resize()` → `bus.emit('resize')`; input never caches the rect. Refit toast fires only on window resize/orientationchange when the **window** aspect changes > 30% (never on drawer/UI toggles).

**R33. Main API:** `S.main = { paused, speed, setPaused(b), setSpeed(n), clear(), undo(), refit(), tickOnce() }`. `undo()` = `world.restore()` + `physics.reset()` + toast. `clear()` = snapshot + reset + physics.reset(). While paused, main still calls `input.tick()` once per frame so a held finger keeps pouring. Input emits bus `undo-available` after every snapshot so the UI can enable the Undo button; `main.undo()` emits `undo` after restoring. Production boot calls `S.core.srand(Date.now())`; `?selftest` calls `srand(12345)`.

**R34. `physics.stats() -> { frame, blasts, queued }`.** Selftest writes JSON into `<pre id="selftest" hidden>` (markup provided by C) and `console.log`s the same string prefixed `SELFTEST `.

**R35. Eyedropper** is the **Picker** tool chip (id 61, `tool:'pick'`, never stored in the grid) plus Alt+click on desktop. No long-press. `world.paint` is never called with a tool id whose `tool` is non-empty; input handles pick: on pointerdown read the cell under the pointer; if it is a valid, non-hidden, non-tool material call `setMaterial(id)`.

**R36. Mobile hygiene additions:** non-passive `touchmove` and `gesturestart` `preventDefault` on the canvas host (iOS ignores `user-scalable=no`); metas `apple-mobile-web-app-capable`, `apple-mobile-web-app-status-bar-style=black-translucent`; chip tooltips from `MAT[id].desc` (`title` attr on desktop, shown in a help panel on mobile).

**R37. Cuts:** Shift+line (cut). PNG export stays as desktop-style `<a download>` only (best-effort; no share sheet).

**R38. Tests:** TNT-vs-stone test places stone within 4 cells and steel within 2; timing budget reported as ms per 100k cells (target ≤ 3 ms on this machine, informational). The chain test expects all three TNT cells (gap 3) to detonate within 10 ticks of the first.
