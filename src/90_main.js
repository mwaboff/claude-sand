S.main = (() => {
  'use strict';
  const { bus } = S.core;
  const TICK = 1000 / 60;
  const AUTOSAVE_MS = 30000;
  const selftest = /[?&]selftest\b/.test(location.search);

  // Public state is read through getters so S.main.paused / speed / fps / autosave are always current (R12).
  const m = { paused: false, speed: 1, fps: 0, autosave: true };
  let host, canvas, overlay;
  let acc = 0, last = 0, frames = 0, fpsAt = 0;
  let dirty = false, lastSave = 0;   // dirty: unsaved user action. touched: the user (or a load) changed this session's world
  let touched = false;
  let refitTimer = 0;

  function setPaused(b) {
    b = !!b;
    if (b === m.paused) return;
    m.paused = b;
    bus.emit('pause', b);
  }
  function setSpeed(n) {
    n = n === 0.5 || n === 2 ? n : 1;
    if (n === m.speed) return;
    m.speed = n;
    S.storage.saveSettings({ speed: n });
    bus.emit('speed', n);
  }
  function setAutosave(b) {
    m.autosave = !!b;
    S.storage.saveSettings({ autosave: m.autosave });
  }

  function clear() {
    S.world.snapshot();
    bus.emit('undo-available');
    S.world.reset();
    S.physics.reset();
    dirty = true;
    S.ui.toast('Cleared');
  }
  function undo() {
    if (!S.world.restore()) return false;
    S.physics.reset();
    dirty = true;
    bus.emit('undo');
    S.ui.toast('Undone');
    return true;
  }
  /** Re-derive grid dimensions from the host box, keeping the overlapping (bottom-left anchored) content. */
  function refit() {
    const w = S.world;
    const bytes = w.encode(), ow = w.W, oh = w.H;
    const { W, H } = S.render.fit(host);
    if (W === ow && H === oh) { S.ui.toast('Grid already fits'); return; }
    w.init(W, H);
    w.decode(bytes, ow, oh);
    S.physics.reset();
    S.render.init(host, canvas, overlay);
    dirty = true;
    bus.emit('resize');
    S.ui.toast(`Grid refit to ${W}×${H}`);
  }
  function tickOnce() { S.input.tick(); S.physics.tick(); }

  // ---- fixed-timestep loop (R18): 60 ticks/s, accumulator clamped to 100 ms, at most 2*speed ticks per frame,
  // draw() exactly once per frame.
  // Graceful degradation: a device that cannot finish its ticks + draw inside a frame would otherwise hit the
  // 2-tick cap every frame (rAF slows down, dt grows, the backlog always allows 2 ticks), halving its frame
  // rate. So the work per frame is timed: after SLOW_FRAMES consecutive frames of more than SLOW_MS the cap
  // drops to 1 tick per frame (the sim runs below real time but stays smooth); it goes back to 2 after
  // FAST_FRAMES consecutive frames under FAST_MS.
  const SLOW_MS = 14, SLOW_FRAMES = 5, FAST_MS = 7, FAST_FRAMES = 60;
  let slow = false, slowRun = 0, fastRun = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    const t0 = performance.now();
    let dt = now - last;
    last = now;
    if (dt > 100) dt = 100;
    if (m.paused) {
      acc = 0;
      S.input.tick();   // a held finger keeps pouring while paused
    } else {
      acc += dt * m.speed;
      const cap = slow ? Math.max(1, m.speed) : 2 * m.speed;
      let n = 0;
      while (acc >= TICK && n < cap) { acc -= TICK; tickOnce(); n++; }
      if (n === cap) acc = Math.min(acc, TICK);   // drop backlog instead of spiralling
    }
    S.render.draw();
    const work = performance.now() - t0;
    if (work > SLOW_MS) { fastRun = 0; if (++slowRun >= SLOW_FRAMES) slow = true; }
    else if (work < FAST_MS) { slowRun = 0; if (++fastRun >= FAST_FRAMES) slow = false; }
    else { slowRun = 0; fastRun = 0; }
    frames++;
    if (now - fpsAt >= 1000) {
      m.fps = frames * 1000 / (now - fpsAt);
      frames = 0; fpsAt = now;
      if (m.autosave && dirty && now - lastSave >= AUTOSAVE_MS) autosave(now);
    }
  }
  function autosave(now) {
    lastSave = now || performance.now();
    if (S.storage.saveWorld()) dirty = false;
  }

  /** Window resize / rotation: re-letterbox now; offer a refit (debounced) only when the host box's aspect no
   *  longer matches the grid's by > 30% (R32). Drawer/UI toggles go through 'layout' and never get here. */
  function onResize() {
    S.render.resize();
    bus.emit('resize');
    clearTimeout(refitTimer);
    refitTimer = setTimeout(() => {
      const w = S.world, r = host.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      const a = (r.width / r.height) / (w.W / w.H);
      if (a > 1.3 || a < 1 / 1.3) S.ui.toast('Screen shape changed', { action: 'Refit grid', onAction: refit });
    }, 300);
  }

  // ---- scenes
  /** First-run demo (R22): a stone bowl on the floor, a sand stream above it, water in it, a wood block beside it. */
  function demoScene() {
    const w = S.world, I = S.MAT.ids;
    const W = w.W, H = w.H;
    const u = Math.max(4, Math.round(Math.min(W, H) / 16));   // scene unit
    const cx = Math.round(W * 0.5), floor = H - 1;
    const bw = Math.round(u * 2.5), bh = u * 2, r = Math.max(1, Math.round(u / 4));
    w.line(cx - bw, floor - bh, cx - bw, floor, r, I.STONE);               // bowl: left wall
    w.line(cx + bw, floor - bh, cx + bw, floor, r, I.STONE);               // right wall
    w.line(cx - bw, floor - r, cx + bw, floor - r, r, I.STONE);           // bottom
    for (let k = 0; k < 2; k++) w.paint(cx, floor - r * 2 - u * (k + 1), u, I.WATER);   // water in the bowl
    for (let k = 0; k < 4; k++) w.paint(cx, Math.round(H * 0.06) + u * k, Math.round(u * 0.7), I.SAND);   // sand stream
    w.line(cx - bw * 2 - u, floor - u, cx - bw * 2 + u, floor - u, u, I.WOOD);   // wood block
    w.paint(cx, floor - r * 2 - u * 3, Math.round(u * 0.8), I.OIL);       // oil on top of the water
  }
  /** Self-test (R20/R34): deterministic scripted scene, 300 synchronous ticks, results in #selftest + console. */
  function runSelftest() {
    const w = S.world, I = S.MAT.ids, W = w.W, H = w.H;
    const errors = [];
    const q = (x) => Math.round(W * x), p = (y) => Math.round(H * y);
    let ticksMs = 0;
    try {
      w.paint(q(0.2), p(0.2), 8, I.SAND);
      w.paint(q(0.4), p(0.2), 8, I.WATER);
      w.paint(q(0.5), p(0.2), 8, I.OIL);
      w.line(q(0.7), p(0.75), q(0.8), p(0.75), 4, I.WOOD);
      w.paint(q(0.75), p(0.75) - 6, 2, I.FIRE);     // sits on the wood
      w.paint(q(0.3), p(0.8), 4, I.TNT);
      w.paint(q(0.3), p(0.8) - 6, 2, I.FIRE);       // touches the TNT
      const t0 = performance.now();
      for (let i = 0; i < 300; i++) S.physics.tick();
      ticksMs = Math.round((performance.now() - t0) * 100) / 100;
    } catch (e) { errors.push(String(e && e.stack || e)); }
    let blasts = 0;
    try { blasts = S.physics.stats().blasts; } catch (e) { errors.push('stats: ' + e); }
    const json = JSON.stringify({ errors, ticksMs, nonEmpty: w.countNonEmpty(), W, H, blasts });
    document.getElementById('selftest').textContent = json;
    console.log('SELFTEST ' + json);
  }

  function boot() {
    S.core.srand(selftest ? 12345 : Date.now());
    host = document.getElementById('host');
    canvas = document.getElementById('c');
    overlay = document.getElementById('cursor');
    // Build the toolbar/palette first so fit() measures the host with both bars present and the drawer
    // collapsed — the smallest host the canvas normally has to fit in.
    S.ui.init();
    const { W, H } = S.render.fit(host);
    S.world.init(W, H);
    S.render.init(host, canvas, overlay);
    S.input.init(host);

    bus.on('layout', () => { S.render.resize(); bus.emit('resize'); });
    const s = S.storage.loadSettings();
    if (S.MAT[s.material] && S.MAT[s.material].valid && !S.MAT[s.material].hidden) S.input.setMaterial(s.material);
    S.input.setBrush(s.brush);
    setSpeed(s.speed);
    m.autosave = s.autosave;
    S.ui.setHidden(s.hidden);
    bus.on('material', (id) => S.storage.saveSettings({ material: id }));
    bus.on('brush', (r) => S.storage.saveSettings({ brush: r }));
    bus.on('undo-available', () => { dirty = true; touched = true; });

    if (selftest) {
      runSelftest();
    } else if (S.storage.loadWorld()) {
      touched = true;
      S.ui.toast('Restored last session', { action: 'Start fresh', onAction: () => { clear(); S.storage.deleteWorld(); } });
    } else {
      demoScene();
    }

    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    // R13: save when the page goes to the background or is torn down (mobile tabs rarely fire unload).
    // The sim keeps evolving after the last stroke, so on hide/leave save whenever the user touched the world.
    document.addEventListener('visibilitychange', () => { if (document.hidden && m.autosave && touched) autosave(); });
    window.addEventListener('pagehide', () => { if (m.autosave && touched) autosave(); });

    // Layout may have changed since fit() (drawer state restored) — re-letterbox before the first frame.
    S.render.resize();
    bus.emit('resize');
    last = fpsAt = performance.now();
    requestAnimationFrame(frame);
  }

  // Always defer: S.main must exist before boot() runs (ui.init reads it).
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else setTimeout(boot, 0);

  return {
    get paused() { return m.paused; },
    get speed() { return m.speed; },
    get fps() { return m.fps; },
    get autosave() { return m.autosave; },
    setPaused, setSpeed, setAutosave, clear, undo, refit, tickOnce,
  };
})();
