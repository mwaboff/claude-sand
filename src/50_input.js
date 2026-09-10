S.input = (() => {
  'use strict';
  const MAT = S.MAT;
  const { K } = MAT;
  const { KIND } = MAT.T;
  const bus = S.core.bus;
  const ERASER = MAT.ids.ERASER;
  const BRUSH_MIN = 1, BRUSH_MAX = 40;

  // Single source of truth for the current material and brush (PLAN R12): only the setters below emit.
  const state = { material: MAT.ids.SAND, brush: 4 };
  const pointers = new Map();   // pointerId -> { x, y, mat, type }
  let host = null;

  function setMaterial(id) {
    id |= 0;
    const m = MAT[id];
    if (!m || !m.valid || m.hidden) return false;
    if (state.material === id) return true;
    state.material = id;
    bus.emit('material', id);
    return true;
  }
  function setBrush(r) {
    r = Math.round(+r);
    if (!(r >= BRUSH_MIN)) r = BRUSH_MIN;
    if (r > BRUSH_MAX) r = BRUSH_MAX;
    if (state.brush === r) return r;
    state.brush = r;
    bus.emit('brush', r);
    return r;
  }
  /** slider 0..100 -> radius 1..40 with an exponential feel, and its inverse. */
  function brushFromSlider(v) {
    v = Math.max(0, Math.min(100, +v || 0)) / 100;
    return Math.round(1 + v * v * (BRUSH_MAX - 1));
  }
  function sliderFromBrush(r) {
    r = Math.max(BRUSH_MIN, Math.min(BRUSH_MAX, +r || BRUSH_MIN));
    return Math.round(Math.sqrt((r - 1) / (BRUSH_MAX - 1)) * 100);
  }

  const pours = (mat) => { const k = KIND[mat]; return k === K.POWDER || k === K.LIQUID || k === K.GAS || k === K.FIRE; };
  const toGrid = (e) => S.render ? S.render.toGrid(e.clientX, e.clientY) : { x: 0, y: 0, inside: false };
  const cursor = (x, y) => { if (S.render && S.render.setCursor) S.render.setCursor(x, y, state.brush); };
  const hideCursor = () => { if (S.render && S.render.setCursor) S.render.setCursor(null); };
  const hovers = (e) => e.pointerType !== 'touch';

  /** Eyedropper: select the material under the pointer if it is a real, selectable one. */
  function pick(x, y) {
    const w = S.world;
    const t = w.type[w.idx(x, y)];
    const m = MAT[t];
    if (m && m.valid && !m.hidden && !m.tool) setMaterial(t);
  }

  function onDown(e) {
    if (document.activeElement && document.activeElement !== document.body && document.activeElement.blur) document.activeElement.blur();
    if (e.button === 1) { e.preventDefault(); return; }         // middle button: no-op
    e.preventDefault();
    try { host.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    const g = toGrid(e);
    const cur = MAT[state.material];
    if (e.button === 2) {
      startStroke(e, g, ERASER);
    } else if (e.altKey || (cur && cur.tool === 'pick')) {
      pick(g.x, g.y);
    } else if (cur && cur.tool) {
      // unknown tool: nothing to paint
    } else {
      startStroke(e, g, state.material);
    }
    if (hovers(e)) cursor(g.x, g.y); else hideCursor();
  }
  function startStroke(e, g, mat) {
    if (pointers.size === 0) { S.world.snapshot(); bus.emit('undo-available'); }
    pointers.set(e.pointerId, { x: g.x, y: g.y, mat, type: e.pointerType });
    S.world.paint(g.x, g.y, state.brush, mat);
  }

  function onMove(e) {
    const p = pointers.get(e.pointerId);
    if (!p) {
      if (hovers(e) && !e.buttons) { const g = toGrid(e); if (g.inside) cursor(g.x, g.y); else hideCursor(); }
      return;
    }
    const evs = (typeof e.getCoalescedEvents === 'function') ? e.getCoalescedEvents() : null;
    const list = (evs && evs.length) ? evs : [e];
    let g = null;
    for (let k = 0; k < list.length; k++) {
      g = toGrid(list[k]);
      if (g.x !== p.x || g.y !== p.y) {
        S.world.line(p.x, p.y, g.x, g.y, state.brush, p.mat);
        p.x = g.x; p.y = g.y;
      }
    }
    if (hovers(e) && g) cursor(g.x, g.y);
  }

  function onUp(e) {
    pointers.delete(e.pointerId);
    if (!hovers(e)) { hideCursor(); return; }
    const g = toGrid(e);
    if (g.inside && e.type !== 'pointercancel') cursor(g.x, g.y); else hideCursor();
  }
  function onLeave(e) {
    if (!pointers.has(e.pointerId)) hideCursor();
  }

  function onWheel(e) {
    e.preventDefault();
    const b = state.brush;
    if (e.deltaY < 0) setBrush(b + (b < 10 ? 1 : 2));
    else if (e.deltaY > 0) setBrush(b - (b <= 10 ? 1 : 2));
    // keep the hover ring in sync with the new radius
    if (hovers(e)) { const g = toGrid(e); if (g.inside) cursor(g.x, g.y); }
  }

  function typingTarget(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || el.isContentEditable === true;
  }
  function onKey(e) {
    if (typingTarget(e.target)) return;
    if (S.ui && S.ui.modal && e.key !== 'Escape') return;   // a dialog is open: only Escape reaches the game
    // A focused toolbar button keeps its native Space/Enter activation; every other shortcut still works.
    if (e.target && e.target.tagName === 'BUTTON' && (e.key === ' ' || e.key === 'Enter')) return;
    const main = S.main;
    const key = e.key;
    if (e.ctrlKey || e.metaKey) {
      if ((key === 'z' || key === 'Z') && !e.shiftKey) { e.preventDefault(); if (main && main.undo) main.undo(); }
      return;
    }
    if (e.altKey) return;
    switch (key) {
      case '[': setBrush(state.brush - 1); break;
      case ']': setBrush(state.brush + 1); break;
      case ' ': e.preventDefault(); if (main && main.setPaused) main.setPaused(!main.paused); break;
      case 'c': case 'C': if (main && main.clear) main.clear(); break;
      case 'h': case 'H': bus.emit('uihidden-toggle'); break;
      case 'e': case 'E': setMaterial(ERASER); break;
      case 'Escape': bus.emit('escape'); break;
      default:
        if (key >= '1' && key <= '9' && key.length === 1) {
          const m = MAT.list[key.charCodeAt(0) - 49];
          if (m) setMaterial(m.id);
        }
    }
  }

  function init(hostEl) {
    host = hostEl;
    host.style.touchAction = 'none';
    const noop = (e) => e.preventDefault();
    host.addEventListener('touchmove', noop, { passive: false });     // iOS ignores user-scalable=no (R36)
    host.addEventListener('gesturestart', noop, { passive: false });
    host.addEventListener('contextmenu', noop);
    host.addEventListener('pointerdown', onDown);
    host.addEventListener('pointermove', onMove);
    host.addEventListener('pointerup', onUp);
    host.addEventListener('pointercancel', onUp);
    host.addEventListener('lostpointercapture', onUp);
    host.addEventListener('pointerleave', onLeave);
    host.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('keydown', onKey);
    window.addEventListener('blur', () => { pointers.clear(); hideCursor(); });
  }

  /** Called by main once per physics tick (and once per frame while paused): held pointers keep pouring. */
  function tick() {
    if (pointers.size === 0) return;
    const w = S.world, r = state.brush;
    for (const p of pointers.values()) if (pours(p.mat)) w.paint(p.x, p.y, r, p.mat);
  }

  return { init, tick, state, setMaterial, setBrush, brushFromSlider, sliderFromBrush };
})();
