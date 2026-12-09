/* Пространство — бесконечный холст для контента.
   Без библиотек: камера, блоки, связи, автосохранение в IndexedDB. */
(function () {
  'use strict';

  /* ============================ состояние ============================ */

  const state = {
    nodes: [],
    edges: [],
    cam: { x: 0, y: 0, z: 1 },
    sel: null,        // основной выбранный блок
    selIds: [],       // все выбранные блоки
    selEdge: null,    // выбранная связь
    mode: 'select',   // select | link | draw
    linkFrom: null,   // от какого блока тянем связь
    draws: [],        // рисунки: линии, пунктиры, стрелки
    selDraw: null,    // выбранный рисунок
    drawStyle: { mode: 'line', color: '#e5484d', width: 3 },
  };

  const mediaURLs = new Map();  // mediaId -> blob url
  const nodeEls = new Map();    // nodeId -> element

  let db = null;
  let persistOK = true;   // false, если браузер не даёт хранилище (file://)
  let gesture = null;
  let saveTimer = null;
  let rafEdges = null;

  const viewport = document.getElementById('viewport');
  const stage = document.getElementById('stage');
  const nodesLayer = document.getElementById('nodes');
  const edgeLayer = document.getElementById('edgeLayer');
  const ghost = document.getElementById('ghost');
  const emptyEl = document.getElementById('empty');
  const dropEl = document.getElementById('drop');
  const statusEl = document.getElementById('status');
  const zoomLabel = document.getElementById('zoomLabel');
  const bgGrid = document.getElementById('bgGrid');
  const fileInput = document.getElementById('file');
  const drawGroup = document.getElementById('drawGroup');
  const drawPanel = document.getElementById('drawPanel');
  const themeBtn = document.getElementById('theme');
  const widthRange = document.getElementById('widthRange');
  const widthValue = document.getElementById('widthValue');
  const colorInput = document.getElementById('colorInput');
  const brushRing = document.getElementById('brushRing');
  const marqueeBox = document.getElementById('marquee');

  const MIN_W = 90;
  const MIN_H = 70;

  const CONFIG = window.SPACE_CONFIG || {};
  const API = String(CONFIG.api || '').replace(/\/$/, '');
  let boardId = new URLSearchParams(location.search).get('b') || '';

  /* ============================ утилиты ============================== */

  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-3);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  function flash(text) {
    statusEl.textContent = text;
    clearTimeout(flash._t);
    flash._t = setTimeout(() => { statusEl.textContent = ''; }, 1600);
  }

  /* ============================== база =============================== */

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('space-cache', 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('media')) d.createObjectStore('media');
        if (!d.objectStoreNames.contains('state')) d.createObjectStore('state');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function idb(store, mode, fn) {
    return new Promise((resolve, reject) => {
      if (!db) return reject(new Error('no db'));
      const tx = db.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function ensureBoard() {
    if (!API || boardId) return boardId;
    const r = await fetch(API + '/api/boards', { method: 'POST' });
    if (!r.ok) throw new Error('board');
    const data = await r.json();
    boardId = data.id;
    const url = new URL(location.href);
    url.searchParams.set('b', boardId);
    history.replaceState(null, '', url);
    return boardId;
  }

  async function putMedia(id, blob) {
    if (API) {
      await ensureBoard();
      const r = await fetch(`${API}/api/boards/${boardId}/media?mid=${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'content-type': blob.type || 'application/octet-stream' },
        body: blob,
      });
      if (!r.ok) throw new Error('upload');
      return;
    }
    try {
      await idb('media', 'readwrite', s => s.put(blob, id));
    } catch (err) {
      persistOK = false;
      noteNoStorage();
    }
  }
  const getMedia = id => idb('media', 'readonly', s => s.get(id));

  function serialize() {
    return {
      cam: state.cam,
      nodes: state.nodes.map(n => ({
        id: n.id, type: n.type, x: n.x, y: n.y, w: n.w, h: n.h,
        text: n.text || '', name: n.name || '', mediaId: n.mediaId || null,
      })),
      edges: state.edges.map(e => ({ id: e.id, from: e.from, to: e.to })),
      draws: state.draws.map(d => ({
        id: d.id, mode: d.mode, color: d.color, width: d.width,
        points: d.points.map(p => ({ x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 })),
      })),
    };
  }

  function noteNoStorage() {
    statusEl.textContent = 'сохранение недоступно: откройте через сервер';
    statusEl.style.color = '#c9a7a7';
  }

  async function saveNow() {
    if (API) {
      await ensureBoard();
      const r = await fetch(`${API}/api/boards/${boardId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ doc: serialize() }),
      });
      if (!r.ok) throw new Error('save');
      flash('сохранено');
      return;
    }
    await idb('state', 'readwrite', s => s.put(serialize(), 'board'));
    flash('сохранено');
  }

  function scheduleSave() {
    if (!API && !persistOK) { noteNoStorage(); return; }
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      try {
        await saveNow();
      } catch (err) {
        flash(API ? 'сервер не отвечает' : 'не удалось сохранить');
      }
    }, 500);
  }

  /* ============================== камера ============================= */

  function applyCam() {
    stage.style.transform = `translate(${state.cam.x}px,${state.cam.y}px) scale(${state.cam.z})`;
    const z = state.cam.z;
    bgGrid.style.backgroundSize = `${32 * z}px ${32 * z}px`;
    bgGrid.style.backgroundPosition = `${state.cam.x}px ${state.cam.y}px`;
    zoomLabel.textContent = Math.round(z * 100) + '%';
    if (typeof syncBrushRingSize === 'function') syncBrushRingSize();
  }

  function toWorld(clientX, clientY) {
    return {
      x: (clientX - state.cam.x) / state.cam.z,
      y: (clientY - state.cam.y) / state.cam.z,
    };
  }

  function zoomAt(clientX, clientY, factor) {
    const before = toWorld(clientX, clientY);
    state.cam.z = clamp(state.cam.z * factor, 0.12, 3.5);
    const after = toWorld(clientX, clientY);
    state.cam.x += (after.x - before.x) * state.cam.z;
    state.cam.y += (after.y - before.y) * state.cam.z;
    applyCam();
  }

  function centerOfView() {
    return toWorld(window.innerWidth / 2, window.innerHeight / 2);
  }

  function fitAll() {
    if (!state.nodes.length) {
      state.cam = { x: 0, y: 0, z: 1 };
      applyCam();
      return;
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of state.nodes) {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + n.w);
      maxY = Math.max(maxY, n.y + n.h);
    }
    for (const d of state.draws) {
      for (const p of d.points) {
        minX = Math.min(minX, p.x);
        minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x);
        maxY = Math.max(maxY, p.y);
      }
    }
    const padX = Math.min(120, window.innerWidth * 0.1);
    const padY = Math.min(140, window.innerHeight * 0.16);
    const vw = window.innerWidth - padX * 2;
    const vh = window.innerHeight - padY * 2;
    const z = clamp(Math.min(vw / (maxX - minX), vh / (maxY - minY)), 0.12, 2);
    state.cam.z = z;
    state.cam.x = (window.innerWidth - (maxX - minX) * z) / 2 - minX * z;
    state.cam.y = (window.innerHeight - (maxY - minY) * z) / 2 - minY * z + 18;
    applyCam();
    scheduleSave();
  }

  /* ============================== блоки ============================== */

  function createNode(data) {
    const node = {
      id: data.id || uid(),
      type: data.type || 'text',
      x: data.x ?? 0,
      y: data.y ?? 0,
      w: data.w ?? 260,
      h: data.h ?? 120,
      text: data.text || '',
      name: data.name || '',
      mediaId: data.mediaId || null,
    };
    state.nodes.push(node);
    buildNode(node);
    updateEmpty();
    return node;
  }

  function buildNode(node) {
    const el = document.createElement('div');
    el.className = 'node node-' + node.type;
    el.dataset.id = node.id;

    if (node.type === 'image' || node.type === 'video') {
      const wrap = document.createElement('div');
      wrap.className = 'node-media';
      const url = mediaURLs.get(node.mediaId);
      if (node.type === 'image') {
        const img = document.createElement('img');
        img.alt = node.name || '';
        img.draggable = false;
        if (url) img.src = url;
        wrap.appendChild(img);
      } else {
        const video = document.createElement('video');
        video.src = url || '';
        video.preload = 'metadata';
        video.playsInline = true;
        video.loop = true;
        wrap.appendChild(video);

        const play = document.createElement('button');
        play.className = 'node-play';
        play.type = 'button';
        play.setAttribute('aria-label', 'Смотреть');
        play.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>';
        play.addEventListener('click', ev => {
          ev.stopPropagation();
          if (video.paused) { video.play(); play.classList.add('is-playing'); }
          else { video.pause(); play.classList.remove('is-playing'); }
        });
        wrap.appendChild(play);
      }
      const cap = document.createElement('div');
      cap.className = 'node-caption';
      cap.textContent = node.name || (node.type === 'image' ? 'фото' : 'видео');
      wrap.appendChild(cap);
      el.appendChild(wrap);
    } else {
      const text = document.createElement('div');
      text.className = 'node-text';
      text.textContent = node.text;
      text.dataset.placeholder = 'текст';
      text.title = 'двойной клик — изменить текст';
      if (!node.text) text.classList.add('is-empty');
      el.appendChild(text);
    }

    for (const pos of ['nw', 'ne', 'sw', 'se']) {
      const h = document.createElement('div');
      h.className = 'handle ' + pos;
      h.dataset.handle = pos;
      el.appendChild(h);
    }

    const port = document.createElement('div');
    port.className = 'port';
    port.dataset.port = 'out';
    el.appendChild(port);

    nodesLayer.appendChild(el);
    nodeEls.set(node.id, el);
    node.el = el;
    paintNode(node);
    bindNode(node);
  }

  function paintNode(node) {
    const el = node.el;
    el.style.transform = `translate(${node.x}px,${node.y}px)`;
    el.style.width = node.w + 'px';
    el.style.height = node.h + 'px';
  }

  function nodeById(id) {
    return state.nodes.find(n => n.id === id) || null;
  }

  function bringToFront(node) {
    nodesLayer.appendChild(node.el);
    const i = state.nodes.indexOf(node);
    if (i >= 0) {
      state.nodes.splice(i, 1);
      state.nodes.push(node);
    }
  }

  function updateEmpty() {
    emptyEl.classList.toggle('is-hidden', state.nodes.length > 0 || state.draws.length > 0);
  }

  function bindNode(node) {
    const el = node.el;

    el.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const text = el.querySelector('.node-text');
      if (text && text.isContentEditable) return;        // идёт правка текста

      // двойной клик по тексту: считаем сами, потому что bringToFront
      // переставляет узел в DOM и нативный dblclick не срабатывает
      const doubleClick = node._tap
        && performance.now() - node._tap.t < 350
        && Math.hypot(e.clientX - node._tap.x, e.clientY - node._tap.y) < 9;
      node._tap = doubleClick ? null : { t: performance.now(), x: e.clientX, y: e.clientY };

      const emptyText = node.type === 'text' && !(node.text || '').trim();
      if ((doubleClick || emptyText) && node.type === 'text'
        && !e.target.dataset.handle && !e.target.dataset.port) {
        e.stopPropagation();
        editText(node, e.clientX, e.clientY);
        return;
      }

      e.stopPropagation();

      if (state.mode === 'link') {
        pickForLink(node);
        return;
      }

      if (e.target.dataset.port) {
        startLink(node, e);
        return;
      }
      if (e.target.dataset.handle) {
        if (state.selIds.length > 1) return;
        startResize(node, e, e.target.dataset.handle);
        return;
      }

      const additive = e.shiftKey || e.metaKey || e.ctrlKey;
      if (additive) {
        select(node, true);
        return;
      }

      if (!state.selIds.includes(node.id)) select(node);
      bringToFront(node);
      startDrag(node, e);
    });

  }

  /* ============================ выделение ============================ */

  function applySelection() {
    const ids = state.selIds;
    for (const [id, el] of nodeEls) el.classList.toggle('is-sel', ids.includes(id));
    nodesLayer.classList.toggle('is-multi', ids.length > 1);
  }

  function selectedNodes() {
    return state.selIds.map(nodeById).filter(Boolean);
  }

  function select(node, additive) {
    state.selEdge = null;
    state.selDraw = null;
    renderDraws();

    if (additive && node) {
      if (state.selIds.includes(node.id)) {
        state.selIds = state.selIds.filter(id => id !== node.id);
        state.sel = state.selIds.length ? nodeById(state.selIds[state.selIds.length - 1]) : null;
      } else {
        state.selIds.push(node.id);
        state.sel = node;
      }
    } else {
      state.selIds = node ? [node.id] : [];
      state.sel = node || null;
    }

    applySelection();
    renderEdges();
  }

  function selectAllNodes() {
    state.selEdge = null;
    state.selDraw = null;
    state.selIds = state.nodes.map(n => n.id);
    state.sel = state.nodes.length ? state.nodes[state.nodes.length - 1] : null;
    renderDraws();
    applySelection();
    renderEdges();
    flash(state.selIds.length ? `выбрано: ${state.selIds.length}` : '');
  }

  function deselect() {
    state.sel = null;
    state.selIds = [];
    state.selEdge = null;
    state.selDraw = null;
    renderDraws();
    applySelection();
    renderEdges();
  }

  /* ============================== тексты ============================= */

  function editText(node, clickX, clickY) {
    const text = node.el.querySelector('.node-text');
    if (!text) return;
    select(node);
    text.contentEditable = 'true';
    text.classList.remove('is-empty');
    text.focus();

    const sel = window.getSelection();
    let placed = false;

    // ставим каретку туда, где кликнули; иначе выделяем всё
    if (clickX != null && document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(clickX, clickY);
      if (r && text.contains(r.startContainer)) {
        sel.removeAllRanges();
        sel.addRange(r);
        placed = true;
      }
    }
    if (!placed) {
      const range = document.createRange();
      range.selectNodeContents(text);
      sel.removeAllRanges();
      sel.addRange(range);
    }

    const onInput = () => {
      node.text = text.textContent;
      if (!node.text) text.classList.add('is-empty');
      autoHeight(node);
      scheduleEdges();
    };
    const onBlur = () => {
      text.contentEditable = 'false';
      node.text = text.textContent.trim();
      text.textContent = node.text;
      if (!node.text) text.classList.add('is-empty');
      autoHeight(node);
      text.removeEventListener('input', onInput);
      text.removeEventListener('blur', onBlur);
      scheduleSave();
    };
    text.addEventListener('input', onInput);
    text.addEventListener('blur', onBlur);
    text.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); text.blur(); }
    });
  }

  function autoHeight(node) {
    const text = node.el.querySelector('.node-text');
    if (!text) return;
    const need = text.scrollHeight;
    if (need > node.h - 2) {
      node.h = Math.min(need + 2, 4000);
      paintNode(node);
    }
  }

  /* ============================== жесты ============================== */

  function startDrag(node, e) {
    const items = selectedNodes().map(n => ({ node: n, x: n.x, y: n.y }));
    if (!items.length) items.push({ node, x: node.x, y: node.y });

    gesture = {
      type: 'drag',
      node,
      items,
      startX: e.clientX,
      startY: e.clientY,
      nx: node.x,
      ny: node.y,
      moved: false,
    };
    node.el.classList.add('is-drag');
    window.addEventListener('pointermove', onGestureMove);
    window.addEventListener('pointerup', onGestureUp, { once: true });
  }

  function startResize(node, e, corner) {
    gesture = {
      type: 'resize',
      node,
      corner,
      startX: e.clientX,
      startY: e.clientY,
      w: node.w,
      h: node.h,
      nx: node.x,
      ny: node.y,
      ratio: node.w / node.h,
    };
    window.addEventListener('pointermove', onGestureMove);
    window.addEventListener('pointerup', onGestureUp, { once: true });
  }

  function startPan(e) {
    gesture = { type: 'pan', startX: e.clientX, startY: e.clientY, cx: state.cam.x, cy: state.cam.y };
    viewport.classList.add('is-panning');
    window.addEventListener('pointermove', onGestureMove);
    window.addEventListener('pointerup', onGestureUp, { once: true });
  }

  function startLink(node, e) {
    gesture = { type: 'link', from: node, to: null };
    state.linkFrom = node;
    ghost.style.display = '';
    updateGhost(e.clientX, e.clientY);
    window.addEventListener('pointermove', onGestureMove);
    window.addEventListener('pointerup', onGestureUp, { once: true });
  }

  function onGestureMove(e) {
    if (!gesture) return;

    if (gesture.type === 'pan') {
      state.cam.x = gesture.cx + (e.clientX - gesture.startX);
      state.cam.y = gesture.cy + (e.clientY - gesture.startY);
      applyCam();
      return;
    }

    if (gesture.type === 'drag') {
      const dx = (e.clientX - gesture.startX) / state.cam.z;
      const dy = (e.clientY - gesture.startY) / state.cam.z;
      for (const it of gesture.items) {
        it.node.x = it.x + dx;
        it.node.y = it.y + dy;
        paintNode(it.node);
      }
      gesture.moved = gesture.moved || Math.abs(dx) + Math.abs(dy) > 2;
      scheduleEdges();
      return;
    }

    if (gesture.type === 'marquee') {
      drawMarquee(e);
      return;
    }

    if (gesture.type === 'resize') {
      const dx = (e.clientX - gesture.startX) / state.cam.z;
      const dy = (e.clientY - gesture.startY) / state.cam.z;
      const n = gesture.node;
      const c = gesture.corner;
      let w = gesture.w + (c.includes('e') ? dx : -dx);
      let h = gesture.h + (c.includes('s') ? dy : -dy);

      if (e.shiftKey && n.type !== 'text') {
        h = Math.max(MIN_H, w / gesture.ratio);
      }
      n.w = Math.max(MIN_W, w);
      n.h = Math.max(MIN_H, h);
      if (c.includes('w')) n.x = gesture.nx + (gesture.w - n.w);
      if (c.includes('n')) n.y = gesture.ny + (gesture.h - n.h);
      paintNode(n);
      scheduleEdges();
      return;
    }

    if (gesture.type === 'marquee') {
      finishMarquee();
      gesture = null;
      renderEdges();
      return;
    }

    if (gesture.type === 'erase') {
      const p = toWorld(e.clientX, e.clientY);
      const dx = p.x - gesture.last.x;
      const dy = p.y - gesture.last.y;
      const d = Math.hypot(dx, dy);
      if (d * state.cam.z < 1) return;

      // проходим путь с шагом в полрадиуса, иначе быстрый мазок проскакивает линию
      const steps = Math.max(1, Math.ceil(d / (eraserRadius() * 0.5)));
      let changed = false;
      for (let i = 1; i <= steps; i++) {
        if (eraseAt({ x: gesture.last.x + (dx * i) / steps, y: gesture.last.y + (dy * i) / steps }, true)) changed = true;
      }
      gesture.last = p;

      if (changed) {
        gesture.did = true;
        renderDraws();
        updateEmpty();
      }
      return;
    }

    if (gesture.type === 'draw') {
      const st = gesture.stroke;
      const p = toWorld(e.clientX, e.clientY);

      // мелкое дрожание мыши не считается движением и не сбрасывает паузу
      const shift = Math.hypot(p.x - gesture.holdX, p.y - gesture.holdY) * state.cam.z;
      if (shift > 3) {
        gesture.holdX = p.x;
        gesture.holdY = p.y;
        if (gesture.snapTimer) { clearTimeout(gesture.snapTimer); gesture.snapTimer = null; }
      }

      if (st.mode === 'arrow' || st.straight) {
        st.points = [st.points[0], p];
      } else {
        const last = st.points[st.points.length - 1];
        if (Math.hypot(p.x - last.x, p.y - last.y) * state.cam.z < 1.6) {
          armStraighten(st);
          return;
        }
        st.points.push(p);
      }
      armStraighten(st);
      scheduleDraws();
      return;
    }

    if (gesture.type === 'link') {
      updateGhost(e.clientX, e.clientY);
      const over = document.elementFromPoint(e.clientX, e.clientY);
      const target = over && over.closest('.node');
      for (const el of nodeEls.values()) el.classList.remove('is-target');
      gesture.to = null;
      if (target && target !== gesture.from.el) {
        target.classList.add('is-target');
        gesture.to = nodeById(target.dataset.id);
      }
    }
  }

  function onGestureUp(e) {
    if (!gesture) return;
    window.removeEventListener('pointermove', onGestureMove);
    viewport.classList.remove('is-panning');
    ghost.style.display = 'none';
    for (const el of nodeEls.values()) el.classList.remove('is-target', 'is-drag');

    if (gesture.type === 'link') {
      if (gesture.to) connect(gesture.from, gesture.to);
      state.linkFrom = null;
      if (state.mode === 'link') setMode('select');
    }

    if (gesture.type === 'draw') {
      if (gesture.snapTimer) { clearTimeout(gesture.snapTimer); gesture.snapTimer = null; }
      const st = gesture.stroke;

      // конец штриха ставим точно по точке отпускания, а не по последнему move
      if (e && typeof e.clientX === 'number') {
        const end = toWorld(e.clientX, e.clientY);
        const last = st.points[st.points.length - 1];
        if (last && Math.hypot(end.x - last.x, end.y - last.y) * state.cam.z > 1.2) {
          if (st.mode === 'arrow' || st.straight) st.points = [st.points[0], end];
          else st.points.push(end);
        }
      }

      if (st.mode === 'arrow') {
        const a = st.points[0], b = st.points[st.points.length - 1];
        if (Math.hypot(a.x - b.x, a.y - b.y) < 3) {
          state.draws = state.draws.filter(d => d.id !== st.id);
          state.selDraw = null;
        }
      }
      renderDraws();
      updateEmpty();
      scheduleSave();
    }

    if (gesture.type === 'marquee') {
      finishMarquee();
      gesture = null;
      renderEdges();
      return;
    }

    if (gesture.type === 'erase') {
      if (!gesture.did) drawHistory.pop();
      renderDraws();
      updateEmpty();
      scheduleSave();
    }

    if (gesture.type === 'drag' && gesture.moved) scheduleSave();
    if (gesture.type === 'resize') scheduleSave();
    if (gesture.type === 'pan') scheduleSave();

    gesture = null;
    renderEdges();
  }

  function updateGhost(cx, cy) {
    const from = gesture.from;
    const a = { x: from.x + from.w, y: from.y + from.h / 2 };
    const b = toWorld(cx, cy);
    ghost.setAttribute('d', curve(a, b));
  }

  /* ============================== связи ============================== */

  function curve(a, b, vertical) {
    if (vertical) {
      const dy = Math.max(40, Math.abs(b.y - a.y) * 0.45);
      const dir = b.y >= a.y ? 1 : -1;
      return `M${a.x},${a.y} C${a.x},${a.y + dy * dir} ${b.x},${b.y - dy * dir} ${b.x},${b.y}`;
    }
    const dx = Math.max(40, Math.abs(b.x - a.x) * 0.45);
    const dir = b.x >= a.x ? 1 : -1;
    return `M${a.x},${a.y} C${a.x + dx * dir},${a.y} ${b.x - dx * dir},${b.y} ${b.x},${b.y}`;
  }

  // откуда и куда рисовать линию: сбоку, если блоки разнесены, иначе сверху/снизу
  function anchors(from, to) {
    const cy = n => n.y + n.h / 2;
    const cx = n => n.x + n.w / 2;
    if (to.x >= from.x + from.w) {
      return [{ x: from.x + from.w, y: cy(from) }, { x: to.x, y: cy(to) }, false];
    }
    if (to.x + to.w <= from.x) {
      return [{ x: from.x, y: cy(from) }, { x: to.x + to.w, y: cy(to) }, false];
    }
    const down = to.y >= from.y;
    return [
      { x: cx(from), y: from.y + (down ? from.h : 0) },
      { x: cx(to), y: to.y + (down ? 0 : to.h) },
      true,
    ];
  }

  function connect(from, to) {
    if (!from || !to || from.id === to.id) return;
    const exists = state.edges.some(e =>
      (e.from === from.id && e.to === to.id) || (e.from === to.id && e.to === from.id));
    if (exists) { flash('уже связано'); return; }
    state.edges.push({ id: uid(), from: from.id, to: to.id });
    renderEdges();
    scheduleSave();
    flash('связано');
  }

  function scheduleEdges() {
    if (rafEdges) return;
    rafEdges = requestAnimationFrame(() => {
      rafEdges = null;
      renderEdges();
    });
  }

  function renderEdges() {
    edgeLayer.innerHTML = '';
    for (const edge of state.edges) {
      const from = nodeById(edge.from);
      const to = nodeById(edge.to);
      if (!from || !to) continue;

      const [a, b, vertical] = anchors(from, to);
      const d = curve(a, b, vertical);

      const wrap = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      wrap.setAttribute('class', 'edge-wrap');

      const hit = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      hit.setAttribute('d', d);
      hit.setAttribute('class', 'edge-hit');
      hit.addEventListener('pointerdown', ev => {
        ev.stopPropagation();
        selectEdge(edge);
      });

      const line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      line.setAttribute('d', d);
      line.setAttribute('class', 'edge' + (state.selEdge === edge.id ? ' is-sel' : ''));

      wrap.appendChild(line);
      edgeLayer.appendChild(wrap);
    }
    state.edges = state.edges.filter(e => nodeById(e.from) && nodeById(e.to));
  }

  function selectEdge(edge) {
    state.sel = null;
    state.selIds = [];
    state.selDraw = null;
    state.selEdge = edge.id;
    applySelection();
    renderDraws();
    renderEdges();
  }

  /* ============================ удаление ============================= */

  function removeSelected() {
    if (state.selDraw) {
      pushSnapshot();
      state.draws = state.draws.filter(d => d.id !== state.selDraw);
      state.selDraw = null;
      renderDraws();
      scheduleSave();
      return;
    }
    if (state.selEdge) {
      state.edges = state.edges.filter(e => e.id !== state.selEdge);
      state.selEdge = null;
      renderEdges();
      scheduleSave();
      return;
    }
    const nodes = selectedNodes();
    if (!nodes.length) return;
    const ids = new Set(nodes.map(n => n.id));
    state.nodes = state.nodes.filter(n => !ids.has(n.id));
    state.edges = state.edges.filter(e => !ids.has(e.from) && !ids.has(e.to));
    for (const id of ids) {
      const el = nodeEls.get(id);
      if (el) el.remove();
      nodeEls.delete(id);
    }
    state.sel = null;
    state.selIds = [];
    applySelection();
    renderEdges();
    updateEmpty();
    scheduleSave();
    if (ids.size > 1) flash(`удалено: ${ids.size}`);
  }

  function duplicateSelected() {
    const nodes = selectedNodes();
    if (!nodes.length) return;

    const copies = nodes.map(n => createNode({
      type: n.type, x: n.x + 28, y: n.y + 28, w: n.w, h: n.h,
      text: n.text, name: n.name, mediaId: n.mediaId,
    }));

    state.selIds = copies.map(n => n.id);
    state.sel = copies[copies.length - 1];
    applySelection();
    renderEdges();
    scheduleSave();
    if (copies.length > 1) flash(`скопировано: ${copies.length}`);
  }

  /* ============================ добавление ============================ */

  function addText(point, text = '') {
    const node = createNode({
      type: 'text',
      x: point.x, y: point.y,
      w: 280, h: 132,
      text,
    });
    select(node);
    scheduleSave();
    if (!text) setTimeout(() => editText(node), 30);
    return node;
  }

  async function addMediaFile(file, point, index = 0) {
    const isVideo = file.type.startsWith('video');
    const isImage = file.type.startsWith('image');
    if (!isVideo && !isImage) return null;

    const mediaId = uid();
    const url = URL.createObjectURL(file);
    mediaURLs.set(mediaId, url);

    const size = await measure(url, isVideo);
    const maxW = 420;
    const scale = Math.min(1, maxW / size.w, 360 / size.h);
    const w = Math.round(size.w * scale);
    const h = Math.round(size.h * scale);

    const node = createNode({
      type: isVideo ? 'video' : 'image',
      x: point.x + index * 34,
      y: point.y + index * 34,
      w, h,
      name: file.name,
      mediaId,
    });
    select(node);

    // файл кладём в хранилище фоном: блок появляется сразу, не ждёт записи
    putMedia(mediaId, file).then(() => scheduleSave()).catch(() => scheduleSave());
    return node;
  }

  function measure(url, isVideo) {
    return new Promise(resolve => {
      if (isVideo) {
        const v = document.createElement('video');
        v.preload = 'metadata';
        v.onloadedmetadata = () => resolve({ w: v.videoWidth || 320, h: v.videoHeight || 180 });
        v.onerror = () => resolve({ w: 320, h: 180 });
        v.src = url;
      } else {
        const img = new Image();
        img.onload = () => resolve({ w: img.naturalWidth || 320, h: img.naturalHeight || 240 });
        img.onerror = () => resolve({ w: 320, h: 240 });
        img.src = url;
      }
    });
  }

  async function addFiles(files, point) {
    const list = Array.from(files).filter(f =>
      f.type.startsWith('image') || f.type.startsWith('video'));
    if (!list.length) { flash('только фото и видео'); return; }
    const p = point || centerOfView();
    for (let i = 0; i < list.length; i++) await addMediaFile(list[i], p, i);
    flash(list.length > 1 ? `добавлено: ${list.length}` : 'добавлено');
  }


  /* ============================= рисунки ============================= */

  let rafDraws = null;
  const drawHistory = [];

  // снимок рисунков перед изменением: так отмена возвращает и стёртые куски
  function pushSnapshot() {
    drawHistory.push(JSON.parse(JSON.stringify(state.draws)));
    if (drawHistory.length > 60) drawHistory.shift();
  }

  function undoDraw() {
    const before = drawHistory.pop();
    if (!before) return false;
    state.draws = before;
    state.selDraw = null;
    renderDraws();
    updateEmpty();
    scheduleSave();
    return true;
  }

  function eraserRadius() {
    return 6 + state.drawStyle.width * 1.8;
  }

  // стирание: свободный штрих режется на куски, стрелка исчезает целиком
  function eraseAt(p, silent) {
    const R = eraserRadius();
    const next = [];
    let changed = false;

    for (const st of state.draws) {
      if (st.mode === 'arrow') {
        const a = st.points[0];
        const b = st.points[st.points.length - 1];
        if (distToSegment(p, a, b) <= R + st.width / 2) { changed = true; continue; }
        next.push(st);
        continue;
      }

      const runs = [];
      let cur = [];
      let hit = false;

      for (const q of st.points) {
        if (Math.hypot(q.x - p.x, q.y - p.y) <= R) {
          hit = true;
          if (cur.length >= 2) runs.push(cur);
          cur = [];
        } else {
          cur.push(q);
        }
      }
      if (cur.length >= 2) runs.push(cur);

      if (!hit) { next.push(st); continue; }
      changed = true;
      for (const run of runs) {
        next.push({ id: uid(), mode: st.mode, color: st.color, width: st.width, points: run });
      }
    }

    if (changed) {
      state.draws = next;
      state.selDraw = null;
      if (!silent) {
        renderDraws();
        updateEmpty();
      }
    }
    return changed;
  }

  function scheduleDraws() {
    if (rafDraws) return;
    rafDraws = requestAnimationFrame(() => {
      rafDraws = null;
      renderDraws();
    });
  }

  function strokePath(points) {
    if (!points.length) return '';
    if (points.length === 1) {
      const p = points[0];
      return `M${p.x},${p.y} l0.01,0`;
    }
    let d = `M${points[0].x},${points[0].y}`;
    for (let i = 1; i < points.length - 1; i++) {
      const mx = (points[i].x + points[i + 1].x) / 2;
      const my = (points[i].y + points[i + 1].y) / 2;
      d += ` Q${points[i].x},${points[i].y} ${mx},${my}`;
    }
    const last = points[points.length - 1];
    d += ` L${last.x},${last.y}`;
    return d;
  }

  function renderDraws() {
    if (!drawGroup) return;
    const NS = 'http://www.w3.org/2000/svg';
    drawGroup.innerHTML = '';

    for (const st of state.draws) {
      const pts = st.points;
      if (!pts.length) continue;

      const wrap = document.createElementNS(NS, 'g');
      wrap.setAttribute('class', 'stroke-wrap');

      let d;
      let head = null;
      if (st.mode === 'arrow') {
        const a = pts[0], b = pts[pts.length - 1];
        if (a.x === b.x && a.y === b.y) continue;

        const w = Math.max(1, st.width);
        const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        const ux = (b.x - a.x) / len;
        const uy = (b.y - a.y) / len;

        // голова: острие ровно в конце, основание ближе к началу
        const headLen = Math.min(12 + w * 3.2, len * 0.8);
        const halfW = Math.min(5 + w * 1.05, headLen * 0.7);
        const bx = b.x - ux * headLen;
        const by = b.y - uy * headLen;
        const nx = -uy, ny = ux; // нормаль

        // штрих уходит под головку, чтобы её острие осталось острым
        d = `M${a.x},${a.y} L${b.x - ux * headLen * 0.9},${b.y - uy * headLen * 0.9}`;
        head = `M${b.x},${b.y} L${bx + nx * halfW},${by + ny * halfW} L${bx - nx * halfW},${by - ny * halfW} Z`;
      } else {
        d = strokePath(pts);
      }

      const line = document.createElementNS(NS, 'path');
      line.setAttribute('d', d);
      line.setAttribute('class', 'stroke' + (state.selDraw === st.id ? ' is-sel' : ''));
      line.setAttribute('stroke', st.color);
      line.setAttribute('stroke-width', st.width);
      line.setAttribute('stroke-linecap', st.mode === 'arrow' ? 'butt' : 'round');
      line.setAttribute('stroke-linejoin', 'round');
      line.setAttribute('fill', 'none');
      if (st.mode === 'dash') {
        line.setAttribute('stroke-dasharray', `${Math.max(6, st.width * 2.6)} ${Math.max(5, st.width * 2.2)}`);
      }
      wrap.appendChild(line);

      if (head) {
        const tip = document.createElementNS(NS, 'path');
        tip.setAttribute('d', head);
        tip.setAttribute('fill', st.color);
        tip.setAttribute('class', 'stroke-head' + (state.selDraw === st.id ? ' is-sel' : ''));
        wrap.appendChild(tip);
      }

      drawGroup.appendChild(wrap);
    }
  }

  function selectStroke(st) {
    state.sel = null;
    state.selIds = [];
    state.selEdge = null;
    state.selDraw = st.id;
    applySelection();
    renderEdges();
    renderDraws();
  }

  // ближайший рисунок под курсором (в мировых координатах)
  function strokeAt(p) {
    const tolBase = 8 / state.cam.z;
    for (let i = state.draws.length - 1; i >= 0; i--) {
      const st = state.draws[i];
      const tol = (st.mode === 'arrow' ? Math.max(st.width * 1.2, 9) : st.width / 2) + tolBase;
      const pts = st.points;
      if (pts.length === 1) {
        if (Math.hypot(p.x - pts[0].x, p.y - pts[0].y) <= tol + 2) return st;
        continue;
      }
      for (let k = 0; k < pts.length - 1; k++) {
        if (distToSegment(p, pts[k], pts[k + 1]) <= tol) return st;
      }
    }
    return null;
  }

  function distToSegment(p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = dx * dx + dy * dy;
    let t = len ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / len : 0;
    t = clamp(t, 0, 1);
    return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
  }

  // кружок под курсором: показывает толщину кисти или размер ластика
  function updateBrushRing(e) {
    if (!brushRing) return;
    if (state.mode !== 'draw' || e.pointerType === 'touch') {
      brushRing.hidden = true;
      return;
    }
    const over = e.target.closest && e.target.closest('.bar, .drawer, .hint, .empty');
    if (over) { brushRing.hidden = true; return; }

    const erase = state.drawStyle.mode === 'erase';
    const d = erase
      ? eraserRadius() * 2 * state.cam.z
      : Math.max(9, state.drawStyle.width * state.cam.z);

    brushRing.hidden = false;
    brushRing.classList.toggle('is-eraser', erase);
    brushRing.style.width = d + 'px';
    brushRing.style.height = d + 'px';
    brushRing.style.left = e.clientX + 'px';
    brushRing.style.top = e.clientY + 'px';
  }

  function startErase(e) {
    pushSnapshot();
    const p = toWorld(e.clientX, e.clientY);
    gesture = { type: 'erase', last: p, did: eraseAt(p) };
    window.addEventListener('pointermove', onGestureMove);
    window.addEventListener('pointerup', onGestureUp, { once: true });
  }

  function startStroke(e) {
    if (state.drawStyle.mode === 'erase') { startErase(e); return; }
    pushSnapshot();
    const p = toWorld(e.clientX, e.clientY);
    const st = {
      id: uid(),
      mode: state.drawStyle.mode,
      color: state.drawStyle.color,
      width: state.drawStyle.width,
      points: [p],
    };
    state.draws.push(st);
    state.sel = null;
    state.selIds = [];
    state.selEdge = null;
    state.selDraw = st.id;
    applySelection();
    updateEmpty();
    renderEdges();
    renderDraws();

    gesture = {
      type: 'draw', stroke: st, snapTimer: null,
      holdX: st.points[0].x, holdY: st.points[0].y,
    };
    armStraighten(st);
    window.addEventListener('pointermove', onGestureMove);
    window.addEventListener('pointerup', onGestureUp, { once: true });
  }

  // если задержать кнопку на месте, штрих выпрямляется
  function armStraighten(st) {
    if (!gesture || gesture.type !== 'draw') return;
    if (gesture.snapTimer || st.mode === 'arrow' || st.straight) return;
    gesture.snapTimer = setTimeout(() => {
      if (!gesture || gesture.type !== 'draw' || gesture.stroke !== st) return;
      gesture.snapTimer = null;

      const a = st.points[0];
      const b = st.points[st.points.length - 1];
      if (!a || !b) return;
      if (Math.hypot(b.x - a.x, b.y - a.y) * state.cam.z < 14) return;

      st.points = [{ x: a.x, y: a.y }, { x: b.x, y: b.y }];
      st.straight = true;
      renderDraws();
      flash('прямая');
    }, 450);
  }

  /* =========================== рамка выделения ======================= */

  function startMarquee(e) {
    gesture = {
      type: 'marquee',
      sx: e.clientX,
      sy: e.clientY,
      additive: e.metaKey || e.ctrlKey,
      base: (e.metaKey || e.ctrlKey) ? [...state.selIds] : [],
    };
    marqueeBox.hidden = false;
    drawMarquee(e);
    window.addEventListener('pointermove', onGestureMove);
    window.addEventListener('pointerup', onGestureUp, { once: true });
  }

  function drawMarquee(e) {
    gesture.ex = e.clientX;
    gesture.ey = e.clientY;
    const x = Math.min(gesture.sx, e.clientX);
    const y = Math.min(gesture.sy, e.clientY);
    const w = Math.abs(e.clientX - gesture.sx);
    const h = Math.abs(e.clientY - gesture.sy);
    marqueeBox.style.transform = `translate(${x}px,${y}px)`;
    marqueeBox.style.width = w + 'px';
    marqueeBox.style.height = h + 'px';
  }

  function finishMarquee() {
    marqueeBox.hidden = true;
    if (!gesture) return;

    const ex = gesture.ex == null ? gesture.sx : gesture.ex;
    const ey = gesture.ey == null ? gesture.sy : gesture.ey;
    if (Math.abs(ex - gesture.sx) < 4 && Math.abs(ey - gesture.sy) < 4) {
      if (!gesture.additive) deselect();
      return;
    }
    const a = toWorld(Math.min(gesture.sx, ex), Math.min(gesture.sy, ey));
    const b = toWorld(Math.max(gesture.sx, ex), Math.max(gesture.sy, ey));
    const hit = state.nodes
      .filter(n => n.x < b.x && n.x + n.w > a.x && n.y < b.y && n.y + n.h > a.y)
      .map(n => n.id);

    const ids = gesture.additive ? [...new Set([...gesture.base, ...hit])] : hit;
    state.selIds = ids;
    state.sel = ids.length ? nodeById(ids[ids.length - 1]) : null;
    state.selEdge = null;
    state.selDraw = null;
    applySelection();
    renderEdges();
    renderDraws();
    if (ids.length > 1) flash(`выбрано: ${ids.length}`);
  }

  /* ============================== режим ============================== */

  function setMode(mode) {
    state.mode = mode;
    document.querySelectorAll('[data-mode]').forEach(b =>
      b.classList.toggle('is-on', b.dataset.mode === mode));

    if (drawPanel) drawPanel.hidden = mode !== 'draw';
    viewport.classList.toggle('is-drawing', mode === 'draw');
    if (brushRing && mode !== 'draw') brushRing.hidden = true;

    if (mode === 'select') {
      state.linkFrom = null;
      flash('');
    } else if (mode === 'draw') {
      state.linkFrom = null;
      flash(state.drawStyle.mode === 'erase'
        ? 'ластик: тяните по линиям'
        : 'рисуйте: линия, пунктир или стрелка');
    } else {
      flash('выберите первый блок');
    }
  }

  function pickForLink(node) {
    if (!state.linkFrom) {
      state.linkFrom = node;
      select(node);
      flash('теперь второй блок');
      return;
    }
    if (state.linkFrom.id === node.id) { state.linkFrom = null; flash(''); return; }
    connect(state.linkFrom, node);
    state.linkFrom = null;
    setMode('select');
  }

  /* ============================== события ============================ */

  // в режиме рисования перехватываем нажатие раньше блоков
  window.addEventListener('pointermove', updateBrushRing, { passive: true });
  viewport.addEventListener('pointerleave', () => { if (brushRing) brushRing.hidden = true; });
  window.addEventListener('blur', () => { if (brushRing) brushRing.hidden = true; });

  viewport.addEventListener('pointerdown', e => {
    if (state.mode !== 'draw' || e.button !== 0) return;
    if (e.target.closest('.drawer')) return;
    if (e.target.closest('.empty button') || e.target.closest('.bar')) return;
    e.preventDefault();
    e.stopPropagation();
    startStroke(e);
  }, true);

  viewport.addEventListener('pointerdown', e => {
    if (e.button === 1 || e.button === 2) return;
    if (e.target.closest('.node') || e.target.closest('.edge-hit')) return;
    if (e.target.closest('.empty') || e.target.closest('.drop')) {
      // клики по пустому состоянию не должны начинать панораму
      if (e.target.closest('button')) return;
    }
    if (state.mode === 'select' && e.button === 0) {
      const hit = strokeAt(toWorld(e.clientX, e.clientY));
      if (hit) { selectStroke(hit); return; }
      if (e.shiftKey) { startMarquee(e); return; }
    }
    deselect();
    if (state.mode === 'link') { state.linkFrom = null; setMode('select'); }
    startPan(e);
  });

  viewport.addEventListener('wheel', e => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      zoomAt(e.clientX, e.clientY, e.deltaY > 0 ? 0.94 : 1.06);
    } else {
      state.cam.x -= e.deltaX;
      state.cam.y -= e.deltaY;
      applyCam();
    }
  }, { passive: false });

  // пинч двумя пальцами
  const touches = new Map();
  viewport.addEventListener('pointerdown', e => {
    if (e.pointerType === 'touch') touches.set(e.pointerId, e);
  });
  viewport.addEventListener('pointermove', e => {
    if (e.pointerType !== 'touch' || !touches.has(e.pointerId)) return;
    touches.set(e.pointerId, e);
    if (touches.size === 2) {
      const [a, b] = [...touches.values()];
      const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      if (touches._prev) {
        const factor = dist / touches._prev;
        if (Math.abs(factor - 1) > 0.004) {
          zoomAt((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2, factor);
        }
      }
      touches._prev = dist;
    }
  });
  ['pointerup', 'pointercancel'].forEach(ev =>
    viewport.addEventListener(ev, e => {
      touches.delete(e.pointerId);
      if (touches.size < 2) touches._prev = 0;
    }));

  window.addEventListener('keydown', e => {
    const editing = document.activeElement && document.activeElement.isContentEditable;
    if (editing) return;

    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      removeSelected();
      return;
    }
    if (e.key === 'Escape') {
      deselect();
      setMode('select');
      return;
    }
    if (e.key === ' ' && !gesture) {
      e.preventDefault();
      viewport.style.cursor = 'grabbing';
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      selectAllNodes();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      duplicateSelected();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === '0') {
      e.preventDefault();
      fitAll();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (undoDraw()) flash('отменено');
      return;
    }
    if ((e.key === 'Enter' || e.key === 'F2') && state.sel && state.sel.type === 'text') {
      e.preventDefault();
      editText(state.sel);
      return;
    }
    if (e.key.toLowerCase() === 't') { addText(centerOfView()); }
    if (e.key.toLowerCase() === 'l') { setMode(state.mode === 'link' ? 'select' : 'link'); }
    if (e.key.toLowerCase() === 'p') { setMode(state.mode === 'draw' ? 'select' : 'draw'); }
    if (e.key.toLowerCase() === 'e') {
      state.drawStyle.mode = 'erase';
      syncDrawPanel();
      setMode('draw');
      flash('ластик');
    }
  });

  window.addEventListener('keyup', e => {
    if (e.key === ' ') viewport.style.cursor = '';
  });

  // пробел + тянуть
  let spaceDown = false;
  window.addEventListener('keydown', e => { if (e.key === ' ') spaceDown = true; });
  window.addEventListener('keyup', e => { if (e.key === ' ') spaceDown = false; });
  viewport.addEventListener('pointerdown', e => {
    if (spaceDown && !e.target.closest('.node')) {
      e.preventDefault();
      startPan(e);
    }
  });

  // масштаб кнопками
  document.getElementById('zoomIn').onclick = () =>
    zoomAt(window.innerWidth / 2, window.innerHeight / 2, 1.15);
  document.getElementById('zoomOut').onclick = () =>
    zoomAt(window.innerWidth / 2, window.innerHeight / 2, 1 / 1.15);
  zoomLabel.onclick = () => {
    state.cam.z = 1;
    applyCam();
    scheduleSave();
  };
  document.getElementById('fit').onclick = fitAll;

  document.getElementById('share').addEventListener('click', async () => {
    try {
      if (API) { await ensureBoard(); await saveNow(); }
      const link = new URL(location.href);
      if (API) link.searchParams.set('api', API);
      await navigator.clipboard.writeText(link.toString());
      flash(API ? 'ссылка скопирована' : 'локально: данные остаются в браузере');
    } catch (err) {
      flash('не удалось скопировать');
    }
  });

  // инструменты
  document.querySelectorAll('[data-add]').forEach(btn => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.add;
      const point = centerOfView();
      if (kind === 'text') addText({ x: point.x - 140, y: point.y - 66 });
      if (kind === 'image' || kind === 'video') {
        fileInput.accept = kind === 'image' ? 'image/*' : 'video/*';
        fileInput.dataset.kind = kind;
        fileInput.click();
      }
    });
  });

  fileInput.addEventListener('change', async () => {
    if (!fileInput.files.length) return;
    await addFiles(fileInput.files, centerOfView());
    fileInput.value = '';
  });

  document.querySelectorAll('[data-mode]').forEach(btn => {
    btn.addEventListener('click', () => setMode(state.mode === btn.dataset.mode ? 'select' : btn.dataset.mode));
  });

  /* ---------- панель рисования ---------- */
  function syncBrushRingSize() {
    if (!brushRing || brushRing.hidden) return;
    const erase = state.drawStyle.mode === 'erase';
    const d = erase
      ? eraserRadius() * 2 * state.cam.z
      : Math.max(9, state.drawStyle.width * state.cam.z);
    brushRing.style.width = d + 'px';
    brushRing.style.height = d + 'px';
    brushRing.classList.toggle('is-eraser', erase);
  }

  function syncDrawPanel() {
    document.querySelectorAll('#styleSeg [data-style]').forEach(b =>
      b.classList.toggle('is-on', b.dataset.style === state.drawStyle.mode));
    document.querySelectorAll('#swatches .swatch').forEach(b =>
      b.classList.toggle('is-on', b.dataset.color.toLowerCase() === state.drawStyle.color.toLowerCase()));
    const wl = document.getElementById('widthLabel');
    if (wl) wl.textContent = state.drawStyle.mode === 'erase' ? 'размер' : 'толщина';
    if (widthRange) widthRange.value = state.drawStyle.width;
    if (widthValue) widthValue.textContent = state.drawStyle.width;
    if (colorInput) {
      colorInput.value = state.drawStyle.color;
      colorInput.disabled = state.drawStyle.mode === 'erase';
      const sw = colorInput.closest('.swatch-custom');
      if (sw) sw.style.opacity = state.drawStyle.mode === 'erase' ? '.45' : '1';
    }
    syncBrushRingSize();
  }

  document.querySelectorAll('#styleSeg [data-style]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.drawStyle.mode = btn.dataset.style;
      syncDrawPanel();
      setMode('draw');
      flash(btn.dataset.style === 'arrow' ? 'стрелка' : btn.dataset.style === 'dash' ? 'пунктир' : 'линия');
    });
  });

  document.querySelectorAll('#swatches .swatch').forEach(btn => {
    btn.addEventListener('click', () => {
      state.drawStyle.color = btn.dataset.color;
      syncDrawPanel();
      setMode('draw');
    });
  });

  if (colorInput) {
    colorInput.addEventListener('input', () => {
      state.drawStyle.color = colorInput.value;
      document.querySelectorAll('#swatches .swatch').forEach(b => b.classList.remove('is-on'));
      setMode('draw');
    });
  }

  if (widthRange) {
    widthRange.addEventListener('input', () => {
      state.drawStyle.width = Number(widthRange.value);
      if (widthValue) widthValue.textContent = widthRange.value;
    });
  }

  /* ---------- тема ---------- */
  function applyTheme(theme) {
    const t = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem('space-theme', t); } catch (err) {}
    if (themeBtn) {
      themeBtn.setAttribute('aria-pressed', String(t === 'light'));
      themeBtn.title = t === 'light' ? 'Тёмная тема' : 'Светлая тема';
    }
    const meta = document.getElementById('metaTheme');
    if (meta) meta.setAttribute('content', t === 'light' ? '#f4f3ef' : '#07070a');
    // по умолчанию белый цвет линий на тёмном и чёрный на светлом
    if (state.drawStyle.color === '#f3f4f7' || state.drawStyle.color === '#15161a') {
      state.drawStyle.color = t === 'light' ? '#15161a' : '#f3f4f7';
    }
    syncDrawPanel();
  }

  applyTheme(document.documentElement.dataset.theme || 'dark');
  if (themeBtn) themeBtn.addEventListener('click', () =>
    applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'));

  syncDrawPanel();

  // перетаскивание файлов
  let dragDepth = 0;
  window.addEventListener('dragenter', e => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    dragDepth++;
    dropEl.classList.add('is-on');
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) dropEl.classList.remove('is-on');
  });
  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('drop', async e => {
    e.preventDefault();
    dragDepth = 0;
    dropEl.classList.remove('is-on');
    if (e.dataTransfer.files.length) {
      await addFiles(e.dataTransfer.files, toWorld(e.clientX, e.clientY));
    }
  });

  // вставка из буфера
  window.addEventListener('paste', async e => {
    const editing = document.activeElement && document.activeElement.isContentEditable;
    if (editing) return;
    const items = [...(e.clipboardData?.items || [])];
    const files = items.map(i => i.getAsFile()).filter(Boolean);
    if (files.length) {
      e.preventDefault();
      await addFiles(files, centerOfView());
      return;
    }
    const text = e.clipboardData?.getData('text/plain');
    if (text && text.trim()) {
      e.preventDefault();
      const p = centerOfView();
      addText({ x: p.x - 140, y: p.y - 60 }, text.trim().slice(0, 2000));
    }
  });

  window.addEventListener('resize', applyCam);

  /* ============================== загрузка =========================== */

  function finishLoad(doc) {
    state.edges = (doc.edges || []).filter(e => nodeById(e.from) && nodeById(e.to));
    state.draws = (doc.draws || []).filter(d => d && Array.isArray(d.points) && d.points.length);
    state.selIds = [];
    state.sel = null;
    applySelection();
    renderDraws();
    if (doc.cam) state.cam = doc.cam;
    applyCam();
    renderEdges();
    updateEmpty();
  }

  async function boot() {
    applyCam();

    if (API) {
      if (!boardId) { updateEmpty(); return; }
      try {
        const r = await fetch(`${API}/api/boards/${boardId}`);
        if (r.ok) {
          const data = await r.json();
          for (const raw of data.doc.nodes || []) {
            if (raw.mediaId) mediaURLs.set(raw.mediaId, `${API}/api/media/${raw.mediaId}`);
            createNode(raw);
          }
          finishLoad(data.doc);
        }
      } catch (err) {
        flash('сервер недоступен');
      }
      updateEmpty();
      return;
    }

    try {
      db = await openDB();
      const saved = await idb('state', 'readonly', s => s.get('board'));
      if (saved && (saved.nodes?.length || saved.draws?.length || saved.cam)) {
        for (const raw of (saved.nodes || [])) {
          if (raw.mediaId && !mediaURLs.has(raw.mediaId)) {
            const blob = await getMedia(raw.mediaId);
            if (blob) mediaURLs.set(raw.mediaId, URL.createObjectURL(blob));
          }
          createNode(raw);
        }
        finishLoad(saved);
      }
    } catch (err) {
      persistOK = false;
      noteNoStorage();
    }
  }

  /* отладка/тесты */
  window.__space = {
    state, addText, addFiles, connect, fitAll, select, serialize,
    addImageURL(url, point) {
      return fetch(url).then(r => r.blob()).then(b => {
        const f = new File([b], 'image.png', { type: b.type || 'image/png' });
        return addMediaFile(f, point || centerOfView());
      });
    },
  };

  boot();
})();
