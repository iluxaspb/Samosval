(function(){
  if (window.__fixLogDeleteV1) return;
  window.__fixLogDeleteV1 = true;

  // ===== Обновление overlay 📄 Лист, если открыт =====
  function refreshOverlayIfOpen() {
    const overlay = document.getElementById('report-viewer-overlay');
    if (!overlay) return;
    const paper = overlay.querySelector('.paper-report-container');
    if (!paper) return;
    if (!state || !state.shift) return;
    if (typeof buildReportHTML !== 'function') return;

    try {
      const objNameEl = paper.querySelector('.paper-object-name');
      const isGaiMode = objNameEl && objNameEl.textContent.includes('ГАИ');

      const logs = getLogs().filter(l => !!l.isGAI === isGaiMode);
      const activeLineIds = getActiveLineIds();

      const checkTTN = isGaiMode ? null : (id, logId) => {
        return state.truckStatus[id] && state.truckStatus[id].ttnStatus === true && state.truckStatus[id].ttnLogId === logId;
      };

      const html = buildReportHTML({
        objectName: (state.objects.find(o=>o.id===state.shift.objectId)?.name || state.shift.objectName),
        date: state.shift.startDate,
        logs: logs,
        activeLineIds: activeLineIds,
        type: isGaiMode ? 'gai' : 'regular',
        checkTTN: checkTTN
      });

      paper.innerHTML = html;
    } catch(e) {
      console.warn('[fix-log-delete] overlay refresh:', e);
    }
  }

  // ===== Перерисовать всё =====
  function forceRenderAll() {
    // На стендах с потоком снимков ответ на команду не форсирует Сводку:
    // её перерисует применённый снимок, и только если показанное изменилось
    // (core/09-reports.js:renderReportIfChanged). Без потока (B2/B3) — как
    // раньше, одной отрисовкой.
    if (typeof renderReportIfChanged === 'function' && window.__wtReportSnapshotStream) {
      try { renderReportIfChanged(); } catch(e) { console.warn(e); }
    } else if (typeof renderReport === 'function') { try { renderReport(); } catch(e) { console.warn(e); } }
    else { refreshOverlayIfOpen(); }
    if (typeof renderLine === 'function') { try { renderLine(); } catch(e) { console.warn(e); } }
    if (typeof renderHeaderStats === 'function') { try { renderHeaderStats(); } catch(e) { console.warn(e); } }
    if (typeof renderAnalytics === 'function') { try { renderAnalytics(true); } catch(e) { console.warn(e); } }
  }

  // ===== Переопределяем deleteLog =====
  // Запись ищется ДО вопроса: подтверждение показывает машину, время, объём и
  // точное действие (общий текст — core/03-formatting.js, deleteTripConfirmText).
  // Версия записи запоминается до вопроса и сверяется после подтверждения:
  // человек подтверждает показанную версию, поэтому изменённую запись не
  // удаляем, а просим проверить заново. Пропавшая запись даёт понятную ошибку.
  window.deleteLog = async function(id) {
    if (typeof requireEdit === 'function' && !requireEdit('edit_logs')) return;
    const opener = document.activeElement;
    const found = state.logs.find(l => l.id === id);
    if (!found) { if (typeof showError === 'function') showError('Рейс не найден'); return; }
    const before = typeof deleteTripVersion === 'function' ? deleteTripVersion(found) : null;
    // Общий текст подтверждения живёт в core/03-formatting.js. Проверка типа —
    // та же осторожность, что и у requireEdit/showError выше: файл должен
    // работать и в окружении без ядра (узкие стенды), где вопроса достаточно.
    const question = typeof deleteTripConfirmText === 'function'
      ? deleteTripConfirmText(found) : 'Удалить рейс из журнала?';
    if (!(await appConfirm(question))) return;
    const log = state.logs.find(l => l.id === id);
    if (!log) { if (typeof showError === 'function') showError('Рейс не найден'); return; }
    if (before && typeof deleteTripChangedMessage === 'function') {
      const changed = deleteTripChangedMessage(before, log);
      if (changed) { if (typeof showError === 'function') showError(changed); return; }
    }

    // Рабочая версия всегда NAS: удаление рейса — серверная команда Ubuntu.
    // «Отмена» окна «Войти в смену?» приходит как {outcome:'cancelled'}: рейс не
    // удалён, поэтому нет ни сообщения об успехе, ни ошибки, ни перерисовки.
    try{
      const result = await nasReportAction('report.delete',log);
      if (result && result.outcome === 'cancelled') return;
      forceRenderAll();
      if (typeof __wtFocusReturn === 'function') {
        __wtFocusReturn(opener, () => document.getElementById('nav-report'));
      }
      showToastEl('🗑 Рейс удалён: ' + (log.truckName || '') + ' (+' + (log.volume || 0) + ' м³)',false);
    }catch(e){showError(e.message);}
  };

  // ===== Правка рейса (edit) =====
  // Отдельная обёртка saveLogEdit больше не нужна: core/09-reports.js сам зовёт
  // renderReport() ровно один раз и только при подтверждённом успехе, а отмена
  // окна «Войти в смену?», отказ и ошибка не рисуют вообще. Прежние
  // setTimeout(forceRenderAll, 100/400) давали три лишние полные перерисовки
  // после каждого сохранения (и после отмены тоже) — они удалены.
  // features/direction-ui.js оборачивает window.saveLogEdit как раньше.

  // ===== Обёртка renderReport — обновляет overlay при каждом вызове =====
  // Overlay обновляется сразу, в том же вызове, без отложенного setTimeout:
  // один renderReport = одно обновление 📄 Лист, без «догоняющих» перерисовок.
  const origRenderReport = window.renderReport;
  if (origRenderReport) {
    window.renderReport = function() {
      const result = origRenderReport.apply(this, arguments);
      refreshOverlayIfOpen();
      return result;
    };
  }

  console.log('[fix-log-delete] ✅ Активен. Удаление рейсов синхронизировано с отчётом и overlay.');
})();