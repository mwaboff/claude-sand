S.storage = (() => {
  'use strict';
  // localStorage persistence. Keys are prefixed because github.io shares one origin across a user's pages.
  const WORLD_KEY = 'claude-sand.world.v1';
  const SETTINGS_KEY = 'claude-sand.settings.v1';
  const DEFAULTS = { material: 1, brush: 4, hidden: false, drawer: false, category: 'Powders', speed: 1, autosave: true };
  const CHUNK = 8192;

  // Every localStorage touch goes through these: private mode / quota / disabled storage all throw.
  function getItem(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function setItem(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }
  function removeItem(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }

  /** Uint8Array -> base64, built in 8 KB chunks (R14) so String.fromCharCode never blows the arg limit. */
  function toBase64(bytes) {
    let s = '';
    for (let p = 0; p < bytes.length; p += CHUNK) s += String.fromCharCode.apply(null, bytes.subarray(p, p + CHUNK));
    return btoa(s);
  }
  function fromBase64(str) {
    const s = atob(str);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  /** Persist the current grid as `v1:W:H:<base64 RLE>`. Returns false if storage is unavailable. */
  function saveWorld() {
    const w = S.world;
    let str;
    try { str = `v1:${w.W}:${w.H}:` + toBase64(w.encode()); } catch (e) { return false; }
    return setItem(WORLD_KEY, str);
  }

  /** Restore the saved grid into the current world (bottom-left anchored overlap). Any failure drops the key. */
  function loadWorld() {
    const str = getItem(WORLD_KEY);
    if (!str) return false;
    let ok = false;
    try {
      const m = /^v1:(\d{1,5}):(\d{1,5}):([A-Za-z0-9+/=]*)$/.exec(str);
      if (m) {
        const sw = +m[1], sh = +m[2];
        if (sw >= 1 && sh >= 1 && sw <= 4096 && sh <= 4096 && sw * sh <= 4e6) {
          ok = S.world.decode(fromBase64(m[3]), sw, sh);
        }
      }
    } catch (e) { ok = false; }
    if (!ok) { removeItem(WORLD_KEY); S.world.reset(); }
    if (S.physics && S.physics.reset) S.physics.reset();   // R28: pending blasts belong to the old grid
    return ok;
  }
  function hasWorld() { return !!getItem(WORLD_KEY); }
  function deleteWorld() { removeItem(WORLD_KEY); }

  // ---- settings: a flat JSON object; saveSettings(patch) merges so each module only touches its own keys.
  let cache = null;
  function loadSettings() {
    if (cache) return Object.assign({}, cache);
    let obj = {};
    try { obj = JSON.parse(getItem(SETTINGS_KEY) || '{}') || {}; } catch (e) { obj = {}; }
    if (typeof obj !== 'object' || Array.isArray(obj)) obj = {};
    cache = Object.assign({}, DEFAULTS);
    for (const k in DEFAULTS) if (k in obj && typeof obj[k] === typeof DEFAULTS[k]) cache[k] = obj[k];
    return Object.assign({}, cache);
  }
  function saveSettings(patch) {
    loadSettings();
    for (const k in patch) if (k in DEFAULTS && typeof patch[k] === typeof DEFAULTS[k]) cache[k] = patch[k];
    return setItem(SETTINGS_KEY, JSON.stringify(cache));
  }

  /** 3x pixelated upscale -> PNG blob -> <a download>. Best effort only (R37). */
  function exportPNG() {
    try {
      const cv = S.render.exportCanvas(3);
      if (!cv) return false;
      cv.toBlob((blob) => {
        if (!blob) { S.core.bus.emit('toast', 'Export failed'); return; }
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = 'sandbox.png';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
      }, 'image/png');
      return true;
    } catch (e) { return false; }   // canvas too large for the browser, or export blocked
  }

  return { saveWorld, loadWorld, hasWorld, deleteWorld, saveSettings, loadSettings, exportPNG };
})();
