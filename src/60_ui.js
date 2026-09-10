S.ui = (() => {
  'use strict';
  const { bus, clamp } = S.core;
  const MAT = S.MAT;
  const $ = (id) => document.getElementById(id);
  const desktop = window.matchMedia('(min-width: 900px)');
  const el = {};
  const st = { cat: 'Powders', open: false, hidden: false };
  let toastTimer = 0, statsTimer = 0;

  const swatch = (m) => (m.colors.length > 1 ? `linear-gradient(135deg, ${m.colors.join(',')})` : m.colors[0]);
  const relayout = () => bus.emit('layout');   // main: render.resize() + bus 'resize' (never a refit toast)
  const prefs = (p) => S.storage.saveSettings(p);

  // ---- palette generated from the material table (no per-material markup)
  function buildPalette() {
    const cats = MAT.CATEGORIES.filter((c) => MAT.list.some((m) => m.category === c));
    let tabs = '', opts = '', chips = '', help = '';
    for (const c of cats) {
      tabs += `<button role="tab" data-cat="${c}">${c}</button>`;
      opts += `<option value="${c}">${c}</option>`;
      chips += `<h3 data-cat="${c}">${c}</h3>`;
      for (const m of MAT.list) {
        if (m.category !== c) continue;
        chips += `<button class="chip" role="option" data-id="${m.id}" data-cat="${c}" aria-selected="false" title="${m.desc}">` +
          `<span class="sw" style="background:${swatch(m)}"></span><span class="nm">${m.name}</span></button>`;
        help += `<dt><span class="sw" style="background:${swatch(m)}"></span>${m.name}</dt><dd>${m.desc}</dd>`;
      }
    }
    el.tabs.innerHTML = tabs;
    el.catsel.innerHTML = opts;
    el.chips.innerHTML = chips;
    $('matdesc').innerHTML = help;
    if (!cats.includes(st.cat)) st.cat = cats[0];
  }

  /** Show only the active category's chips, except in the mobile expanded (grouped) view. */
  function applyCat() {
    const grouped = !desktop.matches && st.open;
    for (const n of el.chips.children) n.hidden = !grouped && n.dataset.cat !== st.cat;
    for (const b of el.tabs.children) b.setAttribute('aria-selected', String(b.dataset.cat === st.cat));
    el.catsel.value = st.cat;
  }
  function setCat(c, save) {
    if (c === st.cat) return;
    st.cat = c;
    applyCat();
    if (save) prefs({ category: c });
  }
  function setOpen(b) {
    if (b === st.open) return;
    st.open = b;
    el.drawer.classList.toggle('open', b);
    el.dtoggle.setAttribute('aria-expanded', String(b));
    el.dtoggle.setAttribute('aria-label', b ? 'Collapse palette' : 'Expand palette');
    applyCat();
    relayout();
  }
  function setHidden(b) {
    b = !!b;
    if (b === st.hidden) return;
    st.hidden = b;
    el.app.classList.toggle('uihidden', b);
    el.uibtn.hidden = !b;
    closeMenu();
    prefs({ hidden: b });
    relayout();
  }

  function onMaterial(id) {
    const m = MAT[id];
    if (!m || !m.valid) return;
    for (const n of el.chips.children) if (n.dataset.id) n.setAttribute('aria-selected', String(+n.dataset.id === id));
    el.pill.querySelector('.sw').style.background = swatch(m);
    el.pill.querySelector('.nm').textContent = m.name;
    el.pill.title = `${m.name}: ${m.desc}`;
    if (m.category && MAT.CATEGORIES.includes(m.category)) setCat(m.category, true);
  }
  function onBrush(r) {
    el.slider.value = S.input.sliderFromBrush(r);
    el.bval.value = r;
  }
  function nudgeBrush(dir) {
    const r = S.input.state.brush;
    const step = r < 8 ? 1 : r < 20 ? 2 : 4;
    S.input.setBrush(clamp(r + dir * step, 1, 40));
  }
  function updateUndo() { el.undo.disabled = !S.world.canRestore(); }

  // ---- overflow menu
  function openMenu() {
    el.menu.hidden = false;
    el.menubtn.setAttribute('aria-expanded', 'true');
    updateStats();
    statsTimer = setInterval(updateStats, 1000);
  }
  function closeMenu() {
    if (el.menu.hidden) return;
    el.menu.hidden = true;
    el.menubtn.setAttribute('aria-expanded', 'false');
    clearInterval(statsTimer);
  }
  function updateStats() {
    const w = S.world;
    const fps = S.main.fps > 0 ? Math.round(S.main.fps) : '–';
    el.stats.textContent = `${fps} fps · ${w.countNonEmpty()} cells · ${w.W}×${w.H}`;
  }
  function refreshMenu() {
    el.menu.querySelector('[data-act=autosave]').setAttribute('aria-checked', String(!!S.main.autosave));
    for (const b of el.menu.querySelectorAll('[data-act=speed]')) b.setAttribute('aria-pressed', String(+b.dataset.v === S.main.speed));
  }
  function menuAction(act, v) {
    const stg = S.storage;
    switch (act) {
      case 'save': toast(stg.saveWorld() ? 'Saved' : 'Couldn’t save (storage unavailable)'); break;
      case 'load':
        if (!stg.hasWorld()) { toast('Nothing saved yet'); break; }
        S.world.snapshot(); bus.emit('undo-available');
        toast(stg.loadWorld() ? 'Loaded' : 'Saved world was unreadable and has been removed');
        break;
      case 'fresh': S.main.clear(); stg.deleteWorld(); toast('Started fresh'); break;
      case 'autosave': S.main.setAutosave(!S.main.autosave); refreshMenu(); return;   // keep menu open
      case 'speed': S.main.setSpeed(+v); refreshMenu(); return;
      case 'refit': S.main.refit(); break;
      case 'png': if (!stg.exportPNG()) toast('Export failed'); break;
      case 'help': el.help.hidden = false; S.ui.modal = true; $('helpclose').focus(); break;
    }
    closeMenu();
  }

  // ---- toast (bottom-centre, just above the drawer)
  function toast(msg, opts) {
    clearTimeout(toastTimer);
    el.toastmsg.textContent = msg;
    const act = opts && opts.action;
    el.toastact.hidden = !act;
    if (act) {
      el.toastact.textContent = act;
      el.toastact.onclick = () => { hideToast(); if (opts.onAction) opts.onAction(); };
    }
    el.toast.style.bottom = `${Math.max(12, window.innerHeight - el.host.getBoundingClientRect().bottom + 12)}px`;
    el.toast.hidden = false;
    toastTimer = setTimeout(hideToast, act ? 6000 : 1800);
  }
  function hideToast() { clearTimeout(toastTimer); el.toast.hidden = true; }

  function onEscape() {
    if (!el.help.hidden) closeHelp();
    else if (!el.menu.hidden) closeMenu();
    else if (st.open && !desktop.matches) setOpen(false);
  }

  function closeHelp() {
    if (el.help.hidden) return;
    el.help.hidden = true;
    S.ui.modal = false;
    el.menubtn.focus();          // return focus to where the dialog was opened from
  }

  function init() {
    for (const id of ['app', 'topbar', 'host', 'drawer', 'tabs', 'catsel', 'chips', 'dtoggle', 'pill', 'slider', 'bval',
      'undo', 'menu', 'menubtn', 'stats', 'toast', 'toastmsg', 'toastact', 'help', 'uibtn']) el[id] = $(id);
    const s = S.storage.loadSettings();
    st.cat = s.category;
    buildPalette();
    applyCat();
    refreshMenu();

    // palette: one delegated listener
    el.chips.addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (chip) S.input.setMaterial(+chip.dataset.id);
    });
    el.tabs.addEventListener('click', (e) => { const b = e.target.closest('[data-cat]'); if (b) setCat(b.dataset.cat, true); });
    el.catsel.addEventListener('change', () => setCat(el.catsel.value, true));
    el.dtoggle.addEventListener('click', () => setOpen(!st.open));

    // top bar
    $('hideui').addEventListener('click', () => setHidden(true));
    el.uibtn.addEventListener('click', () => setHidden(false));
    el.pill.addEventListener('click', () => {
      if (desktop.matches) { const c = el.chips.querySelector('[aria-selected="true"]'); if (c) c.scrollIntoView({ block: 'nearest' }); }
      else setOpen(!st.open);
    });
    el.slider.addEventListener('input', () => {
      const r = S.input.brushFromSlider(+el.slider.value);
      if (r === S.input.state.brush) return;
      S.input.setBrush(r);
    });
    $('bminus').addEventListener('click', () => nudgeBrush(-1));
    $('bplus').addEventListener('click', () => nudgeBrush(1));
    $('pause').addEventListener('click', () => S.main.setPaused(!S.main.paused));
    el.undo.addEventListener('click', () => S.main.undo());
    $('clear').addEventListener('click', () => S.main.clear());
    el.menubtn.addEventListener('click', () => (el.menu.hidden ? openMenu() : closeMenu()));
    el.menu.addEventListener('click', (e) => { const b = e.target.closest('[data-act]'); if (b) menuAction(b.dataset.act, b.dataset.v); });
    document.addEventListener('pointerdown', (e) => {
      if (!el.menu.hidden && !el.menu.contains(e.target) && !el.menubtn.contains(e.target)) closeMenu();
    });
    $('helpclose').addEventListener('click', closeHelp);
    el.help.addEventListener('click', (e) => { if (e.target === el.help) closeHelp(); });
    desktop.addEventListener('change', () => { applyCat(); relayout(); });

    // bus
    bus.on('material', onMaterial);
    bus.on('brush', onBrush);
    bus.on('pause', (b) => {
      el.app.classList.toggle('paused', b);
      $('pause').setAttribute('aria-label', b ? 'Resume (Space)' : 'Pause (Space)');
    });
    bus.on('speed', refreshMenu);
    bus.on('uihidden-toggle', () => setHidden(!st.hidden));
    bus.on('undo-available', () => { el.undo.disabled = false; });
    bus.on('undo', updateUndo);
    bus.on('resize', updateUndo);
    bus.on('toast', toast);
    bus.on('escape', onEscape);

    onMaterial(S.input.state.material);
    onBrush(S.input.state.brush);
    updateUndo();
  }

  return { init, toast, setHidden, modal: false };
})();
