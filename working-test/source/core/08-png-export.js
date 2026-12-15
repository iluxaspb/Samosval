  function blobToBase64(blob) { return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1]); reader.onerror = reject; reader.readAsDataURL(blob); }); }
  async function generatePNGFromHTML(innerHtml) {
    // Пункт 19 плана: html2pdf отложен до первой выгрузки PNG.
    if (window.__wtLazy) { try { await window.__wtLazy.load('export'); } catch (error) { /* ниже сработает обычный отказ */ } }
    const deadline = (task, ms, message) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(message)), ms);
      Promise.resolve(task).then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
    });
    try { if (document.fonts && document.fonts.load) await deadline(Promise.all([document.fonts.load('700 18px Caveat'), document.fonts.load('400 18px Caveat'), document.fonts.ready]), 2000, 'Шрифт недоступен'); } catch(e) {}
    const wrapper = document.createElement('div'); wrapper.style.cssText = 'position:fixed;left:-99999px;top:0;width:1400px;background:#fdfdfd;padding:10px;z-index:-1;';
    const inner = document.createElement('div'); inner.className = 'paper-report-container'; inner.style.cssText = 'zoom:1;background:#fdfdfd;width:1400px;'; inner.innerHTML = innerHtml;
    wrapper.appendChild(inner); document.body.appendChild(wrapper);
    let worker;
    try {
      const width = Math.max(1400, inner.scrollWidth), height = Math.max(1, inner.scrollHeight);
      const scale = Math.min(2, Math.sqrt(16000000 / (width * height)), 16384 / Math.max(width, height));
      // Reuse the bundled rasterizer only: no PDF pages, A4 clipping or JPEG conversion.
      worker = html2pdf().set({ margin: 0, pagebreak: { mode: [], before: [], after: [], avoid: [] }, html2canvas: { scale, useCORS: true, logging: false, backgroundColor: '#fdfdfd', imageTimeout: 10000 } }).from(inner).toContainer().then(function () {
        this.prop.container.style.width = width + 'px';
        this.prop.container.style.height = 'auto';
        this.prop.container.style.margin = '0';
      });
      const canvas = await deadline(worker.toCanvas().get('canvas'), 45000, 'Не удалось подготовить PNG. Повторите выгрузку отчёта.');
      if (!canvas || !canvas.width || !canvas.height) throw new Error('Получено пустое изображение отчёта');
      return await deadline(new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Не удалось сохранить изображение отчёта')), 'image/png')), 15000, 'Сохранение PNG заняло слишком много времени');
    } finally {
      if (worker?.prop?.overlay?.parentNode) worker.prop.overlay.parentNode.removeChild(worker.prop.overlay);
      if (wrapper.parentNode) wrapper.parentNode.removeChild(wrapper);
    }
  }
  // Сохранение файла на устройство. В браузере — обычная ссылка-скачивание,
  // в APK — через мост оболочки: blob:-ссылки внутри WebView не скачиваются.
  // Поведение сайта и PWA не меняется: моста там нет.
  //
  // Результат записи возвращается вызывающему коду: {ok, reason}. Оболочка
  // отвечает строкой JSON ({"ok":true,...} либо {"ok":false,"code":...,"error":...}),
  // и именно этот ответ, а не сам факт вызова, решает, что увидит человек.
  // Сообщение об успехе показывает только этот код — один раз и только при
  // подтверждённой записи.
  const SAVE_ERRORS = {
    'empty': 'Файл пустой — сохранять нечего',
    'no-space': 'На телефоне не хватает места',
    'denied': 'Телефон запретил запись файла',
    'no-bridge': 'Сохранение недоступно: обновите приложение',
    'read': 'Не удалось прочитать файл',
    'io': 'Не удалось записать файл',
  };
  function saveErrorText(code, message) {
    // Конкретный машинный код важнее текста оболочки: он переводится на
    // понятный русский. Для общего «io» показываем причину от оболочки.
    if (code && code !== 'io' && SAVE_ERRORS[code]) return SAVE_ERRORS[code];
    if (message) return 'Не удалось сохранить файл: ' + message;
    return SAVE_ERRORS[code] || 'Не удалось сохранить файл';
  }
  function saveFailure(code, message) {
    const reason = saveErrorText(code, message);
    if (typeof showToastEl === 'function') showToastEl('⚠️ ' + reason, true);
    return {ok: false, reason, code: code || 'io'};
  }
  // Обычное скачивание ссылкой: работает в браузере, PWA и на сайте.
  function saveBlobViaLink(blob, filename) {
    const url = URL.createObjectURL(blob), link = document.createElement('a');
    link.href = url; link.download = filename; document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return {ok: true};
  }
  async function saveBlobFile(blob, filename, successHtml) {
    const bridge = typeof window !== 'undefined' ? window.SamosvalShell : null;
    const shell = typeof window !== 'undefined' ? window.SAMOSVAL_SHELL : null;
    if (bridge && typeof bridge.saveFile === 'function') {
      let base64 = '';
      try { base64 = await blobToBase64(blob); }
      catch (_) { return saveFailure('read'); }
      if (!base64) return saveFailure('empty');
      let answer;
      try { answer = bridge.saveFile(filename, base64, (blob && blob.type) || 'application/octet-stream'); }
      catch (e) { return saveFailure('io', e && e.message); }
      let result = null;
      try { result = typeof answer === 'string' ? JSON.parse(answer) : answer; } catch (_) { result = null; }
      if (!result || result.ok !== true) {
        return saveFailure((result && result.code) || 'io', result && result.error);
      }
      if (typeof showToastEl === 'function') showToastEl(successHtml || '✅ Сохранено в «Самосвал»', false);
      return {ok: true, uri: result.uri};
    }
    // Оболочка без моста: ссылка внутри WebView файл не сохраняет, поэтому
    // честно говорим об этом вместо ложного успеха.
    if (shell === 'apk') return saveFailure('no-bridge');
    return saveBlobViaLink(blob, filename);
  }
  window.__saveBlobFile = saveBlobFile;
  function downloadReportPNG(blob, filename, successHtml) { return saveBlobFile(blob, filename, successHtml); }

  // === STYLUS ===
  // Ручное рисование отключено; маркер раздела сохранён для проверки PNG.
  // === ОТЧЕТ HTML ===
  // Лист один и тот же для смены и для архива. Архив передаёт свои снимки
  // (имена машин на момент закрытия, отметки ТТН), живая сводка — ничего.
  function buildReportHTML({ objectName, date, logs, activeLineIds, type, checkTTN, isClosed = false, reportTtnStatus = null, truckLookup = null, statusLookup = null }) {
    const lookup = typeof truckLookup === 'function' ? truckLookup : findTruck;
    const filteredLogs = type === 'gai' ? logs.filter(l => l.isGAI) : logs.filter(l => !l.isGAI);
    const activeIds = (activeLineIds || []).filter(id => { const t = lookup(id); if (!t) return false; return type === 'gai' ? !!t.isGAI : !t.isGAI; });
    const truckIds = new Set(activeIds); filteredLogs.forEach(l => truckIds.add(l.truckId));
    const trucks = Array.from(truckIds).map(id => { const t = lookup(id); if (t) return t; const ref = filteredLogs.find(l => l.truckId === id); return { id, brand: (ref && ref.truckName) || 'Машина', number: '', defaultVol: 0 }; });
    const firstTime = {}; filteredLogs.forEach(l => { if (firstTime[l.truckId] === undefined || l.timestamp < firstTime[l.truckId]) firstTime[l.truckId] = l.timestamp; });
    trucks.sort((a, b) => ((firstTime[a.id] === undefined) - (firstTime[b.id] === undefined)) || ((firstTime[a.id] || 0) - (firstTime[b.id] || 0)) || String(a.id).localeCompare(String(b.id)));
    let maxTrips = 8; trucks.forEach(t => { const c = filteredLogs.filter(l => l.truckId === t.id).length; if (c > maxTrips) maxTrips = c; });
    const totalVol = filteredLogs.reduce((s, l) => s + l.volume, 0);
    let html = `<div class="paper-header"><div class="paper-object-name">Объект: ${escapeHtml(objectName || '—')}${type === 'gai' ? ' (ГАИ)' : ''}</div><div class="paper-date-vol-row"><div class="paper-report-title">${escapeHtml(date || '')}</div><div class="paper-total-info">${type === 'gai' ? `Всего рейсов ГАИ: <b>${filteredLogs.length}</b>` : `Общий объем: <b>${totalVol} м³</b>`}</div></div></div><table class="paper-table"><thead><tr><th>№</th><th style="text-align:left;">Самосвал</th>`;
    for (let i = 1; i <= maxTrips; i++) html += `<th>Рейс ${i}</th>`;
    html += `</tr></thead><tbody>`;
    trucks.forEach((t, idx) => {
      const tLogs = filteredLogs.filter(l => l.truckId === t.id).slice().sort((a,b)=>(Number(a.timestamp)||0)-(Number(b.timestamp)||0) || String(a.id||'').localeCompare(String(b.id||'')));
      const sum = tLogs.reduce((s, l) => s + l.volume, 0);
      let st = statusLookup ? (statusLookup[t.id] || {}) : (state.truckStatus[t.id] || {});
      let savedTtn = reportTtnStatus ? reportTtnStatus[t.id] : st.ttnStatus;
      // Живой лист: латинской D больше нет, статус «больше не приедет» — серверный флаг.
      // Закрытая смена (isClosed) сохраняет архивный резервный признак «рейсы есть, ТТН не забрана».
      let absent = !isClosed && st.noReturn === true;
      // ГАИ-лист дубликат по ТТН не печатает: у ГАИ-машин отметки ТТН нет,
      // иначе «Д» встала бы всем подряд.
      let archivedDup = type !== 'gai' && ((typeof window.__closedShiftDupEnabled === 'function' && window.__closedShiftDupEnabled())
        ? (isClosed && tLogs.length > 0 && savedTtn !== true && savedTtn !== 'pending')
        : (isClosed && tLogs.length > 0 && st.ttnStatus !== true));
      // Дубликат по ТТН в закрытой смене печатается той же схемой, что и
      // «больше не приедет» на живой линии: большая Д в графе сразу после
      // последнего рейса и маленькая красная Д у номера самосвала.
      let dupMark = absent || archivedDup;
      let absentBadge = dupMark ? '<span class="paper-absent-badge" title="Самосвал больше не приедет" aria-label="Самосвал больше не приедет">Д</span>' : '';
      const brandCell = type === 'gai' ? `${escapeHtml(t.brand)} <span class="paper-truck-volume">Рейсов: ${tLogs.length}</span>${t.number ? '' : absentBadge}` : `${escapeHtml(t.brand)} <span class="paper-truck-volume">${sum} м³ / ${tLogs.length} р</span>${t.number ? '' : absentBadge}`;
      html += `<tr><td style="font-weight:bold;">${idx + 1}</td><td class="truck-cell"><div class="paper-truck-brand">${brandCell}</div>${t.number ? renderRussianPlate(t.number) + absentBadge : ''}</td>`;
      for (let i = 0; i < maxTrips; i++) {
        const l = tLogs[i];
        if (l) {
          const isLast = (i === tLogs.length - 1);
          const cH = (checkTTN && checkTTN(t.id, l.id, isLast)) ? '<div class="hand-drawn-circle"></div>' : '';
          let commHtml = l.comment ? `<div style="font-size:10px; color:#c2410c; margin-top:2px; font-family:sans-serif; line-height:1.1;">${escapeHtml(l.comment)}</div>` : '';
          // Свободной клетки после последнего рейса нет — Д поверх последней клетки.
          const overMark = (dupMark && isLast && tLogs.length >= maxTrips) ? '<div class="paper-absent-mark overlay" title="Самосвал больше не приедет" aria-label="Самосвал больше не приедет">Д</div>' : '';
          html += `<td><div class="cell-content">${cH}<div class="paper-time">${escapeHtml(l.timeStr)}</div><div class="paper-trip-num">${i + 1}</div><div class="paper-author">${escapeHtml(resolveUserDisplayName(l.createdByEmail, l.createdBy))}</div>${commHtml}${overMark}</div></td>`;
        } else if (i === tLogs.length && dupMark) {
          html += '<td><div class="cell-content"><div class="paper-absent-mark" title="Самосвал больше не приедет" aria-label="Самосвал больше не приедет">Д</div></div></td>';
        } else if (type !== 'gai' && i === tLogs.length && st.ttnStatus === 'pending') {
          let dotHtml = st.arriveStatus ? `<div class="paper-time">${escapeHtml(st.arriveStatus)}</div><div class="paper-dot">•</div><div class="paper-author">${escapeHtml(resolveUserDisplayName(null, st.arriveBy))}</div>` : '';
          html += `<td><div class="cell-content"><div class="hand-drawn-circle"></div>${dotHtml}</div></td>`;
        } else if (type !== 'gai' && i === tLogs.length && st.arriveStatus) {
          html += `<td><div class="cell-content"><div class="paper-time">${escapeHtml(st.arriveStatus)}</div><div class="paper-dot">•</div><div class="paper-author">${escapeHtml(resolveUserDisplayName(null, st.arriveBy))}</div></div></td>`;
        } else html += '<td></td>';
      }
      html += '</tr>';
    });
    html += `</tbody></table>`;
    return html;
  }

  async function exportCurrentReportPNG(type) {
    if (!state.shift) { showError('Смена не начата'); return; }
    if (type === 'gai' && !hasPermission('view_gai_report')) { showError('Нет прав'); return; }
    const logs = getLogs().filter(l => type === 'gai' ? l.isGAI : !l.isGAI);
    if (!logs.length) { showError('Нет данных'); return; }
    try {
      showToastEl('⏳ Подготовка PNG...', false);
      const html = buildReportHTML({ objectName: objectTitle(state.shift.objectId,state.shift.objectName), date: state.shift.startDate, logs, activeLineIds: getActiveLineIds(), type, checkTTN: type === 'regular' ? (id, logId) => state.truckStatus[id] && state.truckStatus[id].ttnStatus === true && state.truckStatus[id].ttnLogId === logId : null });
      const blob = await generatePNGFromHTML(html);
      // Сообщение об успехе выдаёт само сохранение: при отказе записи человек
      // увидит причину, а не «PNG готов».
      await downloadReportPNG(blob, `report_${type}_${Date.now()}.png`, '✅ PNG готов');
    } catch(e) { showError('Ошибка PNG: ' + e.message); }
  }
  async function exportArchivePNG() {
    // Export the archive sheet that is currently displayed, not a re-sorted/rebuilt report.
    if (!hasTabAccess('archive') || !viewingArchiveId) return;
    const archiveId = viewingArchiveId;
    const isGAI = viewingArchiveGAITable;
    const archive = state.archive.find(s => s.id === archiveId);
    const modal = document.getElementById('archiveModal');
    const liveWrapper = modal?.querySelector('#modalArchiveBody #archive-paper-wrapper');
    const livePaper = liveWrapper?.querySelector('.paper-report-container');
    const button = modal?.querySelector('#archiveSavePngBtn, button[onclick="exportArchivePNG()"]');
    if (!archive || !livePaper) {
      showError('Экспорт изображения недоступен');
      return;
    }
    if (typeof window.html2pdf !== 'function') {
      // Пункт 19 плана: библиотека экспорта грузится по требованию.
      if (window.__wtLazy) { try { await window.__wtLazy.load('export'); } catch (error) { /* отказ ниже */ } }
      if (typeof window.html2pdf !== 'function') {
        showError('Экспорт изображения недоступен');
        return;
      }
    }

    // Snapshot before any await: the user may switch dates or report types while PNG renders.
    const snapshot = liveWrapper.cloneNode(true);
    const sheet = snapshot.querySelector('.paper-report-container');
    const scroller = snapshot.querySelector('.paper-scroll-wrapper');
    snapshot.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
    snapshot.style.width = 'max-content';
    snapshot.style.maxWidth = 'none';
    snapshot.style.height = 'auto';
    if (scroller) {
      scroller.style.width = 'max-content';
      scroller.style.maxWidth = 'none';
      scroller.style.overflow = 'visible';
      scroller.style.height = 'auto';
      scroller.style.margin = '0';
    }
    sheet.style.zoom = '1';
    sheet.style.transform = 'none';
    sheet.style.transition = 'none';
    sheet.style.width = 'max-content';
    sheet.style.maxWidth = 'none';

    const holder = document.createElement('div');
    holder.style.cssText = 'position:fixed;left:-100000px;top:0;width:max-content;background:#fdfdfd;pointer-events:none;z-index:-1';
    holder.appendChild(snapshot);
    document.body.appendChild(holder);
    if (button) button.disabled = true;
    let worker;
    try {
      if (document.fonts?.ready) await Promise.race([
        document.fonts.ready, new Promise(resolve => setTimeout(resolve, 2500))
      ]);
      const table = snapshot.querySelector('.paper-table');
      const rootBounds = snapshot.getBoundingClientRect();
      const width = Math.ceil(Math.max(
        1, snapshot.scrollWidth, rootBounds.width, sheet.scrollWidth,
        table ? table.getBoundingClientRect().right - rootBounds.left + 12 : 0
      ));
      const height = Math.ceil(Math.max(1, snapshot.scrollHeight, rootBounds.height));
      // Fit very wide/long reports inside browser canvas limits without dropping trips.
      const scale = Math.min(2, Math.sqrt(16000000 / (width * height)), 8192 / width, 8192 / height);
      worker = window.html2pdf().set({
        margin: 0,
        pagebreak: { mode: [], before: [], after: [], avoid: [] },
        html2canvas: {
          scale, width, height, windowWidth: Math.max(window.innerWidth, width),
          windowHeight: Math.max(window.innerHeight, height),
          scrollX: 0, scrollY: 0, useCORS: true, logging: false, backgroundColor: '#fdfdfd'
        },
        jsPDF: { unit: 'px', format: 'a4' }
      }).from(snapshot).toContainer().then(function () {
        // html2pdf normally constrains its intermediate container to A4 width.
        // The PNG must instead cover the full rendered archive table.
        this.prop.container.style.width = width + 'px';
        this.prop.container.style.maxWidth = 'none';
        this.prop.container.style.height = 'auto';
        this.prop.container.style.overflow = 'visible';
      });
      const canvas = await worker.toCanvas().get('canvas');
      if (!canvas || canvas.width < width * scale * 0.97 ||
          canvas.height < height * scale * 0.97) {
        throw new Error('PNG получился обрезанным');
      }
      const blob = await new Promise((resolve, reject) =>
        canvas.toBlob(result => result ? resolve(result) : reject(new Error('Браузер не смог создать PNG')), 'image/png')
      );
      const safeName = String(archive.objectName || 'Объект').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 70);
      const safeDate = String(archive.date || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
      const url = URL.createObjectURL(blob), link = document.createElement('a');
      link.href = url;
      link.download = safeName + '_' + safeDate + (isGAI ? '_ГАИ' : '') + '.png';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      showToastEl('Отчёт PNG сохранён', false);
    } catch (e) {
      console.warn('Archive PNG', e);
      showError('Не удалось сохранить PNG: ' + e.message);
    } finally {
      if (worker?.prop?.overlay?.parentNode) worker.prop.overlay.remove();
      holder.remove();
      if (button) button.disabled = false;
    }
  }
  // === АВТОНОМНЫЕ СТИЛИ ОФЛАЙН-ЭКСПОРТА (№37 FIX1) ===
  // html2canvas клонирует документ в about:blank-iframe, которым не управляет
  // service worker. Из-за этого в копии снова запрашивались @import
  // caveat.css (style-04.css) и link[data-tabel-v2-css] workspace.css.
  // Перед клонированием (лениво, при первой выгрузке) переводим только эти
  // два известных ресурса в автономный вид: шрифты — в data-URL из уже
  // загруженных файлов, правила workspace — во встроенный style с теми же
  // media и позицией. Vendor, SW, стартовый HTML и остальные ссылки не
  // трогаем; ошибки не прячем.
  (function () {
    const fontDataUrlCache = new Map();
    let prepareInFlight = null;
    let inlinedCaveatCss = '';

    function blobToDataUrl(blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error || new Error('Не удалось прочитать шрифт'));
        reader.readAsDataURL(blob);
      });
    }

    function caveatImportRule(style) {
      let rules;
      try { rules = style.sheet && style.sheet.cssRules; } catch (_) { return null; }
      if (!rules) return null;
      for (const rule of Array.from(rules)) {
        if (rule.type !== 3) continue; // CSSRule.IMPORT_RULE
        let url;
        try { url = new URL(rule.href || '', document.baseURI); } catch (_) { continue; }
        if (/\/working-test\/vendor\/caveat\.css$/i.test(url.pathname)) return rule;
      }
      return null;
    }

    function waitForSheet(getter, timeoutMs) {
      return new Promise((resolve) => {
        const started = Date.now();
        const tick = () => {
          let sheet = null;
          try { sheet = getter(); } catch (_) { sheet = null; }
          if (sheet) {
            try {
              const rules = sheet.cssRules;
              if (rules && rules.length) { resolve(sheet); return; }
            } catch (_) { /* недоступные правила — как раньше, ошибка видна */ }
          }
          if (Date.now() - started >= timeoutMs) { resolve(null); return; }
          setTimeout(tick, 25);
        };
        tick();
      });
    }

    async function fontUrlToDataUrl(rawUrl, baseHref) {
      const absolute = new URL(rawUrl, baseHref).href;
      if (fontDataUrlCache.has(absolute)) return fontDataUrlCache.get(absolute);
      const response = await fetch(absolute);
      if (!response.ok) throw new Error('Не удалось загрузить шрифт ' + absolute + ' (' + response.status + ')');
      const dataUrl = await blobToDataUrl(await response.blob());
      fontDataUrlCache.set(absolute, dataUrl);
      return dataUrl;
    }

    async function inlineUrlsInCss(text, baseHref) {
      const re = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/gi;
      let out = '';
      let last = 0;
      let match;
      while ((match = re.exec(text))) {
        const raw = String(match[1] ?? match[2] ?? match[3] ?? '').trim();
        if (!raw || /^data:/i.test(raw)) continue;
        out += text.slice(last, match.index);
        const dataUrl = await fontUrlToDataUrl(raw, baseHref);
        out += 'url("' + dataUrl + '")';
        last = re.lastIndex;
      }
      return out + text.slice(last);
    }

    async function inlineCaveatSheet(sheet, baseHref) {
      const parts = [];
      for (const rule of Array.from(sheet.cssRules)) {
        parts.push(await inlineUrlsInCss(rule.cssText, baseHref));
      }
      return parts.join('\n');
    }

    function replaceCaveatImportText(text, importHref, replacement) {
      const re = /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)|"([^"]*)"|'([^']*)')[^;]*;/gi;
      let replaced = false;
      const next = text.replace(re, (match, a, b, c, d, e) => {
        const raw = String(a || b || c || d || e || '').trim();
        let abs = raw;
        try { abs = new URL(raw, document.baseURI).href; } catch (_) { /* оставить как есть */ }
        if (abs !== importHref && !/\/working-test\/vendor\/caveat\.css$/i.test(abs)) return match;
        replaced = true;
        return replacement;
      });
      return replaced ? next : null;
    }

    async function prepareCaveatStyle(style) {
      const rule = caveatImportRule(style);
      if (!rule) return;
      const sheet = await waitForSheet(() => rule.styleSheet, 3000);
      if (!sheet) throw new Error('Не удалось подготовить шрифт Caveat к выгрузке');
      const baseHref = sheet.href || rule.href || new URL('./working-test/vendor/caveat.css', document.baseURI).href;
      const inlined = await inlineCaveatSheet(sheet, baseHref);
      if (!inlined) throw new Error('Не удалось подготовить шрифт Caveat к выгрузке');
      const importHref = rule.href || baseHref;
      const next = replaceCaveatImportText(style.textContent, importHref, inlined);
      if (next === null) throw new Error('Не удалось заменить @import Caveat в стилях');
      inlinedCaveatCss = inlined;
      style.textContent = next;
    }

    async function prepareWorkspaceLink(link) {
      if (!link.isConnected || !link.parentNode) return;
      const sheet = await waitForSheet(() => link.isConnected ? link.sheet : null, 3000);
      if (!sheet) throw new Error('Не удалось подготовить стили табеля к выгрузке');
      let rules;
      try { rules = Array.from(sheet.cssRules); }
      catch (error) { throw new Error('Не удалось прочитать стили табеля: ' + (error && error.message || error)); }
      if (!rules.length) throw new Error('Стили табеля пусты');
      const style = document.createElement('style');
      for (const attr of Array.from(link.attributes)) {
        if (/^(rel|href|crossorigin|integrity|referrerpolicy|as)$/i.test(attr.name)) continue;
        style.setAttribute(attr.name, attr.value);
      }
      style.setAttribute('data-tabel-v2-css', '');
      style.textContent = rules.map(rule => rule.cssText).join('\n');
      link.parentNode.replaceChild(style, link);
    }

    async function prepareWorkspaceLinks() {
      const links = Array.from(document.querySelectorAll('link[data-tabel-v2-css]'));
      for (const link of links) await prepareWorkspaceLink(link);
    }

    function ensureAutonomousStyles() {
      if (prepareInFlight) return prepareInFlight;
      const run = (async () => {
        for (const style of Array.from(document.querySelectorAll('style'))) {
          await prepareCaveatStyle(style);
        }
        await prepareWorkspaceLinks();
      })();
      prepareInFlight = run;
      run.then(() => { if (prepareInFlight === run) prepareInFlight = null; },
               () => { if (prepareInFlight === run) prepareInFlight = null; });
      return run;
    }

    // Страховка на случай, если ссылка или стиль появились уже после
    // подготовки родителя: в копии документа не оставляем сетевых ссылок.
    function fixCloneDocument(doc) {
      if (!doc) return;
      if (inlinedCaveatCss) {
        for (const style of Array.from(doc.querySelectorAll('style'))) {
          if (!/caveat\.css/i.test(style.textContent || '')) continue;
          const next = replaceCaveatImportText(style.textContent, '', inlinedCaveatCss);
          if (next !== null) style.textContent = next;
        }
      }
      let wsRules = null;
      const parentStyle = document.querySelector('style[data-tabel-v2-css]');
      if (parentStyle) wsRules = parentStyle.textContent;
      else {
        const parentLink = document.querySelector('link[data-tabel-v2-css]');
        if (parentLink && parentLink.sheet) {
          try { wsRules = Array.from(parentLink.sheet.cssRules).map(rule => rule.cssText).join('\n'); } catch (_) { wsRules = null; }
        }
      }
      if (wsRules) {
        for (const link of Array.from(doc.querySelectorAll('link[data-tabel-v2-css]'))) {
          if (!link.parentNode) continue;
          const style = doc.createElement('style');
          for (const attr of Array.from(link.attributes)) {
            if (/^(rel|href|crossorigin|integrity|referrerpolicy|as)$/i.test(attr.name)) continue;
            style.setAttribute(attr.name, attr.value);
          }
          style.setAttribute('data-tabel-v2-css', '');
          style.textContent = wsRules;
          link.parentNode.replaceChild(style, link);
        }
      }
      for (const style of Array.from(doc.querySelectorAll('style'))) {
        if (/@import[^;]*caveat\.css/i.test(style.textContent || '')) {
          throw new Error('В копии документа остался @import Caveat');
        }
      }
      if (doc.querySelector('link[data-tabel-v2-css]')) {
        throw new Error('В копии документа осталась ссылка на стили табеля');
      }
    }

    function wrapOnclone(worker) {
      const opt = worker && worker.opt;
      if (!opt) return;
      const h2c = opt.html2canvas || (opt.html2canvas = {});
      if (h2c.__wtExportAutonomyWrapped) return;
      const userOnclone = typeof h2c.onclone === 'function' ? h2c.onclone : null;
      const wrapped = async function (doc) {
        try {
          fixCloneDocument(doc);
          if (doc && doc.fonts && doc.fonts.load) {
            await Promise.all([
              doc.fonts.load('400 24px Caveat'),
              doc.fonts.load('700 24px Caveat')
            ]);
            const parentHasCaveat = !!(document.fonts && Array.from(document.fonts).some(face => /Caveat/i.test(face.family)));
            const hasCaveat = Array.from(doc.fonts).some(face => /Caveat/i.test(face.family));
            if ((parentHasCaveat || hasCaveat) && (!hasCaveat || !doc.fonts.check('400 24px Caveat') || !doc.fonts.check('700 24px Caveat'))) {
              throw new Error('Шрифт Caveat не загрузился в копии документа');
            }
          }
          if (userOnclone) return await userOnclone.call(this, doc);
        } catch (error) {
          // html2canvas не убирает свой iframe при ошибке onclone — убираем
          // сами, чтобы повторная выгрузка шла на чистой странице.
          try {
            const frame = doc && doc.defaultView && doc.defaultView.frameElement;
            if (frame && frame.classList && frame.classList.contains('html2canvas-container') && frame.parentNode) {
              frame.parentNode.removeChild(frame);
            }
          } catch (_) {}
          throw error;
        }
      };
      wrapped.__wtExportAutonomyWrapped = true;
      h2c.onclone = wrapped;
    }

    function installExportAutonomy() {
      if (typeof window.html2pdf !== 'function') return false;
      const Worker = window.html2pdf.Worker;
      const proto = Worker && Worker.prototype;
      if (!proto || typeof proto.toCanvas !== 'function') return false;
      if (proto.toCanvas.__wtExportAutonomy) return true;
      const originalToCanvas = proto.toCanvas;
      const wrappedToCanvas = function () {
        const self = this;
        const args = arguments;
        return this.then(function () {
          return ensureAutonomousStyles().then(() => {
            wrapOnclone(this);
            return originalToCanvas.apply(this, args);
          });
        }).catch(function (error) {
          try {
            if (self && self.prop && self.prop.overlay && self.prop.overlay.parentNode) {
              self.prop.overlay.parentNode.removeChild(self.prop.overlay);
            }
          } catch (_) {}
          throw error;
        });
      };
      wrappedToCanvas.__wtExportAutonomy = true;
      proto.toCanvas = wrappedToCanvas;
      return true;
    }

    // Штатный путь может продолжить работу и при ошибке load('export'),
    // если window.html2pdf уже доступен (bug-report.js:358). Поэтому
    // установка не зависит от события: она повторяется после любого исхода
    // загрузки и не теряет исходную ошибку загрузчика.
    function hookLazyLoader() {
      const lazy = window.__wtLazy;
      if (!lazy || typeof lazy.load !== 'function' || lazy.load.__wtExportAutonomy) return;
      const originalLoad = lazy.load;
      const wrappedLoad = function () {
        let result;
        try { result = originalLoad.apply(this, arguments); }
        catch (error) { installExportAutonomy(); throw error; }
        if (result && typeof result.then === 'function') {
          return result.then(function (value) { installExportAutonomy(); return value; },
                             function (error) { installExportAutonomy(); throw error; });
        }
        installExportAutonomy();
        return result;
      };
      wrappedLoad.__wtExportAutonomy = true;
      lazy.load = wrappedLoad;
    }

    installExportAutonomy();
    hookLazyLoader();
    window.__wtEnsureExportAutonomy = installExportAutonomy;
    document.addEventListener('wt-lazy-loaded', function (event) {
      if (event && event.detail && event.detail.group === 'export') installExportAutonomy();
    });
    document.addEventListener('wt-lazy-failed', function (event) {
      if (event && event.detail && event.detail.group === 'export') installExportAutonomy();
    });
  })();

  // === ОТЧЕТЫ РЕНДЕР ===
