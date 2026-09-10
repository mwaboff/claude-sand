S.render = (() => {
  'use strict';
  const MAT = S.MAT;
  const { KIND } = MAT.T;
  const K_FIRE = MAT.K.FIRE;
  const F_BURNING = MAT.F.BURNING;
  const NMAT = MAT.NMAT;
  const BG_HEX = '#0b0d12';
  const CELL_BUDGET = 110000;
  const CELL_MIN = 3, CELL_MAX = 8;

  // ---- Endianness. ImageData bytes are R,G,B,A in memory; a Uint32 view reads them as 0xAABBGGRR on
  // little-endian machines and 0xRRGGBBAA on big-endian ones. Detected once, packed accordingly.
  const LE = new Uint32Array(new Uint8Array([1, 2, 3, 4]).buffer)[0] === 0x04030201;
  function pack(r, g, b) {
    r = r < 0 ? 0 : r > 255 ? 255 : r | 0;
    g = g < 0 ? 0 : g > 255 ? 255 : g | 0;
    b = b < 0 ? 0 : b > 255 ? 255 : b | 0;
    return (LE ? ((255 << 24) | (b << 16) | (g << 8) | r) : ((r << 24) | (g << 16) | (b << 8) | 255)) >>> 0;
  }
  function packHex(hex, mul) {
    const [r, g, b] = S.core.hexToRgb(hex);
    return pack(r * mul, g * mul, b * mul);
  }

  // ---- Palettes (PLAN R23). PAL[(t<<3)|(shade&7)]: 8 variants per material with ±6% brightness jitter so
  // even one-colour materials look grainy. FIREPAL[(min(7,life>>2)<<2)|(rnd&3)]: dark red -> yellow-white.
  const PAL = new Uint32Array(NMAT * 8);
  const FIREPAL = new Uint32Array(8 * 4);
  const BG = packHex(BG_HEX, 1);
  const JITTER = [1.0, 1.04, 0.94, 1.02, 1.06, 0.97, 0.99, 1.05];
  const FIRE_RAMP = ['#5a0a02', '#8e1604', '#bd2606', '#dd4208', '#f2680e', '#ff921e', '#ffc23a', '#fff2a8'];
  const FIRE_JITTER = [1.0, 0.92, 1.06, 0.97];
  function buildPalettes() {
    for (let t = 0; t < NMAT; t++) {
      const m = MAT[t];
      const cols = (m && m.colors && m.colors.length) ? m.colors : [BG_HEX];
      for (let s = 0; s < 8; s++) {
        PAL[(t << 3) | s] = (t === 0) ? BG : packHex(cols[s % cols.length], JITTER[s]);
      }
    }
    for (let l = 0; l < 8; l++) for (let v = 0; v < 4; v++) {
      FIREPAL[(l << 2) | v] = packHex(FIRE_RAMP[l], FIRE_JITTER[v]);
    }
  }

  // ---- State
  let host = null, canvas = null, overlay = null;
  let ctx = null, octx = null;
  let img = null, pix = null;          // ImageData + Uint32 view (allocated once per grid size)
  let W = 0, H = 0;
  let dpr = 1, cellDev = 1;            // device px per cell (integer when possible, else fractional)
  let ovScale = 1;                     // overlay device px per cell
  let rect = { left: 0, top: 0, width: 1, height: 1, right: 1, bottom: 1 };
  let frame = 0;
  let ro = null;   // ResizeObserver, created once (init may be called again by refit)
  let fireSeed = 0x2545f491 | 0;       // private xorshift32 (int32) so rendering never perturbs the sim's PRNG
  const cursorRect = { on: false, x: 0, y: 0, w: 0, h: 0 };   // box of the last drawn cursor (overlay device px)

  function hostSize(el) {
    let cw = el && el.clientWidth || 0, ch = el && el.clientHeight || 0;
    if (cw <= 0 || ch <= 0) {
      if (el && el.getBoundingClientRect) { const r = el.getBoundingClientRect(); cw = r.width; ch = r.height; }
    }
    if (cw <= 0 || ch <= 0) { cw = window.innerWidth || 640; ch = window.innerHeight || 480; }
    return { cw, ch };
  }

  /** Pure: choose an integer CSS cell size (3..8 px) so the grid fits the cell budget. */
  function fit(hostEl) {
    const { cw, ch } = hostSize(hostEl);
    let cellCss = CELL_MIN, w = 0, h = 0;
    for (;;) {
      w = Math.floor(cw / cellCss); h = Math.floor(ch / cellCss);
      if (w * h <= CELL_BUDGET || cellCss >= CELL_MAX) break;
      cellCss++;
    }
    if (w * h > CELL_BUDGET) {              // enormous host even at max cell size: scale both dims down
      const k = Math.sqrt(CELL_BUDGET / (w * h));
      w = Math.floor(w * k); h = Math.floor(h * k);
    }
    return { W: Math.max(16, w), H: Math.max(16, h), cellCss };
  }

  function init(hostEl, canvasEl, overlayEl) {
    host = hostEl; canvas = canvasEl; overlay = overlayEl;
    W = S.world.W; H = S.world.H;
    canvas.width = W; canvas.height = H;
    ctx = canvas.getContext('2d', { alpha: false });
    octx = overlay ? overlay.getContext('2d') : null;
    buildPalettes();
    img = ctx.createImageData(W, H);
    pix = new Uint32Array(img.data.buffer);
    for (const el of [canvas, overlay]) if (el) {
      el.style.position = 'absolute';
      el.style.imageRendering = 'pixelated';
      el.style.display = 'block';
    }
    if (overlay) overlay.style.pointerEvents = 'none';
    resize();
    // Safety net: the host box also changes when the toolbar/drawer toggles, not only on window resize.
    // Main still owns window resize -> resize() -> bus.emit('resize'); this observer never emits.
    if (typeof ResizeObserver === 'function' && host && !ro) {
      try { ro = new ResizeObserver(() => resize()); ro.observe(host); } catch (e) { /* ignore */ }
    }
    frame = 0;
  }

  /** Re-letterbox the canvas inside the host (PLAN R15/R32): integer device px per cell when possible. */
  function resize() {
    if (!canvas || !host) return;
    dpr = window.devicePixelRatio || 1;
    const { cw, ch } = hostSize(host);
    if (cw <= 0 || ch <= 0) return;
    const devW = cw * dpr, devH = ch * dpr;
    let cssW, cssH;
    cellDev = Math.floor(Math.min(devW / W, devH / H));
    if (cellDev >= 1) {
      cssW = W * cellDev / dpr; cssH = H * cellDev / dpr;
    } else {                                    // grid larger than host: fractional scale, keep aspect
      const s = Math.min(cw / W, ch / H);
      cssW = W * s; cssH = H * s; cellDev = s * dpr;
    }
    const left = (cw - cssW) / 2, top = (ch - cssH) / 2;
    for (const el of [canvas, overlay]) if (el) {
      el.style.left = left + 'px'; el.style.top = top + 'px';
      el.style.width = cssW + 'px'; el.style.height = cssH + 'px';
    }
    if (overlay) {
      const ow = Math.max(1, Math.round(W * cellDev)), oh = Math.max(1, Math.round(H * cellDev));
      if (overlay.width !== ow || overlay.height !== oh) { overlay.width = ow; overlay.height = oh; cursorRect.on = false; }
      ovScale = ow / W;
    }
    rect = canvas.getBoundingClientRect();
  }

  /** Full-frame write of the interior cells into the ImageData, then blit. Allocation-free.
   *  Two loops: the plain one only touches type/shade (PAL row 0 is the background, so EMPTY needs no branch);
   *  the flame one also reads life/flags for fire and burning cells and runs while world.hot says there may be
   *  any. It counts them and clears world.hot when it finds none, so calm scenes drop back to the plain loop. */
  function draw() {
    if (!ctx) return;
    const w = S.world;
    const { SW, type, shade, life, flags } = w;
    if (w.W !== W || w.H !== H) {           // grid re-inited under us: reallocate to match
      W = w.W; H = w.H; canvas.width = W; canvas.height = H;
      img = ctx.createImageData(W, H); pix = new Uint32Array(img.data.buffer); resize();
    }
    frame++;
    const px = pix, fr = frame;
    let o = 0;
    if (w.hot) {
      let r = fireSeed, hot = 0;
      for (let y = 0; y < H; y++) {
        let i = (y + 1) * SW + 1;
        for (let x = 0; x < W; x++, i++, o++) {
          const t = type[i], sh = shade[i];
          if (KIND[t] === K_FIRE) {
            r ^= r << 13; r ^= r >>> 17; r ^= r << 5;
            let l = life[i] >> 2; if (l > 7) l = 7;
            px[o] = FIREPAL[(l << 2) | (r & 3)];
            hot++;
          } else if ((flags[i] & F_BURNING) !== 0) {
            hot++;
            px[o] = ((fr + sh) & 1) ? FIREPAL[((((fr >> 1) + sh) & 7) << 2) | (sh & 3)] : PAL[(t << 3) | (sh & 7)];
          } else {
            px[o] = PAL[(t << 3) | (sh & 7)];
          }
        }
      }
      fireSeed = r;
      if (hot === 0) w.hot = 0;
    } else {
      for (let y = 0; y < H; y++) {
        let i = (y + 1) * SW + 1;
        for (let x = 0; x < W; x++, i++, o++) px[o] = PAL[(type[i] << 3) | (shade[i] & 7)];
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  /** Brush cursor on the overlay: white 1.5 device-px ring with a dark halo. setCursor(null) hides it. */
  function setCursor(gx, gy, rad) {
    if (!octx) return;
    const cr = cursorRect;
    if (cr.on) {
      octx.clearRect(cr.x, cr.y, cr.w, cr.h);
      cr.on = false;
    }
    if (gx === null || gx === undefined) return;
    const s = ovScale;
    const cx = (gx + 0.5) * s, cy = (gy + 0.5) * s;
    const rr = (rad + 0.5) * s;
    const pad = rr + 4;
    cr.on = true; cr.x = Math.floor(cx - pad); cr.y = Math.floor(cy - pad); cr.w = cr.h = Math.ceil(pad * 2) + 2;
    octx.lineWidth = 3.5;
    octx.strokeStyle = 'rgba(0,0,0,0.55)';
    octx.beginPath(); octx.arc(cx, cy, rr, 0, Math.PI * 2); octx.stroke();
    octx.lineWidth = 1.5;
    octx.strokeStyle = 'rgba(255,255,255,0.95)';
    octx.beginPath(); octx.arc(cx, cy, rr, 0, Math.PI * 2); octx.stroke();
  }

  /** Client coords -> clamped interior grid coords; `inside` tells whether the point was over the canvas. */
  function toGrid(clientX, clientY) {
    const rw = rect.width || 1, rh = rect.height || 1;
    let x = Math.floor((clientX - rect.left) / rw * W);
    let y = Math.floor((clientY - rect.top) / rh * H);
    const inside = clientX >= rect.left && clientX < rect.left + rw && clientY >= rect.top && clientY < rect.top + rh;
    x = x < 0 ? 0 : x >= W ? W - 1 : x;
    y = y < 0 ? 0 : y >= H ? H - 1 : y;
    return { x, y, inside };
  }

  /** Pixelated upscale of the current frame for PNG export. */
  function exportCanvas(scale) {
    scale = Math.max(1, Math.floor(scale || 3));
    const out = document.createElement('canvas');
    out.width = W * scale; out.height = H * scale;
    const c = out.getContext('2d');
    c.imageSmoothingEnabled = false;
    c.fillStyle = BG_HEX; c.fillRect(0, 0, out.width, out.height);
    if (canvas) c.drawImage(canvas, 0, 0, out.width, out.height);
    return out;
  }

  function stats() { return { cellDev, dpr, W, H, frame }; }

  return { fit, init, resize, draw, setCursor, toGrid, exportCanvas, stats };
})();
