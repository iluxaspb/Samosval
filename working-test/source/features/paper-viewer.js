/* One paper viewer. Summary is the approved visual benchmark; archive captures a
 * selected record once and uses the same paper markup, scale and hold control. */
(function () {
  if (window.__paperSheetViewerInstalled) return;
  window.__paperSheetViewerInstalled = true;
  const tab = document.getElementById('tab-report');
  const host = document.getElementById('archiveModal');
  let viewer = null, archiveSnapshot = null, disposeArchiveHold = null, archiveRenderedKey = null;
  let archiveOpener = null;
  // Аудит 106, п.35: блокировка прокрутки тела принадлежит всем открытым
  // просмотрщикам сразу. Закрытие нижнего (родительский архив) не снимает
  // 'hidden', пока открыт верхний лист.
  const scrollLocks = [];
  let scrollBase = null;
  function lockBodyScroll(owner) {
    if (!scrollLocks.length) scrollBase = document.body.style.overflow;
    if (!scrollLocks.includes(owner)) scrollLocks.push(owner);
    document.body.style.overflow = 'hidden';
  }
  function unlockBodyScroll(owner) {
    const i = scrollLocks.indexOf(owner);
    if (i >= 0) scrollLocks.splice(i, 1);
    if (!scrollLocks.length) {
      document.body.style.overflow = scrollBase == null ? '' : scrollBase;
      scrollBase = null;
    }
  }
  const esc = value => escapeHtml(value);
  const allowed = kind => hasTabAccess(kind === 'archive' ? 'archive' : 'report');
  const gaiAllowed = kind => allowed(kind) && hasPermission('view_gai_report');
  const style = document.createElement('style');
  style.id = 'shared-paper-viewer-style';
  style.textContent = `
    body.summary-viewer-on #tab-report > .action-row {display:none!important}
    body.summary-viewer-on #pluginPdfButtonsContainer {display:none!important}
    body.summary-viewer-on #tab-report .stylus-canvas {display:none!important}
    #summary-open-sheet {width:100%;margin-bottom:12px}
    body:not(.summary-viewer-on) #summary-open-sheet {display:none}
    body.summary-viewer-on #tab-report .paper-scroll-wrapper,
    #archive-paper-wrapper .paper-scroll-wrapper {cursor:zoom-in}
    .archive-view-switch {display:flex;justify-content:flex-end;margin:-8px 0 0}
    .archive-toggle-icon {display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;padding:0;border:0;border-radius:0;background:none;box-shadow:none;color:inherit;font-size:20px;cursor:pointer;-webkit-tap-highlight-color:transparent}
    .paper-sheet-dialog {position:fixed;inset:0;width:100%;height:100%;max-width:none;max-height:none;margin:0;border:0;padding:0;background:#0f172a;color:#f8fafc;overscroll-behavior:none}
    .paper-sheet-dialog::backdrop {background:#0f172a}
    .paper-sheet-dialog[open] {display:flex;flex-direction:column}
    .sheet-tools {display:flex;gap:8px;align-items:center;padding:12px;padding-top:max(12px,env(safe-area-inset-top));border-bottom:1px solid #334155}
    .sheet-title {flex:1;min-width:0;white-space:nowrap}
    .sheet-tools-group {display:flex;gap:8px;align-items:center}
    .sheet-tools button {min-width:44px;min-height:44px;border:1px solid #475569;border-radius:8px;background:#1e293b;color:white;padding:8px;cursor:pointer}
    .sheet-scale {min-width:46px;text-align:center;white-space:nowrap;font-variant-numeric:tabular-nums}
    @media (max-width:720px) {
      .sheet-tools {display:grid;grid-template-columns:auto 1fr auto;grid-template-areas:"title controls close" "sheet sheet sheet";row-gap:8px;column-gap:8px}
      .sheet-title {grid-area:title;justify-self:start;align-self:center}
      .sheet-tools .scale-group {grid-area:controls;justify-self:center}
      .sheet-tools .sheet-group {grid-area:sheet}
      .sheet-tools .sheet-group button {flex:1}
      .sheet-tools button[data-action="close"] {grid-area:close}
    }
    .sheet-stage {position:relative;flex:1;min-height:0;overflow:hidden;touch-action:none;user-select:none;cursor:grab}
    .sheet-stage:active {cursor:grabbing}
    .sheet-page {position:absolute;left:0;top:0;transform-origin:0 0;background:white;width:max-content}
    .paper-sheet-dialog .paper-report-container {zoom:1!important;transition:none!important;width:max-content;min-width:780px}
    .paper-sheet-dialog canvas {display:none!important}
    .sheet-hint {font-size:12px;color:#94a3b8;padding:8px;text-align:center;padding-bottom:max(8px,env(safe-area-inset-bottom))}
  `;
  document.head.append(style);
  document.body.classList.add('summary-viewer-on');

  // ===== Аудит 106, п.29: указатель дополнительных рейсов =====
  // Один слой на каждую обёртку прокрутки. Правую границу занятой колонки
  // рейсов считаем один раз при отрисовке/изменении размера/состава листа;
  // при прокрутке только сравниваем её с scrollLeft — без обхода сотен
  // ячеек на каждый сдвиг. Указатель живёт вне .paper-report-container,
  // поэтому не попадает в клон листа, просмотрщик и выгрузку PNG.
  const HINT_WRAPPER_SELECTOR = '.paper-scroll-wrapper';
  const HINT_TRIP_SELECTOR = '.paper-table tbody .paper-trip-num';
  const hintStates = new Map();
  let hintResizeObserver = null;

  function findHintWrapper(node) {
    let el = node && node.nodeType === 1 ? node : node && node.parentElement;
    while (el) {
      if (hintStates.has(el)) return el;
      el = el.parentElement;
    }
    return null;
  }

  function updateScrollHint(wrapper) {
    const state = hintStates.get(wrapper);
    if (!state) return;
    const hint = state.hint;
    const show = state.wrapperVisible && state.maxRightContent !== null
      && (state.maxRightContent - wrapper.scrollLeft > state.clientWidth + 1);
    if (!show) {
      if (!hint.hidden) hint.hidden = true;
      return;
    }
    if (hint.hidden) hint.hidden = false;
  }

  function measureScrollHint(wrapper) {
    const state = hintStates.get(wrapper);
    if (!state || !wrapper.isConnected) return;
    const style = getComputedStyle(wrapper);
    const wrapperRect = wrapper.getBoundingClientRect();
    const visible = wrapper.getClientRects().length > 0
      && style.display !== 'none' && style.visibility !== 'hidden'
      && wrapper.clientWidth > 0 && wrapperRect.width > 0;
    let maxRightContent = null;
    if (visible) {
      const cells = wrapper.querySelectorAll(HINT_TRIP_SELECTOR);
      for (let i = 0; i < cells.length; i++) {
        const cell = cells[i].closest('td,th');
        if (!cell) continue;
        const rect = cell.getBoundingClientRect();
        const right = rect.right - wrapperRect.left + wrapper.scrollLeft;
        if (maxRightContent === null || right > maxRightContent) maxRightContent = right;
      }
    }
    state.wrapperVisible = visible;
    state.clientWidth = wrapper.clientWidth;
    state.maxRightContent = maxRightContent;
    const table = wrapper.querySelector('.paper-table');
    if (state.table !== table) {
      if (state.table) hintResizeObserver?.unobserve(state.table);
      state.table = table;
      if (table) hintResizeObserver?.observe(table);
    }
    updateScrollHint(wrapper);
  }

  function scheduleScrollHintMeasure(wrapper) {
    const state = hintStates.get(wrapper);
    if (!state || state.pending) return;
    state.pending = true;
    requestAnimationFrame(() => {
      state.pending = false;
      if (wrapper.isConnected) measureScrollHint(wrapper);
    });
  }

  function syncScrollHints() {
    if (!hintResizeObserver) {
      hintResizeObserver = new ResizeObserver(entries => {
        const seen = new Set();
        for (const entry of entries) {
          const wrapper = findHintWrapper(entry.target);
          if (!wrapper || seen.has(wrapper) || !wrapper.isConnected) continue;
          seen.add(wrapper);
          measureScrollHint(wrapper);
        }
      });
    }
    for (const [wrapper, state] of hintStates) {
      if (wrapper.isConnected) continue;
      hintResizeObserver.unobserve(wrapper);
      if (state.table) hintResizeObserver.unobserve(state.table);
      state.mutationObserver.disconnect();
      wrapper.removeEventListener('scroll', state.onScroll);
      state.hint.removeEventListener('wheel', state.onWheel);
      state.hint.removeEventListener('click', state.onClick);
      state.hint.removeEventListener('pointerdown', state.onPointerDown);
      state.hint.removeEventListener('pointermove', state.onPointerMove);
      state.hint.removeEventListener('pointerup', state.onPointerUp);
      state.hint.removeEventListener('pointercancel', state.onPointerCancel);
      state.hint.removeEventListener('lostpointercapture', state.onLostPointerCapture);
      state.gesture = null;
      state.suppressClick = false;
      if (state.hint.isConnected) state.hint.remove();
      if (state.host && !state.host.querySelector(HINT_WRAPPER_SELECTOR)) {
        state.host.classList.remove('paper-hint-host');
      }
      hintStates.delete(wrapper);
    }
    document.querySelectorAll(HINT_WRAPPER_SELECTOR).forEach(wrapper => {
      const host = wrapper.parentElement;
      let state = hintStates.get(wrapper);
      if (!state) {
        if (!host) return;
        const hint = document.createElement('div');
        hint.className = 'paper-more-hint';
        hint.setAttribute('data-paper-more', '');
        hint.setAttribute('data-html2canvas-ignore', 'true');
        hint.setAttribute('aria-hidden', 'true');
        hint.textContent = '›';
        hint.hidden = true;
        const onScroll = () => updateScrollHint(wrapper);
        // Указатель стоит в зарезервированном жёлобе справа от листа. Короткое
        // касание открывает тот же просмотрщик, горизонтальное колесо и
        // горизонтальный свайп от указателя прокручивают лист, вертикальный
        // жест (touch-action: pan-y) остаётся странице. После свайпа
        // следующий click от того же касания гасится, чтобы просмотрщик не
        // открылся случайно; следующий pointerdown сбрасывает подавление.
        const onWheel = e => {
          if (!e.deltaX) return;
          e.preventDefault();
          wrapper.scrollLeft += e.deltaX;
        };
        const endGesture = cancelled => {
          const g = state.gesture;
          if (!g) return;
          if (g.dragging) state.suppressClick = true;
          if (g.dragging) {
            try {
              if (hint.hasPointerCapture && hint.hasPointerCapture(g.pointerId)) {
                hint.releasePointerCapture(g.pointerId);
              }
            } catch (_) {}
          }
          state.gesture = null;
        };
        const onPointerDown = e => {
          if (e.pointerType === 'mouse' && e.button !== 0) return;
          if (state.gesture) return;
          state.suppressClick = false;
          state.gesture = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY,
            startScroll: wrapper.scrollLeft, dragging: false };
        };
        const onPointerMove = e => {
          const g = state.gesture;
          if (!g || g.pointerId !== e.pointerId) return;
          const dx = e.clientX - g.startX, dy = e.clientY - g.startY;
          if (!g.dragging) {
            if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
            if (Math.abs(dy) >= Math.abs(dx)) { state.gesture = null; return; }
            g.dragging = true;
            try { hint.setPointerCapture(e.pointerId); } catch (_) {}
          }
          e.preventDefault();
          wrapper.scrollLeft = g.startScroll - dx;
          state.suppressClick = true;
        };
        const onPointerUp = e => {
          if (state.gesture && state.gesture.pointerId === e.pointerId) endGesture(false);
        };
        const onPointerCancel = e => {
          if (state.gesture && state.gesture.pointerId === e.pointerId) endGesture(true);
        };
        const onLostPointerCapture = e => {
          if (state.gesture && state.gesture.pointerId === e.pointerId) state.gesture = null;
        };
        const onClick = e => {
          e.preventDefault();
          e.stopPropagation();
          if (state.suppressClick) { state.suppressClick = false; return; }
          const container = wrapper.querySelector('.paper-report-container');
          if (container) container.click();
        };
        wrapper.addEventListener('scroll', onScroll, {passive: true});
        hint.addEventListener('wheel', onWheel, {passive: false});
        hint.addEventListener('click', onClick);
        hint.addEventListener('pointerdown', onPointerDown);
        hint.addEventListener('pointermove', onPointerMove, {passive: false});
        hint.addEventListener('pointerup', onPointerUp);
        hint.addEventListener('pointercancel', onPointerCancel);
        hint.addEventListener('lostpointercapture', onLostPointerCapture);
        const mutationObserver = new MutationObserver(records => {
          let affected = false;
          for (const record of records) {
            if (record.type === 'childList') {
              const nodes = [];
              record.addedNodes.forEach(n => nodes.push(n));
              record.removedNodes.forEach(n => nodes.push(n));
              if (nodes.length && nodes.every(n => n === hint)) continue;
            }
            affected = true;
            break;
          }
          if (affected && wrapper.isConnected) scheduleScrollHintMeasure(wrapper);
        });
        state = { hint, host, onScroll, onWheel, onClick, onPointerDown, onPointerMove,
          onPointerUp, onPointerCancel, onLostPointerCapture, mutationObserver,
          gesture: null, suppressClick: false,
          wrapperVisible: false, clientWidth: 0, maxRightContent: null, table: null, pending: false };
        hintStates.set(wrapper, state);
        hintResizeObserver.observe(wrapper);
        mutationObserver.observe(wrapper, {childList: true, subtree: true, characterData: true});
      }
      if (!host) return;
      if (state.host !== host) {
        state.hint.remove();
        state.host = host;
      }
      host.classList.add('paper-hint-host');
      const stale = [];
      for (const child of host.children) {
        if (child.hasAttribute && child.hasAttribute('data-paper-more') && child !== state.hint) stale.push(child);
      }
      for (const child of wrapper.children) {
        if (child.hasAttribute && child.hasAttribute('data-paper-more')) stale.push(child);
      }
      stale.forEach(node => node.remove());
      if (state.hint.parentElement !== host) host.insertBefore(state.hint, wrapper);
      measureScrollHint(wrapper);
    });
  }

  // Same cancellation rules as the benchmark Summary button. This binds only
  // archive's newly created button; summary-hold.js owns the original control.
  function bindHold(button, callback, canRun) {
    button.title = 'Удерживайте 0,8 с для переключения листа';
    button.setAttribute('aria-label', button.title);
    button.style.touchAction = 'none';
    button.style.userSelect = button.style.webkitUserSelect = 'none';
    button.style.webkitTouchCallout = 'none';
    let timer = null, pointer = null, startX = 0, startY = 0, heldKey = null;
    const listeners = [];
    function listen(node, event, fn, options) {
      node.addEventListener(event, fn, options);
      listeners.push(() => node.removeEventListener(event, fn, options));
    }
    function cancel() { clearTimeout(timer); timer = null; pointer = null; heldKey = null; }
    function start() {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (!document.hidden && button.isConnected && button.getClientRects().length && canRun()) callback();
      }, 800);
    }
    listen(button, 'click', e => { e.preventDefault(); e.stopImmediatePropagation(); }, true);
    listen(button, 'contextmenu', e => e.preventDefault());
    listen(button, 'pointerdown', e => {
      if (!e.isPrimary || e.button !== 0) { cancel(); return; }
      cancel(); pointer = e.pointerId; startX = e.clientX; startY = e.clientY;
      button.setPointerCapture(e.pointerId); start();
    });
    listen(button, 'pointermove', e => {
      if (e.pointerId !== pointer) return;
      const r = button.getBoundingClientRect();
      if (Math.hypot(e.clientX-startX, e.clientY-startY)>12 ||
          e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) cancel();
    });
    ['pointerup','pointercancel','pointerleave','lostpointercapture','blur','keyup'].forEach(type => listen(button, type, cancel));
    listen(button, 'keydown', e => {
      if (e.key !== ' ' && e.key !== 'Enter') return;
      e.preventDefault();
      if (e.repeat || heldKey) return;
      heldKey = e.key; start();
    });
    listen(window, 'blur', cancel);
    listen(document, 'visibilitychange', cancel);
    listen(document, 'scroll', cancel, true);
    return () => { cancel(); listeners.forEach(remove => remove()); };
  }

  function clonePaper(source) {
    const clone = source.cloneNode(true);
    clone.removeAttribute('id');
    clone.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
    clone.querySelectorAll('canvas').forEach(node => node.remove());
    clone.classList.remove('compact');
    clone.style.zoom = '1';
    clone.style.transform = 'none';
    clone.style.transition = 'none';
    return clone;
  }
  function closeViewer() { viewer?.close(); }
  function openViewer(source, kind) {
    if (!source || !allowed(kind) || viewer) return;
    // Clone before showing the dialog. No observers copy later/live report data.
    const frozenPaper = clonePaper(source);
    const opener = document.activeElement;
    // Лист — обычный div без tabindex: без него вернуть фокус на сам лист
    // после закрытия просмотрщика нельзя (фокус остался бы на body).
    if (source && !source.hasAttribute('tabindex')) source.setAttribute('tabindex', '-1');
    const dialog = document.createElement('dialog');
    dialog.id = kind === 'archive' ? 'archive-sheet-dialog' : 'summary-sheet-dialog';
    dialog.className = 'paper-sheet-dialog';
    dialog.setAttribute('aria-label', 'Просмотр сводки');
    dialog.innerHTML = '<div class="sheet-tools"><strong class="sheet-title">Сводка</strong><div class="sheet-tools-group scale-group"><button type="button" data-action="out" aria-label="Уменьшить">−</button><span class="sheet-scale" aria-live="polite"></span><button type="button" data-action="in" aria-label="Увеличить">+</button></div><div class="sheet-tools-group sheet-group"><button type="button" data-action="fit">Лист целиком</button><button type="button" data-action="restore" aria-label="Вернуть прежний масштаб" title="Вернуть прежний масштаб">Вернуть масштаб</button></div><button type="button" data-action="close" aria-label="Закрыть просмотр">✕</button></div><div class="sheet-stage"><div class="sheet-page"></div></div><div class="sheet-hint">Двигайте лист пальцем · Масштаб — двумя пальцами · Двойное нажатие — лист целиком</div>';
    const stage = dialog.querySelector('.sheet-stage'), page = dialog.querySelector('.sheet-page'), scaleLabel = dialog.querySelector('.sheet-scale');
    page.append(frozenPaper);
    let x = 0, y = 0, scale = 1, min = .02, fitted = true, closed = false, savedScale = null;
    const points = new Map();
    function close() {
      if (closed) return;
      closed = true;
      resize.disconnect(); hostObserver?.disconnect();
      points.clear();
      if (dialog.open) dialog.close();
      dialog.remove();
      if (viewer?.dialog === dialog) viewer = null;
      unlockBodyScroll(dialog);
      if (typeof __wtFocusReturn === 'function') {
        __wtFocusReturn(opener, function () {
          if (kind === 'archive') {
            return (host && host.classList.contains('open')
              ? (host.querySelector('.archive-toggle-icon')
                || host.querySelector('#archive-paper-wrapper .paper-report-container'))
              : null);
          }
          return document.getElementById('toggleReportBtn')
            || document.querySelector('#tab-report .paper-scroll-wrapper');
        });
      } else if (opener?.isConnected) opener.focus();
    }
    function paint() {
      if (closed || !page.offsetWidth || !page.offsetHeight) return;
      const w = page.offsetWidth*scale, h = page.offsetHeight*scale;
      x = w<=stage.clientWidth ? (stage.clientWidth-w)/2 : Math.min(0,Math.max(stage.clientWidth-w,x));
      y = h<=stage.clientHeight ? (stage.clientHeight-h)/2 : Math.min(0,Math.max(stage.clientHeight-h,y));
      page.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
      scaleLabel.textContent = Math.round(scale*100)+'%';
    }
    function updateMin() {
      if (closed || !page.offsetWidth || !page.offsetHeight) return min;
      min = Math.max(.02,Math.min(1,(stage.clientWidth-24)/page.offsetWidth,(stage.clientHeight-24)/page.offsetHeight));
      return min;
    }
    function fit() {
      if (closed || !page.offsetWidth || !page.offsetHeight) return;
      updateMin();
      scale = min; x = y = 0; fitted = true; paint();
    }
    function zoom(next, cx=stage.clientWidth/2, cy=stage.clientHeight/2) {
      next = Math.min(4,Math.max(min,next));
      x = cx-(cx-x)*next/scale; y = cy-(cy-y)*next/scale;
      scale = next; fitted = false; savedScale = next; paint();
    }
    // Аудит 106, п.31: возврат к последнему ручному масштабу. Значение живёт
    // только в этом просмотрщике; fit, resize и загрузка шрифта его не затирают.
    // Если после увеличения окна сохранённое значение ниже текущего минимума,
    // показываем текущий fit, а сохранённое оставляем для возврата после сужения.
    function restore() {
      if (closed || savedScale == null) { if (!fitted) fit(); return; }
      updateMin();
      if (savedScale <= min) { fit(); return; }
      const target = Math.min(4, savedScale);
      const cx = stage.clientWidth/2, cy = stage.clientHeight/2;
      x = cx-(cx-x)*target/scale; y = cy-(cy-y)*target/scale;
      scale = target; fitted = false; paint();
    }
    // Границы допустимого масштаба пересчитываются и в ручном режиме: при
    // изменении окна или самого листа (шрифт) ручной масштаб остаётся, если он
    // в новом диапазоне; если новый минимум выше — показываем текущий fit,
    // сохраняя ручное значение для возврата после сужения.
    function reflow() {
      if (closed) return;
      updateMin();
      if (fitted || scale < min - 1e-9) { fit(); return; }
      if (scale > 4) scale = 4;
      paint();
    }
    const resize = new ResizeObserver(reflow);
    const hostObserver = kind === 'archive' && host ? new MutationObserver(() => {
      if (!host.classList.contains('open')) close();
    }) : null;
    viewer = {kind, dialog, close};
    lockBodyScroll(dialog);
    document.body.append(dialog); dialog.showModal(); fit(); resize.observe(stage); resize.observe(page);
    hostObserver?.observe(host, {attributes:true,attributeFilter:['class']});
    dialog.addEventListener('close', close);
    dialog.addEventListener('cancel', e => { e.preventDefault(); close(); });
    dialog.querySelector('.sheet-tools').addEventListener('click', e => {
      const action = e.target.closest('button')?.dataset.action;
      if (action === 'close') close();
      if (action === 'fit') fit();
      if (action === 'restore') restore();
      if (action === 'in') zoom(scale*1.3);
      if (action === 'out') zoom(scale/1.3);
    });
    let last = null, lastTap = 0, tapStart = null, gestureMoved = false;
    function geometry() {
      const p = [...points.values()];
      return p.length ? {x:p.reduce((s,v)=>s+v.x,0)/p.length,y:p.reduce((s,v)=>s+v.y,0)/p.length,d:p.length>1?Math.hypot(p[0].x-p[1].x,p[0].y-p[1].y):0} : null;
    }
    stage.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const r = stage.getBoundingClientRect();
      points.set(e.pointerId,{x:e.clientX-r.left,y:e.clientY-r.top});
      if (points.size === 1) { tapStart={x:e.clientX,y:e.clientY}; gestureMoved=false; }
      else gestureMoved = true;
      stage.setPointerCapture(e.pointerId); last=geometry();
    });
    stage.addEventListener('pointermove', e => {
      if (!points.has(e.pointerId)) return;
      if (tapStart && Math.hypot(e.clientX-tapStart.x,e.clientY-tapStart.y)>8) gestureMoved=true;
      const r=stage.getBoundingClientRect();
      points.set(e.pointerId,{x:e.clientX-r.left,y:e.clientY-r.top});
      const g=geometry();
      if(last){x+=g.x-last.x;y+=g.y-last.y;if(g.d&&last.d)zoom(scale*g.d/last.d,g.x,g.y);else paint();}
      last=g;
    });
    function release(e) {
      if (!points.has(e.pointerId)) return;
      if(e.type==='pointerup' && points.size===1 && !gestureMoved) {
        if(Date.now()-lastTap<300) {fit();lastTap=0;} else lastTap=Date.now();
      } else lastTap=0;
      points.delete(e.pointerId); last=geometry();
    }
    ['pointerup','pointercancel','lostpointercapture'].forEach(type=>stage.addEventListener(type,release));
    stage.addEventListener('wheel',e=>{e.preventDefault();const r=stage.getBoundingClientRect();zoom(scale*Math.exp(-e.deltaY*.002),e.clientX-r.left,e.clientY-r.top);},{passive:false});
    if(document.fonts) document.fonts.ready.then(()=>{if(!closed)fitted?fit():paint();});
  }
  tab?.addEventListener('click', e => {
    if (!e.target.closest('.paper-scroll-wrapper') || !allowed('report')) return;
    const gai = document.getElementById('gaiReportWrapper')?.style.display !== 'none';
    if (gai && !gaiAllowed('report')) return;
    e.preventDefault();
    openViewer(document.getElementById(gai ? 'gaiPaperContainer' : 'paperReportContainer'), 'report');
  }, true);

  // Archive uses only its own logs/TTN. Directory labels are copied synchronously
  // on date-open; no later GAI toggle, zoom or PNG reads a live directory/status.
  function captureArchive(record, materialName) {
    // Чужая смена (решение владельца 01.12.2026, пункт 8): сервер уже вырезал
    // ГАИ-рейсы и отметил запись `gaiMasked`. Листочек ГАИ должен быть пустым,
    // поэтому ни одна машина здесь не считается ГАИ-машиной — иначе на пустом
    // бланке осталась бы строка с нулём рейсов.
    const gaiMasked = record.gaiMasked === true;
    const logs = (record.logs || []).filter(log => !(gaiMasked && log.isGAI))
      .map(log => ({...log, author:resolveUserDisplayName(log.createdByEmail,log.createdBy)}));
    const activeIds = [...(record.activeLineIds || [])], ttn = {...(record.ttnStatus || {})};
    const trucks = new Map();
    new Set([...activeIds,...logs.map(log=>log.truckId)]).forEach(id => {
      const truck=findTruck(id), ref=logs.find(log=>log.truckId===id);
      if(!truck && !ref)return;
      const savedName=String(ref?.truckName||'').trim();
      // Closed records contain a saved truck label, not a live directory link.
      // Split only the recognizable Russian plate suffix; never invent a plate.
      const plate=savedName.match(/^(.*?)\s+([а-яёa-z]\s*\d{3}\s*[а-яёa-z]{2}\s*\d{2,3})$/iu);
      trucks.set(id, savedName ? {id,brand:plate?plate[1]:savedName,number:plate?plate[2]:'',isGAI:!gaiMasked&&!!ref.isGAI}
        : truck ? {...truck,isGAI:!gaiMasked&&!!truck.isGAI} : {id,brand:'Машина',number:'',isGAI:!gaiMasked&&!!ref?.isGAI});
    });
    const snapshot = {id:record.id,objectId:record.objectId||'',objectName:record.objectName||'—',date:record.date||'',logs,activeIds,ttn,trucks,
      // Provenance закрытой смены (кто открыл, тип смены, кто восстановил) —
      // отдельная секция модалки, и замороженный просмотр обязан её сохранить:
      // без этого плашка архивной смены не получала данных вовсе.
      provenance:record.provenance||null};
    return Object.freeze({id:snapshot.id,objectId:snapshot.objectId,objectName:snapshot.objectName,date:snapshot.date,provenance:snapshot.provenance,
      materialName:materialName||'',
      regular:renderArchiveSheet(snapshot,false,materialName),gai:renderArchiveSheet(snapshot,true,materialName)});
  }
  // Название материала по умолчанию («По умолчанию (Пушкин АБЗ-1)») берётся из
  // настроек объекта в Табеле — в самом архиве оно не хранится. Читается один
  // раз после открытия записи; лист перерисовывается, только если он ещё открыт.
  function loadArchiveMaterialName(record) {
    if (!record || !record.objectId || typeof window.directionMaterialLabelFor !== 'function') return;
    const objectId = record.objectId, archiveId = record.id;
    Promise.resolve(window.directionMaterialLabelFor(objectId)).then(name => {
      if (!name || !archiveSnapshot || archiveSnapshot.id !== archiveId || archiveSnapshot.materialName === name) return;
      archiveSnapshot = captureArchive(record, name);
      if (host.classList.contains('open')) renderFrozenArchive();
    }).catch(() => {});
  }
  // Архив печатается тем же листом, что и сводка смены: общий buildReportHTML
  // (isClosed: true, снимки имён машин и отметок ТТН) плюс direction-ui —
  // направления, материалы и строки уехавших машин. Отдельной вёрстки у архива
  // больше нет, поэтому он не может разойтись с листом, который видели при
  // закрытии смены.
  function archiveStatuses(snapshot) {
    const out = {};
    Object.keys(snapshot.ttn || {}).forEach(id => {
      const value = snapshot.ttn[id];
      if (value === true) out[id] = {ttnStatus:true};
      else if (value === 'pending') out[id] = {ttnStatus:'pending'};
    });
    return out;
  }
  function renderArchiveSheet(snapshot, gai, materialName) {
    if (typeof buildReportHTML !== 'function') return legacyArchiveSheet(snapshot, gai);
    const html = buildReportHTML({
      objectName: snapshot.objectName,
      date: snapshot.date,
      logs: snapshot.logs,
      activeLineIds: snapshot.activeIds,
      type: gai ? 'gai' : 'regular',
      isClosed: true,
      reportTtnStatus: snapshot.ttn,
      truckLookup: id => snapshot.trucks.get(id),
      statusLookup: archiveStatuses(snapshot),
      checkTTN: gai ? null : (id, logId, isLast) => isLast && snapshot.ttn[id] === true
    });
    const holder = document.createElement('div');
    holder.innerHTML = '<div class="paper-report-container compact">' + html + '</div>';
    const paper = holder.firstElementChild;
    // Отметка замороженного архива: PNG-хук direction-ui не должен принимать
    // этот листок за текущую смену и перерисовывать его живыми рейсами.
    if (paper) paper.setAttribute('data-frozen-archive', '1');
    // Лист ГАИ ведёт свой счётчик и не разбивается по направлениям — как и живой.
    if (!gai && paper && typeof window.decoratePaper === 'function') {
      // Пока название материала не прочитано из Табеля, не подставляем
      // материал текущей смены: у архива свой объект.
      try { window.decoratePaper(paper, snapshot.logs, snapshot.activeIds, id => snapshot.trucks.get(id), materialName === undefined ? '' : materialName); }
      catch (error) { console.warn('[archive] directions', error); }
    }
    return holder.innerHTML;
  }
  function legacyArchiveSheet(snapshot, gai) {
    const logs=snapshot.logs.filter(log=>!!log.isGAI===gai);
    // A closed shift keeps Firestore's arbitrary log order. Rebuild the same
    // chronological trip columns as Summary, irrespective of storage order.
    const orderedLogs=logs.slice().sort((a,b)=>(Number(a.timestamp)||0)-(Number(b.timestamp)||0) ||
      String(a.id||'').localeCompare(String(b.id||'')));
    const active=snapshot.activeIds.filter(id=>snapshot.trucks.has(id) && !!snapshot.trucks.get(id).isGAI===gai);
    const ids=[...new Set([...active,...orderedLogs.map(log=>log.truckId)])];
    const first={}; orderedLogs.forEach(log=>{if(first[log.truckId]===undefined)first[log.truckId]=Number(log.timestamp)||0;});
    // Summary benchmark: earliest first load leads; trucks with no trips last.
    ids.sort((a,b)=>((first[a]===undefined)-(first[b]===undefined)) ||
      ((first[a]||0)-(first[b]||0)) || String(a).localeCompare(String(b)));
    const max=Math.max(8,...ids.map(id=>logs.filter(log=>log.truckId===id).length));
    let head='<th>№</th><th style="text-align:left;">Самосвал</th>';
    for(let i=1;i<=max;i++)head+=`<th>Рейс ${i}</th>`;
    const rows=ids.map((id,index)=>{
      const truck=snapshot.trucks.get(id), trips=orderedLogs.filter(log=>log.truckId===id), ttn=snapshot.ttn[id];
      const absentFallback=(typeof window.__closedShiftDupEnabled==='function' && window.__closedShiftDupEnabled()) ? (trips.length>0 && ttn!==true && ttn!=='pending') : (trips.length>0 && !ttn);
      const dup=absentFallback?'<span class="paper-absent-badge" title="Самосвал больше не приедет" aria-label="Самосвал больше не приедет">Д</span>':'';
      let cells='';
      for(let i=0;i<max;i++) {
        const log=trips[i];
        if(log) {
          const circle=!gai && ttn && i===trips.length-1?'<div class="hand-drawn-circle"></div>':'';
          const comment=log.comment?`<div style="font-size:10px; color:#c2410c; margin-top:2px; font-family:sans-serif; line-height:1.1;">${esc(log.comment)}</div>`:'';
          cells+=`<td><div class="cell-content">${circle}<div class="paper-time">${esc(log.timeStr)} </div><div class="paper-trip-num">${i+1}</div><div class="paper-author">${esc(log.author)}</div>${comment}</div></td>`;
        } else if(!gai && i===trips.length && ttn==='pending')cells+='<td><div class="cell-content"><div class="hand-drawn-circle"></div></div></td>';
        else cells+='<td></td>';
      }
      const volume=gai?'Рейсов: '+trips.length:trips.reduce((sum,log)=>sum+log.volume,0)+' м³ / '+trips.length+' р';
      return `<tr><td style="font-weight:bold;">${index+1}</td><td class="truck-cell"><div class="paper-truck-brand">${esc(truck.brand)} <span class="paper-truck-volume">${volume}</span>${truck.number?'':dup}</div>${truck.number?renderRussianPlate(truck.number)+dup:''}</td>${cells}</tr>`;
    }).join('');
    const total=gai?'Всего рейсов ГАИ: <b>'+logs.length+'</b>':'Общий объем: <b>'+logs.reduce((sum,log)=>sum+log.volume,0)+' м³</b>';
    return `<div class="paper-report-container compact"><div class="paper-header"><div class="paper-object-name">Объект: ${esc(snapshot.objectName)}</div><div class="paper-date-vol-row"><div class="paper-report-title">${esc(snapshot.date)}</div><div class="paper-total-info">${total}</div></div></div><table class="paper-table"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
  }
  if (host) {
    const legacyClose = window.closeArchiveModal;
    function renderFrozenArchive() {
      if (!archiveSnapshot || !allowed('archive')) return;
      if (!gaiAllowed('archive')) viewingArchiveGAITable=false;
      document.getElementById('modalArchiveTitle').textContent=archiveSnapshot.date;
      document.getElementById('archiveRestoreBtn').style.display=hasPermission('archive_edit')?'':'none';
      document.getElementById('archiveDeleteBtn').style.display=hasPermission('archive_delete')?'':'none';
      disposeArchiveHold?.(); disposeArchiveHold=null;
      const body=document.getElementById('modalArchiveBody');
      // Аудит 106, п.28: повторный показ того же открытого листа и запоздалое
      // название материала пересобирают обёртку. Горизонтальную позицию того
      // же листа сохраняем; на другую дату или тип листа её не переносим.
      const sheetKey=archiveSnapshot.id+':'+(viewingArchiveGAITable?'gai':'regular');
      const keepScrollLeft=archiveRenderedKey===sheetKey ? (body.querySelector('.paper-scroll-wrapper')?.scrollLeft||0) : 0;
      body.innerHTML='<div id="archive-paper-wrapper" class="paper-hint-host"><div class="paper-scroll-wrapper">'+archiveSnapshot[viewingArchiveGAITable?'gai':'regular']+'</div></div>'+
        (gaiAllowed('archive')?'<div class="archive-view-switch"><button type="button" class="archive-toggle-icon">📄</button></div>':'');
      if(keepScrollLeft) {
        const keepWrapper=body.querySelector('.paper-scroll-wrapper');
        if(keepWrapper) keepWrapper.scrollLeft=keepScrollLeft;
      }
      archiveRenderedKey=sheetKey;
      // Указатель пересчитывается уже после восстановления позиции: повтор
      // того же листа на правом краю не должен показать стрелку снова.
      try { syncScrollHints(); } catch (_) {}
      // Плашка архива и история ревизий — отдельные секции модалки, их рисует
      // общий рендерер core/10. Этот замороженный просмотр подменяет
      // renderArchiveModalContent, поэтому без явного вызова секции оставались
      // пустыми. Хук вызывается всегда: без provenance он обязан очистить
      // прежний HTML, а не оставить данные прошлой записи.
      if(typeof window.__wtRenderArchiveMeta==='function'){
        window.__wtRenderArchiveMeta({id:archiveSnapshot.id,provenance:archiveSnapshot.provenance||null});
      }
      const button=body.querySelector('.archive-toggle-icon');
      if(button) {
        button.setAttribute('aria-pressed',String(viewingArchiveGAITable));
        disposeArchiveHold=bindHold(button,()=>window.toggleArchiveReportType(),()=>host.classList.contains('open')&&!!archiveSnapshot&&gaiAllowed('archive'));
      }
    }
    window.openArchiveModal=function(id) {
      if(!allowed('archive'))return;
      const record=state.archive.find(item=>item.id===id);
      if(!record)return;
      if(!host.classList.contains('open')) archiveOpener = document.activeElement;
      // Realtime list refresh calls this same entry point. Do not silently replace
      // the selected frozen record or reset its current regular/GAI choice.
      if(!archiveSnapshot || archiveSnapshot.id!==id || !host.classList.contains('open')) {
        if(viewer?.kind==='archive')closeViewer();
        archiveSnapshot=captureArchive(record); viewingArchiveGAITable=false;
        loadArchiveMaterialName(record);
      }
      viewingArchiveId=id; renderFrozenArchive(); host.classList.add('open');
      try { syncScrollHints(); } catch (_) {}
    };
    window.renderArchiveModalContent=function(record) {
      if(!allowed('archive') || !record)return;
      if(!archiveSnapshot || archiveSnapshot.id!==record.id){archiveSnapshot=captureArchive(record);loadArchiveMaterialName(record);}
      renderFrozenArchive();
    };
    window.toggleArchiveReportType=function() {
      if(!archiveSnapshot || !gaiAllowed('archive') || !host.classList.contains('open'))return;
      viewingArchiveGAITable=!viewingArchiveGAITable; renderFrozenArchive();
    };
    window.closeArchiveModal=function() {
      const opener = archiveOpener, closingId = viewingArchiveId;
      archiveOpener = null;
      if(viewer?.kind==='archive')closeViewer();
      disposeArchiveHold?.(); disposeArchiveHold=null; archiveSnapshot=null; archiveRenderedKey=null;
      if(typeof legacyClose==='function')legacyClose();
      else {host.classList.remove('open');viewingArchiveId=null;}
      if (typeof __wtFocusReturn === 'function') {
        __wtFocusReturn(opener, function () {
          if (closingId) {
            const items = document.querySelectorAll('[data-archive-id]');
            for (const item of items) if (item.dataset && item.dataset.archiveId === String(closingId)) return item;
          }
          return document.getElementById('nav-archive');
        });
      }
    };
    host.addEventListener('click',e=>{
      if(!e.target.closest('#archive-paper-wrapper .paper-report-container'))return;
      if(viewingArchiveGAITable&&!gaiAllowed('archive'))return;
      e.preventDefault();openViewer(host.querySelector('#archive-paper-wrapper .paper-report-container'),'archive');
    },true);

    // Both supported release entry names use the frozen date/type and paper.
    // The controls stay outside the paper, exactly as before.
    window.saveArchivePNG=window.exportArchivePNG=async function() {
      if(!archiveSnapshot || !allowed('archive') || (viewingArchiveGAITable&&!gaiAllowed('archive')))return;
      const selected=archiveSnapshot, gai=!!viewingArchiveGAITable;
      const source=host.querySelector('#archive-paper-wrapper .paper-report-container');
      if(!source) {showError('Экспорт изображения недоступен');return;}
      if(typeof window.html2pdf!=='function'){
        // Пункт 19 плана: библиотека экспорта грузится по требованию.
        if(window.__wtLazy){try{await window.__wtLazy.load('export');}catch(_){}}
        if(typeof window.html2pdf!=='function'){showError('Экспорт изображения недоступен');return;}
      }
      const sheet=clonePaper(source);
      sheet.style.width='max-content';sheet.style.maxWidth='none';
      const holder=document.createElement('div');
      holder.style.cssText='position:fixed;left:-100000px;top:0;width:max-content;background:#fdfdfd;pointer-events:none;z-index:-1';
      holder.append(sheet);document.body.append(holder);
      const button=host.querySelector('#archiveSavePngBtn,button[onclick="exportArchivePNG()"]');
      if(button?.disabled){holder.remove();return;}
      if(button)button.disabled=true;
      let worker;
      try {
        if(document.fonts?.ready)await Promise.race([document.fonts.ready,new Promise(resolve=>setTimeout(resolve,2500))]);
        const table=sheet.querySelector('.paper-table'),bounds=sheet.getBoundingClientRect();
        const width=Math.ceil(Math.max(1,sheet.scrollWidth,bounds.width,table?table.getBoundingClientRect().right-bounds.left+12:0));
        const height=Math.ceil(Math.max(1,sheet.scrollHeight,bounds.height));
        const scale=Math.min(2,Math.sqrt(16000000/(width*height)),8192/width,8192/height);
        worker=window.html2pdf().set({margin:0,pagebreak:{mode:[],before:[],after:[],avoid:[]},html2canvas:{scale,width,height,windowWidth:Math.max(window.innerWidth,width),windowHeight:Math.max(window.innerHeight,height),scrollX:0,scrollY:0,useCORS:true,logging:false,backgroundColor:'#fdfdfd'},jsPDF:{unit:'px',format:'a4'}}).from(sheet).toContainer().then(function(){
          this.prop.container.style.width=width+'px';this.prop.container.style.maxWidth='none';this.prop.container.style.height='auto';this.prop.container.style.overflow='visible';
        });
        const canvas=await worker.toCanvas().get('canvas');
        if(!canvas || canvas.width<width*scale*.97 || canvas.height<height*scale*.97)throw new Error('PNG получился обрезанным');
        const blob=await new Promise((resolve,reject)=>canvas.toBlob(result=>result?resolve(result):reject(new Error('Браузер не смог создать PNG')),'image/png'));
        const clean=value=>String(value||'').replace(/[\\/:*?"<>|\x00-\x1f]/g,'_');
        const pngName='samosval_working_test_archive_'+clean(selected.date)+(gai?'_gai':'')+'.png';
        // Сообщение об успехе выдаёт само сохранение: при отказе человек увидит
        // причину, а не «Отчёт PNG сохранён».
        if (typeof window.__saveBlobFile === 'function') {
          const saved=await window.__saveBlobFile(blob,pngName,'Отчёт PNG сохранён');
          if(!saved||saved.ok!==true)return;
        } else {
          const url=URL.createObjectURL(blob),link=document.createElement('a');
          link.href=url;link.download=pngName;
          document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);
          showToastEl('Отчёт PNG сохранён',false);
        }
      } catch(error) {
        // Сбой отрисовки PNG (canvas/html2pdf) — технический: сетевого слоя
        // здесь нет, validation/403/конфликта тоже. Это единственный вид
        // ошибки этого обработчика, поэтому отчёт помечаем явно. Пока общий
        // флаг AUTO_REPORT_ENABLED выключен (договор §1.1), вызов ничего не
        // отправляет и остаётся проводкой на случай разрешения владельца.
        console.warn('Archive PNG',error);showError('Не удалось сохранить PNG: '+error.message,{autoReport:true});
      }
      finally {worker?.prop?.overlay?.remove();holder.remove();if(button)button.disabled=false;}
    };
  }
  // Обёртка renderReport ставится после direction-ui: к этому моменту лист
  // уже разложен по направлениям, и геометрия крайней колонки окончательная.
  if (typeof window.renderReport === 'function' && !window.renderReport.__paperHintWrapped) {
    const originalRenderReport = window.renderReport;
    const wrappedRenderReport = function () {
      const result = originalRenderReport.apply(this, arguments);
      try { syncScrollHints(); } catch (_) {}
      return result;
    };
    wrappedRenderReport.__paperHintWrapped = true;
    window.renderReport = wrappedRenderReport;
  }
  try { syncScrollHints(); } catch (_) {}
})();
