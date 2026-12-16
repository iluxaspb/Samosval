  // Аудит 106, п.30: две различимые кнопки записи журнала. Разметка одна для
  // активной смены и для журнала восстановленных смен; показ по-прежнему решают
  // права в renderReport (в объединённом журнале offlinePending без кнопок).
  let editLogReturn = null;
  function logActionButton(id, action) {
    const nodes = document.querySelectorAll('#logsContainer [data-log-id][data-log-action="' + action + '"]');
    for (const node of nodes) if (node.dataset && node.dataset.logId === String(id)) return node;
    return null;
  }
  function logActionsHtml(l) {
    const id = escapeHtml(String(l.id));
    return `<div class="log-actions"><button type="button" class="btn-edit" data-log-id="${id}" data-log-action="edit" onclick="openEditLog('${l.id}')" aria-label="Изменить рейс" title="Изменить рейс">Изменить</button><button type="button" class="btn-del" data-log-id="${id}" data-log-action="delete" onclick="deleteLog('${l.id}')" aria-label="Удалить рейс" title="Удалить рейс">Удалить</button></div>`;
  }
  // ===== П.17/№42: одна отрисовка Сводки на результат =====
  // Что именно показано в «Сводке» и на её Листе, запоминаем подписью
  // содержимого. Ревизии для этого не годятся: revisions.logs — это число
  // записей, shiftRevision — версия смены (server/src/shift-read-v2.mjs:440,
  // 478–484), а правка только материала приходит с теми же номерами
  // (40-shift-contexts.js:347–357 принимает равную ревизию).
  let lastReportSignature = null;
  // Сводка живёт на своей вкладке. Пока она скрыта, опрос не читает
  // офлайн-журнал и ничего не перерисовывает: при возврате на вкладку её
  // рисует обычный renderAll. Узкие стенды без вкладок (нет .tab-content)
  // ведут себя как раньше.
  function reportTabIsActive() {
    const active = document.querySelector('.tab-content.active');
    if (!active) return true;
    return active.id === 'tab-report';
  }
  function reportViewSignature(logs) {
    const row = (l) => [l.id, l.truckId, l.truckName, l.volume, l.isGAI ? 1 : 0,
      l.timeStr, l.comment || '', l.createdBy || '', l.createdByEmail || '',
      l.timestamp || 0, l.offlinePending ? 1 : 0,
      l.destination ? [l.destination.mode || '', l.destination.label || ''] : ['', ''],
      typeof l.material === 'string' ? l.material.trim() : (l.material || '')];
    const shift = state.shift || {};
    const statuses = Object.keys(state.truckStatus || {}).sort().map((id) => {
      const st = state.truckStatus[id] || {};
      return [id, st.onLine ? 1 : 0, st.noReturn ? 1 : 0, String(st.ttnStatus),
        st.ttnLogId || '', st.arriveStatus || '', st.arriveBy || ''];
    });
    const trucks = (state.trucks || []).map((t) => [t.id, t.brand || '', t.number || '',
      t.defaultVol || 0, t.isGAI ? 1 : 0]);
    const restored = (state.restoredShifts || []).map((r) => [r.shift && r.shift.id, (r.logs || []).map(row)]);
    const perms = typeof hasPermission === 'function'
      ? [hasPermission('edit_logs') ? 1 : 0, hasPermission('view_gai_report') ? 1 : 0,
        hasPermission('close_shift') ? 1 : 0]
      : [];
    return JSON.stringify([shift.shiftId || shift.id || '', shift.objectId || '',
      shift.objectName || '', shift.startDate || '', (logs || []).map(row),
      statuses, trucks, restored, showGAITable ? 1 : 0, perms]);
  }
  // Возврат прокрутки и фокуса после перерисовки журнала. Фокус на кнопке
  // записи после замены innerHTML браузер переводит на body: возвращаем его
  // на то же действие того же рейса (03-formatting.js:__wtFocusReturn), но
  // только когда человек не выбрал ничего нового и окно поверх не открыто.
  function finishReportPaint(journal, focusBefore, scrollBefore, focusInJournal, logs) {
    if (journal && scrollBefore && journal.scrollTop !== scrollBefore) journal.scrollTop = scrollBefore;
    if (focusInJournal && focusBefore && !focusBefore.isConnected
        && document.activeElement === document.body && typeof __wtFocusReturn === 'function') {
      __wtFocusReturn(focusBefore, () => document.getElementById('nav-report'));
    }
    lastReportSignature = reportViewSignature(logs);
  }
  // Перерисовать Сводку, только если показанное изменилось. Возвращает true,
  // если отрисовка была. Подпись считается один раз — по журналу, который
  // сейчас показан (включая ожидающие рейсы: их видно в журнале и в объёме).
  function renderReportIfChanged() {
    if (typeof hasTabAccess === 'function' && !hasTabAccess('report')) return false;
    if (!reportTabIsActive()) return false;
    const logs = typeof getLogs === 'function' ? getLogs() : [];
    if (lastReportSignature !== null && reportViewSignature(logs) === lastReportSignature) return false;
    return renderReport(logs);
  }
  // Путь ответа на команду. На стендах с потоком снимков (маркер ставит
  // 19-navigation.js) перерисовку решает содержимое: снимок придёт отдельно.
  // Без потока (узкие стенды B2/B3) ответ обновляет Сводку сам, как раньше.
  function renderReportAfterResult() {
    if (typeof renderReportIfChanged === 'function'
      && typeof window !== 'undefined' && window.__wtReportSnapshotStream) {
      return renderReportIfChanged();
    }
    return renderReport();
  }
  function renderReport(prefetchedLogs) {
    if (!hasTabAccess('report')) return false; // === SECURITY ===
    const journal = document.getElementById('logsContainer');
    const focusBefore = document.activeElement;
    const scrollBefore = journal && typeof journal.scrollTop === 'number' ? journal.scrollTop : 0;
    const focusInJournal = !!(journal && journal.contains && journal.contains(focusBefore));
    if (!hasPermission('view_gai_report')) showGAITable = false;
    let pO = document.getElementById('paperObjectName'), pD = document.getElementById('paperDateTitle'), pV = document.getElementById('paperTotalVolume');
    let mB = document.getElementById('matrixTableBody'), mH = document.getElementById('matrixTableHeadRow'), lC = document.getElementById('logsContainer');
    let gaiO = document.getElementById('gaiObjectName'), gaiD = document.getElementById('gaiDateTitle'), gaiV = document.getElementById('gaiTotalTrips');
    let gaiB = document.getElementById('gaiTableBody'), gaiH = document.getElementById('gaiTableHeadRow');
    document.getElementById('paperReportWrapper').style.display = showGAITable ? 'none' : 'block';
    document.getElementById('gaiReportWrapper').style.display = showGAITable ? 'block' : 'none';
    document.getElementById('toggleReportBtn').textContent = '📄';
    pO.textContent = 'Объект: ' + (state.shift ? objectTitle(state.shift.objectId,state.shift.objectName) : '—'); pD.textContent = state.shift ? state.shift.startDate : '';
    gaiO.textContent = 'Объект: ' + (state.shift ? objectTitle(state.shift.objectId,state.shift.objectName) : '—'); gaiD.textContent = state.shift ? state.shift.startDate : '';
    if (!state.shift) { mB.innerHTML = '<tr><td colspan="11" style="text-align:center;">Нет смены</td></tr>'; gaiB.innerHTML = '<tr><td colspan="11" style="text-align:center;">Нет смены</td></tr>';
      // Линия закрыта, но восстановленная смена остаётся: её рейсы редактируются.
      const restOnly=(state.restoredShifts||[]).flatMap(r=>r.logs||[]);let canEditR=hasPermission('edit_logs');
      lC.innerHTML = restOnly.length ? restOnly.map(l=>{
        let a = resolveUserDisplayName(l.createdByEmail, l.createdBy); let au = a ? ` · 👤 ${escapeHtml(a)}` : '';
        let volHtml = l.isGAI ? '<span style="color:#94a3b8;">(Рейс)</span>' : `<span style="color:var(--success);">+${l.volume} м³</span>`;
        let commHtml = l.comment ? `<div class="log-comment">💬 ${escapeHtml(l.comment)}</div>` : '';
        return `<div class="log-item"><div><div class="log-info">${truckLabelHtml(l.truckId, l.truckName)} — ${volHtml}</div><div class="log-meta">${escapeHtml(l.timeStr)}${au}</div>${commHtml}</div>${canEditR?logActionsHtml(l):''}</div>`;
      }).join('') : '<div class="empty-state">Нет рейсов</div>';
      pV.textContent='0 м³'; gaiV.textContent='0'; renderRestoredShifts();
      finishReportPaint(journal, focusBefore, scrollBefore, focusInJournal, []);
      return true; }
    let logs = prefetchedLogs || getLogs(); let stdLogs = logs.filter(l=>!l.isGAI); let gaiLogs = logs.filter(l=>l.isGAI);
    let totV = stdLogs.reduce((s,l)=>s+l.volume,0); pV.textContent = totV + ' м³';
    let aIds = getActiveLineIds().filter(id => { let t = findTruck(id); return t && !t.isGAI; });
    let tIds = new Set(aIds); stdLogs.forEach(l=>tIds.add(l.truckId));
    let rTrucks = Array.from(tIds).map(id=>{ let f=findTruck(id); return f?f:{id, brand:'Машина', number:'', defaultVol:0}; });
    let fTime = {}; stdLogs.forEach(l=>{ if(fTime[l.truckId]===undefined || l.timestamp<fTime[l.truckId]) fTime[l.truckId]=l.timestamp; });
    // Эталон «Сводка»: первым идёт самосвал с самой ранней погрузкой; машины без рейсов — внизу.
    rTrucks.sort((a,b)=> ((fTime[a.id] === undefined) - (fTime[b.id] === undefined)) || ((fTime[a.id]||0) - (fTime[b.id]||0)) || String(a.id).localeCompare(String(b.id)));
    let maxT = 8; rTrucks.forEach(t=>{ let c=stdLogs.filter(l=>l.truckId===t.id).length; if(c>maxT) maxT=c; });
    let hHtml = '<th>№</th><th style="text-align:left;">Самосвал</th>'; for(let i=1; i<=maxT; i++) hHtml += `<th>Рейс ${i}</th>`; mH.innerHTML = hHtml;
    mB.innerHTML = rTrucks.map((t, idx)=>{
      let tL = stdLogs.filter(l=>l.truckId===t.id).slice().sort((a,b)=>(Number(a.timestamp)||0)-(Number(b.timestamp)||0) || String(a.id||'').localeCompare(String(b.id||''))), st = state.truckStatus[t.id]||{}, sum = tL.reduce((s,l)=>s+l.volume,0);
      let absent = st.noReturn === true;
      let cells = '';
      for(let i=0; i<maxT; i++) {
        if(tL[i]) {
          let cH = (st.ttnStatus === true && st.ttnLogId === tL[i].id) ? '<div class="hand-drawn-circle"></div>' : '';
          let commHtml = tL[i].comment ? `<div style="font-size:10px; color:#c2410c; margin-top:2px; font-family:sans-serif; line-height:1.1;">${escapeHtml(tL[i].comment)}</div>` : '';
          // Свободной клетки после последнего рейса нет (рейсов ровно maxT) —
          // Д рисуется поверх последней клетки, ширина таблицы не меняется.
          let overMark = (absent && i === tL.length - 1 && tL.length >= maxT) ? '<div class="paper-absent-mark overlay" title="Самосвал больше не приедет" aria-label="Самосвал больше не приедет">Д</div>' : '';
          cells += `<td><div class="cell-content">${cH}<div class="paper-time">${escapeHtml(tL[i].timeStr)}${tL[i].offlinePending?` <span title="Рейс сохранён на устройстве" style="color:#d97706;font-size:10px">☁</span>`:''} </div><div class="paper-trip-num">${i+1}</div><div class="paper-author">${escapeHtml(resolveUserDisplayName(tL[i].createdByEmail, tL[i].createdBy))}</div>${commHtml}${overMark}</div></td>`;
        }
        else if(i===tL.length && absent) cells += '<td><div class="cell-content"><div class="paper-absent-mark" title="Самосвал больше не приедет" aria-label="Самосвал больше не приедет">Д</div></div></td>';
        else if(i===tL.length && st.ttnStatus === 'pending') {
          let dotHtml = st.arriveStatus ? `<div class="paper-time">${escapeHtml(st.arriveStatus)}</div><div class="paper-dot">•</div><div class="paper-author">${escapeHtml(resolveUserDisplayName(null, st.arriveBy))}</div>` : '';
          cells += `<td><div class="cell-content"><div class="hand-drawn-circle"></div>${dotHtml}</div></td>`;
        }
        else if(i===tL.length && st.arriveStatus) cells += `<td><div class="cell-content"><div class="paper-time">${escapeHtml(st.arriveStatus)}</div><div class="paper-dot">•</div><div class="paper-author">${escapeHtml(resolveUserDisplayName(null, st.arriveBy))}</div></div></td>`;
        else cells += '<td></td>';
      }
      let absentBadge = absent ? '<span class="paper-absent-badge" title="Самосвал больше не приедет" aria-label="Самосвал больше не приедет">Д</span>' : '';
      return `<tr><td style="font-weight:bold;">${idx+1}</td><td class="truck-cell"><div class="paper-truck-brand">${escapeHtml(t.brand)} <span class="paper-truck-volume">${sum} м³ / ${tL.length} р</span>${t.number?'':absentBadge}</div>${t.number?renderRussianPlate(t.number)+absentBadge:''}</td>${cells}</tr>`;
    }).join('');
    gaiV.textContent = gaiLogs.length;
    let gaiLineIds = getActiveLineIds().filter(id => { let t = findTruck(id); return t && t.isGAI; });
    let gaiTIds = new Set(gaiLineIds); gaiLogs.forEach(l=>gaiTIds.add(l.truckId));
    let gaiTrucks = Array.from(gaiTIds).map(id=>{ let f=findTruck(id); return f?f:{id, brand:'Машина', number:'', defaultVol:0}; });
    let gaiFirstTime = {}; gaiLogs.forEach(l=>{ if(gaiFirstTime[l.truckId]===undefined || l.timestamp<gaiFirstTime[l.truckId]) gaiFirstTime[l.truckId]=l.timestamp; });
    gaiTrucks.sort((a,b)=> ((gaiFirstTime[a.id] === undefined) - (gaiFirstTime[b.id] === undefined)) || ((gaiFirstTime[a.id]||0) - (gaiFirstTime[b.id]||0)) || String(a.id).localeCompare(String(b.id)));
    let gaiMaxT = 8; gaiTrucks.forEach(t=>{ let c=gaiLogs.filter(l=>l.truckId===t.id).length; if(c>gaiMaxT) gaiMaxT=c; });
    let gaiHHtml = '<th>№</th><th style="text-align:left;">Самосвал</th>'; for(let i=1; i<=gaiMaxT; i++) gaiHHtml += `<th>Рейс ${i}</th>`; gaiH.innerHTML = gaiHHtml;
    gaiB.innerHTML = gaiTrucks.map((t, idx)=>{
      let tL = gaiLogs.filter(l=>l.truckId===t.id).slice().sort((a,b)=>(Number(a.timestamp)||0)-(Number(b.timestamp)||0) || String(a.id||'').localeCompare(String(b.id||'')));
      let st = state.truckStatus[t.id] || {};
      let absent = st.noReturn === true;
      let cells = '';
      for(let i=0; i<gaiMaxT; i++) {
        if(tL[i]) {
          let commHtml = tL[i].comment ? `<div style="font-size:10px; color:#c2410c; margin-top:2px; font-family:sans-serif; line-height:1.1;">${escapeHtml(tL[i].comment)}</div>` : '';
          // Свободной клетки после последнего рейса нет — Д поверх последней клетки.
          let overMark = (absent && i === tL.length - 1 && tL.length >= gaiMaxT) ? '<div class="paper-absent-mark overlay" title="Самосвал больше не приедет" aria-label="Самосвал больше не приедет">Д</div>' : '';
          cells += `<td><div class="cell-content"><div class="paper-time">${escapeHtml(tL[i].timeStr)}${tL[i].offlinePending?` <span title="Рейс сохранён на устройстве" style="color:#d97706;font-size:10px">☁</span>`:''} </div><div class="paper-trip-num">${i+1}</div><div class="paper-author">${escapeHtml(resolveUserDisplayName(tL[i].createdByEmail, tL[i].createdBy))}</div>${commHtml}${overMark}</div></td>`;
        }
        else if(i===tL.length && absent) cells += '<td><div class="cell-content"><div class="paper-absent-mark" title="Самосвал больше не приедет" aria-label="Самосвал больше не приедет">Д</div></div></td>';
        else cells += '<td></td>';
      }
      let absentBadge = absent ? '<span class="paper-absent-badge" title="Самосвал больше не приедет" aria-label="Самосвал больше не приедет">Д</span>' : '';
      return `<tr><td style="font-weight:bold;">${idx+1}</td><td class="truck-cell"><div class="paper-truck-brand">${escapeHtml(t.brand)} <span class="paper-truck-volume">Рейсов: ${tL.length}</span>${t.number?'':absentBadge}</div>${t.number?renderRussianPlate(t.number)+absentBadge:''}</td>${cells}</tr>`;
    }).join('');
    let canEditL = hasPermission('edit_logs');
    // Журнал показывает и рейсы восстановленных архивных смен: они редактируются
    // здесь же (report.*), при этом сводки активной смены их не учитывают.
    const restoredLogs=(state.restoredShifts||[]).flatMap(r=>r.logs||[]);
    const allLogs=[...logs,...restoredLogs.filter(l=>!logs.some(x=>x.id===l.id))];
    lC.innerHTML = allLogs.length === 0 ? '<div class="empty-state">Нет рейсов</div>' : allLogs.map(l=>{
      let a = resolveUserDisplayName(l.createdByEmail, l.createdBy); let au = a ? ` · 👤 ${escapeHtml(a)}` : '';
      let volHtml = l.isGAI ? '<span style="color:#94a3b8;">(Рейс)</span>' : `<span style="color:var(--success);">+${l.volume} м³</span>`;
      let commHtml = l.comment ? `<div class="log-comment">💬 ${escapeHtml(l.comment)}</div>` : '';
      return `<div class="log-item"><div><div class="log-info">${truckLabelHtml(l.truckId, l.truckName)} — ${volHtml}</div><div class="log-meta">${escapeHtml(l.timeStr)}${au}${l.offlinePending?' · ☁️ офлайн':''}</div>${commHtml}</div>${canEditL&&!l.offlinePending?logActionsHtml(l):''}</div>`;
    }).join('');
    renderRestoredShifts();
    finishReportPaint(journal, focusBefore, scrollBefore, focusInJournal, logs);
    return true;
  }
  function toggleReportType() { if (!hasPermission('view_gai_report')) { showError('Нет прав'); return; } showGAITable = !showGAITable; renderReport(); }
  function openEditLog(id) { if(!requireEdit('edit_logs')) return; let l=state.logs.find(x=>x.id===id); if(!l) return; editLogReturn = { opener: document.activeElement, logId: String(id) }; editingLogId=id; document.getElementById('editLogTruckInfo').innerHTML=`<b>${escapeHtml(l.truckName)}</b>`; document.getElementById('editLogVolume').value=l.volume; document.getElementById('editLogTime').value=l.timeStr; document.getElementById('editLogComment').value=l.comment || ''; document.getElementById('editLogModal').classList.add('open'); }
  function closeEditLogModal() {
    document.getElementById('editLogModal').classList.remove('open');
    const ret = editLogReturn;
    editingLogId=null;
    editLogReturn = null;
    if (ret && typeof __wtFocusReturn === 'function') {
      __wtFocusReturn(ret.opener, () => logActionButton(ret.logId, 'edit') || document.getElementById('nav-report'));
    }
  }
  async function saveLogEdit() {
    if(!requireEdit('edit_logs') || !editingLogId) return;
    let l=state.logs.find(x=>x.id===editingLogId); if(!l) return closeEditLogModal();
    let v=parseFloat(document.getElementById('editLogVolume').value); let t=document.getElementById('editLogTime').value; let comm=document.getElementById('editLogComment').value.trim();
    if(isNaN(v)||v<0 || !/^\d{2}:\d{2}$/.test(t)) { appNotice('Проверьте правильность ввода объема и времени (ЧЧ:ММ)'); return; }
    if(isNasRuntime()){
      // «Отмена» окна «Войти в смену?» — действие не выполнено: nasReportAction
      // возвращает {outcome:'cancelled'} (а не ошибку). Поэтому ни сообщения об
      // успехе, ни закрытия окна быть не должно, черновик остаётся на месте.
      let r;try{r=await nasReportAction('report.update',l,{volume:v,timeStr:t,comment:comm});}catch(e){showError(e.message);return;}
      if(r&&r.outcome==='cancelled')return;
      renderReportAfterResult();closeEditLogModal();showToastEl('✅ Рейс обновлен',false);return;
    }
    let ts=l.timestamp; if(ts){ let d=new Date(ts), p=t.split(':'); d.setHours(p[0],p[1],0,0); ts=d.getTime(); }
    const logIdToSave = editingLogId;
    Object.assign(l, {volume:v, timeStr:t, timestamp:ts, comment:comm}); saveCache(); renderReport(); closeEditLogModal();
    tf((async()=>{ await refs.logs.doc(logIdToSave).update({volume:v, timeStr:t, timestamp:ts, comment:comm}); await addAudit('✏️ Изменён рейс: ' + l.truckName + ' · ' + v + ' м³ · ' + t, {eventType:'log_edit',logId:logIdToSave,truckId:l.truckId}); })());
    showToastEl('✅ Рейс обновлен', false);
  }
  // Удаление рейса: запись ищется ДО вопроса (в вопросе — машина, время, объём
  // из deleteTripConfirmText), её версия запоминается, а после подтверждения
  // сверяется. Изменённую запись не удаляем: подтверждение относилось к другой
  // версии. Пропавшая запись — понятная ошибка, а не удаление соседней.
  async function deleteLog(id) {
    if (!requireEdit('edit_logs')) return;
    const opener = document.activeElement;
    const found = state.logs.find(x => x.id === id);
    if (!found) { showError('Рейс не найден'); return; }
    const before = deleteTripVersion(found);
    if (!(await appConfirm(deleteTripConfirmText(found)))) return;
    const log = state.logs.find(x => x.id === id);
    if (!log) { showError('Рейс не найден'); return; }
    const changed = deleteTripChangedMessage(before, log);
    if (changed) { showError(changed); return; }
    const restore = () => {
      if (typeof __wtFocusReturn === 'function') {
        __wtFocusReturn(opener, () => document.getElementById('nav-report'));
      }
    };
    if(isNasRuntime()){try{const r=await nasReportAction('report.delete',log);if(r&&r.outcome==='cancelled')return;renderReportAfterResult();restore();}catch(e){showError(e.message);}return;} state.logs=state.logs.filter(x=>x.id!==id); saveCache(); renderReport(); restore(); tf(refs.logs.doc(id).delete());
  }

  // === ВОССТАНОВЛЕННЫЕ АРХИВНЫЕ СМЕНЫ (правки параллельно с активной линией) ===
  // Решение владельца 23.11.2026: восстановленная из архива смена редактируется
  // параллельно с активной. Рейсы правятся обычным журналом (report.*); блок
  // ниже показывает сводку и возвращает смену в архив закрытием. Активная
  // смена линии при этом не затрагивается (сервер разделяет их по shiftId).
  function renderRestoredShifts() {
    const box = document.getElementById('restoredShiftsContainer'); if (!box) return;
    const restored = state.restoredShifts || [];
    if (!restored.length) { box.hidden = true; box.innerHTML = ''; return; }
    const canEdit = hasPermission('close_shift');
    box.hidden = false;
    box.innerHTML = restored.map(r => {
      const s = r.shift, stdLogs = (r.logs||[]).filter(l=>!l.isGAI), gaiLogs=(r.logs||[]).filter(l=>l.isGAI);
      const volume = stdLogs.reduce((sum,l)=>sum+Number(l.volume||0),0);
      const title = escapeHtml(objectTitle(s.objectId, s.objectName)) + ' · ' + escapeHtml(s.startDate||'');
      // Provenance исходного архива: автор/тип и отдельный восстановивший.
      // Без данных блок выглядит как раньше — строки не добавляются.
      let provenanceHtml = '';
      if (typeof WorkingTestRestoredArchive !== 'undefined' && r.provenance && typeof r.provenance === 'object') {
        const info = WorkingTestRestoredArchive.createRestoredArchive({}).describeProvenance(r.provenance);
        provenanceHtml = `<div class="restored-shift-provenance" data-restored-provenance="${escapeHtml(s.id)}"><div class="restored-archive-badge">Архивная смена · только правки рейсов/ТТН</div>${info.lines.map(line=>`<div class="restored-provenance-line">${escapeHtml(line)}</div>`).join('')}</div>`;
      }
      return `<div class="restored-shift-card" data-restored-shift="${escapeHtml(s.id)}">
        <div class="restored-shift-head">
          <div><b>♻️ Восстановленная смена: ${title}</b><div class="restored-shift-note">Редактируется параллельно с активной сменой. Правки рейсов — в журнале ниже.</div></div>
          ${canEdit?`<button class="btn btn-secondary btn-small" onclick="closeRestoredShift('${escapeHtml(s.id)}')">📥 Вернуть в архив</button>`:''}
        </div>
        ${provenanceHtml}
        <div class="restored-shift-stats">Объём: <b>${volume} м³</b> · Рейсов: <b>${stdLogs.length}</b>${gaiLogs.length?` · ГАИ: <b>${gaiLogs.length}</b>`:''}</div>
      </div>`;
    }).join('');
  }
  async function closeRestoredShift(shiftId) {
    if(!requireEdit('close_shift')) return;
    const r=(state.restoredShifts||[]).find(x=>x.shift.id===shiftId); if(!r){showError('Смена уже изменена. Обновите страницу.');return;}
    // v2-контекст (design §5.6): маршрута публикации ревизии архива в сервере
    // канала нет. Честно объясняем это и НЕ закрываем смену окольным путём —
    // иначе пользователь решит, что правки вернулись в архив.
    if(typeof nasRestoredFinalizeText==='function'){
      const text=nasRestoredFinalizeText(shiftId);
      if(text){showError(text);return;}
    }
    if(!(await appConfirm(`Вернуть восстановленную смену «${objectTitle(r.shift.objectId,r.shift.objectName)}» от ${r.shift.startDate} в архив?\n\nАктивная смена линии продолжит работать без изменений.`)))return;
    if(!isNasRuntime()){showError('Возврат в архив доступен в режиме сервера Ubuntu');return;}
    try{
      // Материал уже переносился при исходном закрытии: повторного переноса нет,
      // сервер не требует подтверждения табеля для restored-смены.
      await nasCloseCurrentShift(shiftId);
      showToastEl('✅ Восстановленная смена возвращена в архив. Активная смена не менялась.', false);
    }catch(e){showError('Ошибка возврата в архив: '+e.message);}
  }

  function exportCSV() {
    if (!state.shift) return;
    let logs = getLogs(); if(!logs.length) return;
    let targetLogs = showGAITable ? logs.filter(l=>l.isGAI) : logs.filter(l=>!l.isGAI);
    let a = getActiveLineIds().filter(id => { let t = findTruck(id); return t && (showGAITable ? t.isGAI : !t.isGAI); });
    let rT = a.map(id=>findTruck(id)).filter(Boolean);
    let fT = {}; targetLogs.forEach(l=>{ if(fT[l.truckId]===undefined || l.timestamp<fT[l.truckId]) fT[l.truckId]=l.timestamp; });
    rT.sort((a,b)=>(fT[a.id]||0)-(fT[b.id]||0));
    let mT = 8; rT.forEach(t=>{ let c=targetLogs.filter(l=>l.truckId===t.id).length; if(c>mT) mT=c; });
    let csv = '\uFEFFsep=;\n';
    if (showGAITable) {
      csv += '№;Самосвал;Всего рейсов;'; for(let i=1; i<=mT; i++) csv+=`Рейс ${i};`; csv+='\n';
      rT.forEach((t, i)=>{ let tL = targetLogs.filter(l=>l.truckId===t.id).slice().reverse(); csv += `${i+1};"${t.brand} ${t.number}";${tL.length};`; for(let j=0; j<mT; j++) csv += tL[j] ? `${tL[j].timeStr}/${j+1}${tL[j].comment?'('+tL[j].comment+')':''};` : '-;'; csv += '\n'; });
    } else {
      csv += '№;Самосвал;Всего рейсов;Всего м3;'; for(let i=1; i<=mT; i++) csv+=`Рейс ${i};`; csv+='\n';
      rT.forEach((t, i)=>{ let tL = targetLogs.filter(l=>l.truckId===t.id).slice().reverse(), s = tL.reduce((x,l)=>x+l.volume,0); csv += `${i+1};"${t.brand} ${t.number}";${tL.length};${s};`; for(let j=0; j<mT; j++) csv += tL[j] ? `${tL[j].timeStr}/${j+1}${tL[j].comment?'('+tL[j].comment+')':''};` : '-;'; csv += '\n'; });
    }
    const csvBlob = new Blob([csv], {type:'text/csv;charset=utf-8;'});
    const csvName = showGAITable ? 'report_gai.csv' : 'report.csv';
    // Сообщение об успехе — только после подтверждённой записи. В браузере
    // обычная ссылка работает сразу; в оболочке ответ моста решает, что видит
    // человек. При отказе причину покажет сам saveBlobFile.
    if (typeof window.__saveBlobFile === 'function') return window.__saveBlobFile(csvBlob, csvName, 'Скачан Excel');
    const u=URL.createObjectURL(csvBlob), aE=document.createElement('a'); aE.href=u; aE.download=csvName; aE.click(); URL.revokeObjectURL(u);
    showToastEl('Скачан Excel', false);
    return {ok:true};
  }

  // === АРХИВ ===
