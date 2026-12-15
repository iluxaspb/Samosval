  function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function nowTimeStr() { return new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }); }
  function nowDateStr() { return new Date().toLocaleDateString('ru-RU'); }
  function formatIdleDuration(ms) { if (ms < 0) ms = 0; let s = Math.floor(ms/1000), h = Math.floor(s/3600), m = Math.floor((s%3600)/60), sec = s%60; return h > 0 ? h + ':' + pad2(m) + ':' + pad2(sec) : pad2(m) + ':' + pad2(sec); }
  function formatLoadAge(timestamp) {
    const seconds=Math.max(0,Math.floor((Date.now()-Number(timestamp))/1000));
    if(!Number(timestamp)||!Number.isFinite(seconds))return 'ещё не было';
    if(seconds<60)return 'только что';
    const minutes=Math.floor(seconds/60);
    if(minutes<60)return minutes+' мин назад';
    const hours=Math.floor(minutes/60),rest=minutes%60;
    if(hours<24)return hours+' ч'+(rest?' '+rest+' мин':'')+' назад';
    const days=Math.floor(hours/24),remaining=hours%24;
    return days+' д'+(remaining?' '+remaining+' ч':'')+' назад';
  }
  function formatTimeAgo(ts) { if (!ts) return '—'; let diff = Date.now() - ts; if (diff < 0) diff = 0; let s = Math.floor(diff/1000); if (s < 10) return 'только что'; if (s < 60) return s + ' сек. назад'; let m = Math.floor(s/60); if (m < 60) return m + ' мин. назад'; let h = Math.floor(m/60), mm = m%60; if (h < 24) return mm === 0 ? (h + ' ч. назад') : (h + ' ч. ' + mm + ' мин. назад'); return Math.floor(h/24) + ' дн. назад'; }
  function daysLeft(deletedAt) { let remain = (TRASH_DAYS * MS_PER_DAY) - (Date.now() - (deletedAt || 0)); return Math.max(0, Math.ceil(remain / MS_PER_DAY)); }
  function vibrate(pattern) { try { if (navigator.vibrate) navigator.vibrate(pattern); } catch(e){} }
  function vibArrive() { if (settings.hapticArrive) vibrate(12); }
  function vibLoad() { if (settings.hapticLoad) vibrate([15,30,15]); }
  function vibTtn() { if (settings.hapticTtn) vibrate(25); }

  function renderRussianPlate(numberStr) {
    let clean = String(numberStr == null ? '' : numberStr).replace(/\s+/g, '').trim();
    let m = clean.match(/^([а-яёa-z]{1})(\d{3})([а-яёa-z]{2})(\d{2,3})$/i);
    if (m) return `<div class="ru-plate"><div class="ru-plate-main"><span>${escapeHtml(m[1].toLowerCase())}</span><span class="plate-digit">${escapeHtml(m[2])}</span><span>${escapeHtml(m[3].toLowerCase())}</span></div><div class="ru-plate-region"><span class="region-code">${escapeHtml(m[4])}</span><span class="region-rus">RUS</span><div class="ru-plate-flag"><span></span><span></span><span></span></div></div></div>`;
    let formatted = escapeHtml(clean).replace(/\d+/g, d => `<span class="plate-digit">${d}</span>`);
    return `<div class="ru-plate"><div class="ru-plate-main">${formatted}</div></div>`;
  }
  function findTruck(id) { return state.trucks.find(t => t.id === id); }
  function truckLabelHtml(id, fallbackName) {
    let t = findTruck(id);
    if (!t) return fallbackName ? `<b>${escapeHtml(String(fallbackName).split(' ')[0])}</b> ${renderRussianPlate(String(fallbackName).split(' ').slice(1).join(' '))}` : '<b>Машина</b>';
    return `<b>${escapeHtml(t.brand)}</b> ${renderRussianPlate(t.number)}`;
  }
  function truckName(id) { let t = findTruck(id); return t ? `${t.brand} ${t.number}` : 'Машина'; }
  // ===== Подтверждение удаления рейса (аудит 106, п.25) =====
  // Обе реализации удаления — core/09-reports.js (базовая) и
  // features/fix-log-delete.js (рабочая) — берут вопрос отсюда, чтобы человек
  // видел одно и то же: что удаляет и что именно за рейс. Раньше обе спрашивали
  // до поиска записи и показывали «Удалить?» / «Удалить рейс?» — по такому
  // вопросу нельзя отличить две погрузки одной машины.
  //
  // Время берётся как в журнале (timeStr, локальное ЧЧ:ММ). Секунды из точной
  // отметки добавляются ТОЛЬКО когда у той же машины есть запись с тем же
  // временем и объёмом: тогда ЧЧ:ММ у них совпадает и человек не отличит одну
  // погрузку от другой. Если timeStr нет, но есть отметка — печатается ЧЧ:ММ из
  // неё; нет ни того, ни другого — «время неизвестно». Значения не выдумываются.
  // Если совпали машина, время и объём, добавляется автор записи, а при полном
  // совпадении — номер рейса этой машины за смену.
  function deleteTripVolumeLabel(log) {
    const raw = log ? log.volume : undefined;
    if (raw === null || raw === undefined || raw === '') return 'объём неизвестен';
    const value = Number(raw);
    if (!Number.isFinite(value)) return 'объём неизвестен';
    return value + ' м³';
  }
  function deleteTripTimestamp(log) {
    const ts = Number(log && log.timestamp);
    return Number.isFinite(ts) && ts > 0 ? ts : 0;
  }
  function deleteTripTimeLabel(log, withSeconds) {
    const ts = deleteTripTimestamp(log);
    const clock = String((log && log.timeStr) || '').trim();
    if (ts) {
      const d = new Date(ts);
      const hhmm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      // Секунды уточняют время, только когда отметка совпадает с журналом по
      // часам и минутам. Если timeStr поправили вручную или часовой пояс другой,
      // из отметки получился бы ДРУГОЙ час — это не уточнение, а подмена.
      if (withSeconds && (!clock || hhmm === clock)) return hhmm + ':' + pad2(d.getSeconds());
      return clock || hhmm;
    }
    return clock || 'время неизвестно';
  }
  function deleteTripTruckLabel(log) {
    const truck = findTruck(log && log.truckId);
    if (truck) {
      const label = ((truck.brand || '') + ' ' + (truck.number || '')).trim();
      if (label) return label;
    }
    const name = String((log && log.truckName) || '').trim();
    return name || 'Машина';
  }
  function deleteTripAuthor(log) {
    const name = resolveUserDisplayName(log && log.createdByEmail, log && log.createdBy);
    return name && name !== '—' ? name : '';
  }
  // Направление рейса одной строкой: default / local / object:<метка>. Та же
  // форма, что у серверного destinationKey. Принимает и запись (destination —
  // объект), и снимок deleteTripVersion (destination — уже строка), поэтому
  // снимок можно сверять повторно: local не превращается в default, а метка
  // объекта не теряется.
  function deleteTripDestinationKey(log) {
    const raw = log && log.destination;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      if (raw.mode === 'object') {
        return 'object:' + String(raw.label == null ? '' : raw.label).trim();
      }
      return raw.mode === 'local' ? 'local' : 'default';
    }
    const text = String(raw == null ? '' : raw).trim();
    if (text === 'local') return 'local';
    if (text.indexOf('object:') === 0) return 'object:' + text.slice(7).trim();
    return 'default';
  }
  // Понятное человеку название направления — для предупреждения об изменении.
  function deleteTripDestinationLabel(log) {
    const key = deleteTripDestinationKey(log);
    if (key === 'local') return 'по месту';
    if (key.indexOf('object:') === 0) return 'объект «' + key.slice(7) + '»';
    return 'по умолчанию';
  }
  // Версия записи на момент вопроса — только значения, без ссылки на объект:
  // запись могут изменить на месте, и тогда ссылка показала бы уже другие
  // данные. Сверка нужна после каждого ожидания (окно вопроса и окно входа в
  // смену): человек подтверждает показанную версию, а не произвольную будущую.
  function deleteTripVersion(log) {
    const l = log || {};
    return {
      volume: l.volume === null || l.volume === undefined ? '' : String(l.volume),
      timestamp: Number(l.timestamp) || 0,
      timeStr: String(l.timeStr == null ? '' : l.timeStr),
      comment: String(l.comment == null ? '' : l.comment),
      truckId: String(l.truckId == null ? '' : l.truckId),
      shiftId: String(l.shiftId == null ? '' : l.shiftId),
      material: String(l.material == null ? '' : l.material).trim(),
      destination: deleteTripDestinationKey(log)
    };
  }
  // '' — запись та же. Иначе понятное предупреждение: что именно изменилось и
  // что делать дальше. Удаление по чужой версии не выполняется.
  function deleteTripChangedMessage(before, now) {
    const a = deleteTripVersion(before), b = deleteTripVersion(now), diff = [];
    if (a.volume !== b.volume) diff.push('объём: было ' + deleteTripVolumeLabel(before) + ', стало ' + deleteTripVolumeLabel(now));
    if (a.timeStr !== b.timeStr || a.timestamp !== b.timestamp) diff.push('время: было ' + deleteTripTimeLabel(before) + ', стало ' + deleteTripTimeLabel(now));
    if (a.truckId !== b.truckId) diff.push('машина: было ' + deleteTripTruckLabel(before) + ', стало ' + deleteTripTruckLabel(now));
    if (a.shiftId !== b.shiftId) diff.push('смена записи изменилась');
    if (a.destination !== b.destination) {
      // Смена названия объекта при том же режиме — тоже смена версии рейса.
      if (a.destination.indexOf('object:') === 0 && b.destination.indexOf('object:') === 0) {
        diff.push('название объекта: было «' + a.destination.slice(7) + '», стало «' + b.destination.slice(7) + '»');
      } else {
        diff.push('направление: было ' + deleteTripDestinationLabel(before) + ', стало ' + deleteTripDestinationLabel(now));
      }
    }
    if (a.comment !== b.comment || a.material !== b.material) diff.push('данные рейса изменились');
    if (!diff.length) return '';
    return 'Рейс изменился, пока вы читали вопрос (' + diff.join('; ') + '). Проверьте запись и повторите удаление';
  }
  // Журнал показывает и рейсы восстановленных архивных смен (core/09-reports.js),
  // а getLogs() — только активную смену. Для вопроса берём весь видимый журнал:
  // иначе у восстановленных записей «похожих» нет, секунды и автор не появятся
  // никогда, и две погрузки одной машины в одну минуту снова дают одинаковый
  // вопрос — ровно тот случай, который пункт требует различать.
  function deleteTripVisibleLogs() {
    const active = (typeof getLogs === 'function' ? getLogs() : (state.logs || [])) || [];
    const seen = new Set(active.map(l => l && l.id));
    const restored = (state.restoredShifts || [])
      .flatMap(r => (r && r.logs) || [])
      .filter(l => l && !seen.has(l.id));
    return active.concat(restored);
  }
  // Смена записи: активная или восстановленная (дата и объект). Нужна, когда
  // одинаковые на вид рейсы принадлежат разным сменам: номер рейса считается
  // внутри своей смены и у них может совпасть.
  function deleteTripShiftLabel(log) {
    const shiftId = String((log && log.shiftId) || '');
    if (state.shift && String(state.shift.id || '') === shiftId) return 'Смена: активная';
    const rows = state.restoredShifts || [];
    const row = rows.find(r => r && r.shift && String(r.shift.id || '') === shiftId);
    if (!row) return 'Смена: неизвестна';
    const shift = row.shift;
    const date = String(shift.startDate || '').trim();
    const titleOf = s => (typeof objectTitle === 'function'
      ? objectTitle(s.objectId, s.objectName)
      : String(s.objectName || '').trim());
    const object = titleOf(shift);
    let label = 'Смена: восстановленная' + (date ? ' от ' + date : '')
      + (object ? ' · ' + object : '');
    // Две восстановленные смены одного объекта в один день (например, дневная и
    // ночная) выглядят в журнале одинаково. Тип не угадываем по часам и не
    // печатаем технические идентификаторы: различаем порядковым номером в
    // списке карточек, как его видит пользователь (core/09-reports.js выводит
    // карточки в порядке state.restoredShifts). Если смена одна — не добавляем.
    const same = rows.filter(r => r && r.shift
      && String(r.shift.startDate || '').trim() === date && titleOf(r.shift) === object);
    if (same.length > 1) {
      const order = same.findIndex(r => String(r.shift.id || '') === shiftId);
      label += ' · смена № ' + (order + 1) + ' из ' + same.length;
    }
    return label;
  }
  function deleteTripConfirmText(log) {
    const truck = deleteTripTruckLabel(log), baseTime = deleteTripTimeLabel(log), volume = deleteTripVolumeLabel(log);
    const visible = deleteTripVisibleLogs();
    // Похожая запись: та же машина, та же минута и тот же объём. Тогда минуты
    // мало — показываем доступные секунды, иначе вопрос одинаков для двух
    // разных погрузок.
    const sameLine = visible.filter(other => other && (!log || other.id !== log.id)
      && deleteTripTruckLabel(other) === truck
      && deleteTripTimeLabel(other) === baseTime
      && deleteTripVolumeLabel(other) === volume);
    const time = sameLine.length ? deleteTripTimeLabel(log, true) : baseTime;
    const lines = ['Удалить рейс из журнала?', truck + ' · ' + time + ' · ' + volume];
    if (sameLine.length) {
      const author = deleteTripAuthor(log);
      if (author) lines.push('Внёс: ' + author);
      if (sameLine.some(other => deleteTripAuthor(other) === author)) {
        // Номер рейса — внутри своей смены: у восстановленной смены свой журнал
        // этой машины, и считать её рейсы вместе с активной сменой нельзя.
        const shiftId = String((log && log.shiftId) || '');
        const trips = visible.filter(other => other && other.truckId === (log && log.truckId)
            && String(other.shiftId || '') === shiftId)
          .sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0)
            || String(a.id).localeCompare(String(b.id)));
        const index = trips.findIndex(other => other.id === (log && log.id));
        if (index >= 0) lines.push('Рейс № ' + (index + 1) + ' из ' + trips.length + ' этой машины');
        // Одинаковые рейсы разных смен различаются строкой смены.
        if (sameLine.some(other => String(other.shiftId || '') !== shiftId)) {
          lines.push(deleteTripShiftLabel(log));
        }
      }
    }
    return lines.join('\n');
  }
  function getActiveLineIds() { return Object.keys(state.truckStatus).filter(id => state.truckStatus[id] && state.truckStatus[id].onLine === true); }
  // Reports, paper sheets, header totals and PDF must all see the same LOCAL
  // pending trips, even if an older Firestore cache snapshot arrives meanwhile.
  function getLogs() {
    const shiftId=state.shift?.id;
    if(!shiftId)return [];
    const logs=state.logs.filter(l=>l.shiftId===shiftId);
    const ids=new Set(logs.map(l=>l.id));
    for(const op of offlinePendingOps()){
      if(op.type!=='load'||op.shiftId!==shiftId)continue;
      if(ids.has('pending_'+op.id)||ids.has(op.logId))continue;
      const ts=Math.max(Number(op.createdAt)||0,Number(op.arrivalTimestamp||0)+1,Number(op.lastLoadTimestamp||0)+1);
      const log={id:'pending_'+op.id,offlinePending:true,offlineOperationId:op.id,
        shiftId,truckId:op.truckId,truckName:op.truckName||truckName(op.truckId),
        volume:Number(op.volume)||0,isGAI:!!op.isGAI,
        timeStr:new Date(ts).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}),
        timestamp:ts,arrivalTimestamp:op.arrivalTimestamp||null,createdBy:op.actor,
        createdByEmail:op.email||'',comment:''};
      logs.push(log);ids.add(log.id);
    }
    return logs.sort((a,b)=>(b.timestamp||0)-(a.timestamp||0));
  }

  function sessionCacheKey() { if(isNasRuntime())return 'samosval-working-test-cache-nas-v1:'+nasStorageScope(); return 'samosval-working-test-cache-v1:' + firebaseConfig.projectId + ':' + location.pathname + ':' + WORKSPACE_ID + ':' + (currentUid || 'signed-out'); }
  const SESSION_CACHE_BUDGET = 160 * 1024;
  function compactArchiveCards(rows) {
    return (Array.isArray(rows) ? rows : []).map(row => {
      if (!row || typeof row !== 'object') return row;
      const { logs, ...card } = row;
      return card;
    });
  }
  function cachePayload() {
    return {
      trucks: state.trucks, objects: state.objects,
      // Полные рейсы архива доступны из серверного архива; хранить их дублем
      // в localStorage не нужно. Активная смена и её локальные pending-рейсы
      // остаются, иначе офлайн-действие нельзя было бы восстановить.
      logs: offlinePendingCount() ? offlineRemoteLogs : state.logs,
      truckStatus: offlinePendingCount() ? offlineRemoteStatuses : state.truckStatus,
      shift: state.shift, restoredShifts: [], archive: compactArchiveCards(state.archive), trash: [],
      audit: (state.audit || []).slice(-50), lineAudit: (state.lineAudit || []).slice(-50),
      notifications: (state.notifications || []).slice(-10), savedAt: Date.now()
    };
  }
  function cachePayloadText(payload) {
    let text = JSON.stringify(payload);
    if (text.length <= SESSION_CACHE_BUDGET) return text;
    payload.audit = [];
    payload.lineAudit = [];
    payload.notifications = [];
    text = JSON.stringify(payload);
    if (text.length <= SESSION_CACHE_BUDGET) return text;
    payload.logs = (payload.logs || []).slice(0, 300);
    text = JSON.stringify(payload);
    if (text.length <= SESSION_CACHE_BUDGET) return text;
    // В обычной сети источники истины остаются на сервере. Минимальная
    // страховка офлайн-режима — смена, машины и статусы, не старые отчёты.
    payload.archive = [];
    payload.logs = offlinePendingCount() ? (offlineRemoteLogs || []).filter(log => log && log.offlinePending) : [];
    return JSON.stringify(payload);
  }
  function saveCache() {
    try { localStorage.setItem(sessionCacheKey(), cachePayloadText(cachePayload())); }
    catch(e) {
      // Не затираем журнал действий: кеш — только ускоритель загрузки и его
      // можно удалить целиком, если браузер отказал даже в урезанной записи.
      try { localStorage.removeItem(sessionCacheKey()); localStorage.setItem(sessionCacheKey(), cachePayloadText(cachePayload())); } catch(_) {}
    }
  }
  function loadCache() { try { if (!currentUid) return; let raw = localStorage.getItem(sessionCacheKey()); if (!raw) return; let c = JSON.parse(raw); state.trucks = c.trucks||[]; state.objects = c.objects||[]; state.logs = c.logs||[]; state.truckStatus = c.truckStatus||{}; state.shift = c.shift||null; state.restoredShifts = c.restoredShifts||[]; state.archive = c.archive||[]; state.trash = c.trash||[]; state.audit = c.audit||[]; state.lineAudit = c.lineAudit||[]; state.notifications = c.notifications||[]; } catch(e) {} }

  function markSync(source, fromCache, hasPendingWrites, docCount) {
    if (syncState.errors) delete syncState.errors[source];
    syncState.fromCache[source] = !!fromCache; syncState.docCount[source] = docCount || 0;
    if (!fromCache) { syncState.everConnected[source] = true; syncState.lastSuccessAt = Date.now(); if(source==='status'||source==='shift')offlineTransportRecovered();try{if(typeof nasConnectionHeart==='function')nasConnectionHeart(true);}catch(_){} }
    syncState.pendingWrites[source] = !!hasPendingWrites;
    if (!hasPendingWrites) delete syncState.pendingWrites[source];
    updateSyncUI();
    // A replay may have been blocked by a just-completed status/shift write.
    // The queue must be retried when the authoritative snapshot confirms that
    // write; otherwise a load enqueued during arrival remains pending forever.
    if ((source === 'status' || source === 'shift') && !hasPendingWrites && typeof offlineReplayJournal === 'function' && !(typeof offlineJournalUnreadable==='function'&&offlineJournalUnreadable()) && offlinePendingCount() > 0) {
      queueMicrotask(() => offlineReplayJournal());
    }
  }
  // Понятный текст причины для окна диагностики. Сервер присылает код и объект
  // подробностей, и раньше строка выглядела «shift-not-visible · [object
  // Object]» — по ней нельзя понять, что случилось (замечание владельца
  // 01.12.2026). Таблица внутри функции: проверка читает её без окружения модуля.
  function syncErrorText(error) {
    const texts = {
      'shift-not-visible': 'смена недоступна: вы не её участник',
      'not-shift-member': 'вы не участник смены',
      'unauthenticated': 'нужен вход в аккаунт',
      'forbidden': 'нет доступа',
      'shift-closed': 'смена уже закрыта',
      'shift-closing': 'смена закрывается',
      'multiple-active-shifts': 'открыто несколько смен — линия не выбрана',
      'unavailable': 'сервер недоступен',
      'api-http-404': 'сервер не нашёл адрес запроса',
      'api-http-500': 'внутренняя ошибка сервера',
      'api-timeout': 'сервер не ответил вовремя',
      'workspace-not-ready': 'рабочее пространство не готово'
    };
    const code = error?.code || error?.serverCode || 'unknown';
    if (texts[code]) return texts[code];
    const message = error?.message;
    if (typeof message === 'string' && message && message !== '[object Object]') return message;
    return error?.status ? ('ответ сервера ' + error.status) : 'без подробностей';
  }
  function reportSyncError(source, error) {
    // Обрыв по нашей собственной команде (возврат на экран, смена сети,
    // перезапуск подписки) — не сбой связи. Иначе каждое пробуждение телефона
    // записывало «api-timeout: response-headers» и показывало «Ошибка загрузки».
    if (error && error.code === 'api-aborted') return;
    syncState.errors = syncState.errors || {};
    syncState.errors[source] = { code: error?.code || 'unknown', message: syncErrorText(error), at: Date.now() }; if(offlineTransportError(error))offlineTransportFailed(error);try{if(offlineTransportError(error))nasConnectionHeart(false,error);}catch(_){}
    console.error('[sync:' + source + ']', error);
    updateSyncUI();
  }
  // «Нет сети» от браузера — подсказка, а не приговор (жалоба №97, 07.12.2026).
  // Android WebView после обновления оболочки или смены Wi-Fi иногда держит
  // navigator.onLine === false, хотя запросы к серверу проходят: приложение
  // навсегда оставалось «Работа локально», а все пробуждения были закрыты той
  // же подсказкой. Правило доверия живёт в 33-link-hint.js, здесь — привязка к
  // времени последнего успешного ответа сервера.
  function linkHintOffline() {
    const api=typeof WorkingTestLinkHint!=='undefined'?WorkingTestLinkHint:null;
    const onLine=typeof navigator!=='undefined'?navigator.onLine:true;
    const last=(typeof syncState!=='undefined'&&syncState.lastSuccessAt)||0;
    if(api)return api.hintOffline({onLine,lastSuccessAt:last});
    return onLine===false&&!last;
  }
  function getSyncStatus() {
    const queued=offlinePendingCount();
    // Нечитаемая очередь — отдельное состояние, а не «0 действий». Иначе
    // индикатор говорил бы «Всё на сервере» (или вечно «Синхронизация… (1)»),
    // хотя неотправленная работа лежит на устройстве и не читается.
    if(typeof offlineJournalUnreadable==='function'&&offlineJournalUnreadable()){
      return {state:'error',text:'Очередь действий недоступна: сохранённые действия не прочитаны. Обратитесь к администратору',noHint:true};
    }
    let showOffline=offlineServerUnreachable||(typeof linkHintOffline==='function'&&linkHintOffline());
    if(showOffline&&offlineStatusSince&&Date.now()-offlineStatusSince<OFFLINE_UI_GRACE_MS)showOffline=false;
    if(showOffline)return{ state: 'offline', text: 'Работа локально' + (queued ? ` · действий к отправке: ${queued}` : '') };
    if (Object.keys(syncState.errors || {}).length) {
      // Жёлтый баннер на весь экран оправдан только когда данных ещё нет:
      // первичная загрузка не удалась. Фоновый сбой источника, который уже
      // хотя бы раз успешно читался, не мельтешит баннером: ошибка видна
      // цветом точки синхронизации, её подсказкой и в диагностике по нажатию.
      const failed = Object.keys(syncState.errors);
      // Поле называется `everConnected` (его пишет markSync выше и читает
      // проверка `required` ниже). Обращение к несуществующему
      // `ever_connected` бросало TypeError прямо в renderAll, поэтому любой
      // фоновый сбой одного источника (например, nas-settings) ломал
      // отрисовку всего экрана вместо жёлтой точки синхронизации.
      if (failed.every(source => syncState.everConnected[source])) return { state: 'degraded', text: 'Перечитываем: ' + failed.join(', ') };
      return {state:'error',text:'Ошибка загрузки: ' + failed.join(', ')};
    }
    if (!currentUserRole) return {state:'init',text:'Проверка учётной записи…'};
    if (!initialized || !permissionsLoaded) return { state: 'init', text: 'Загрузка данных и прав…' };
    const required = ['profile','permissions','trucks','status','shift'];
    if (required.some(source => !syncState.everConnected[source] || syncState.fromCache[source])) return {state:'init',text:'Данные из кеша. Ожидаем подтверждения сервера…'};
    if (pendingOps > 0 || queued > 0) return { state: 'syncing', text: `Синхронизация... (${pendingOps + queued})` };
    const failures=offlineUnreviewedFailures().length;
    // Коротко и без бегущей строки: подробности человек уже прочитал в окне с
    // отказом, а старые записи разбираются в диагностике значка связи.
    // noHint — не приписывать «нажмите для подробностей»: отказ снимается
    // окном, а не индикатором (решение владельца 01.12.2026).
    if(failures)return {state:'error',text:'Не подтверждено действий: '+failures,noHint:true};
    return { state: 'ok', text: 'Всё на сервере' };
  }
  // Третья (нулевая) строка шапки — единственное место для сообщений:
  // состояние связи и автообновление. Другие модули кладут свой текст через
  // window.__wtHeaderNotice.set('update', '…') и убирают его clear('update').
  // Решение владельца 01.12.2026: отдельной полосы под шапкой больше нет,
  // иначе надпись «устанавливаю обновление» появлялась под третьей строкой.
  const headerNotices = new Map();
  let headerSyncText = '';
  let headerSyncState = 'init';
  function headerNoticeText() {
    // Порядок важен: сообщение обновления перекрывает состояние связи, потому
    // что оно короткое и временное.
    for (const key of ['update', 'sync']) {
      const value = headerNotices.get(key);
      if (value) return value;
    }
    return '';
  }
  function paintHeaderStatus() {
    const statusRow = document.getElementById('hdrStatusRow');
    const statusText = document.getElementById('hdrStatusText');
    if (!statusText) return;
    const notice = headerNoticeText();
    const text = notice || headerSyncText;
    // Бегущая строка — только длинным сообщениям: короткие стоят на месте и
    // читаются целиком (решение владельца 01.12.2026).
    const marquee = text.length > 40;
    if (statusText.dataset.text !== text) {
      statusText.dataset.text = text;
      statusText.textContent = text;
      // Вторая копия нужна ТОЛЬКО бегущей строке: две одинаковые надписи едут
      // на половину дорожки, стык незаметен. У стоящего сообщения копии нет —
      // иначе текст виден дважды подряд.
      const move = document.getElementById('hdrStatusMove');
      if (move) {
        while (move.children.length > 1) move.removeChild(move.lastChild);
        if (marquee) {
          const twin = statusText.cloneNode(true);
          twin.removeAttribute('id');
          twin.setAttribute('aria-hidden', 'true');
          move.appendChild(twin);
        }
      }
    }
    if (statusRow) statusRow.classList.toggle('is-marquee', marquee);
    if (statusRow) statusRow.dataset.state = notice ? 'syncing' : headerSyncState;
  }
  window.__wtHeaderNotice = {
    set(key, text) {
      const value = String(text == null ? '' : text);
      if (value) headerNotices.set(String(key), value); else headerNotices.delete(String(key));
      paintHeaderStatus();
    },
    clear(key) {
      headerNotices.delete(String(key));
      paintHeaderStatus();
    }
  };
  function updateSyncUI() {
    const dot = document.getElementById('syncDot'), badge = document.getElementById('syncBadge');
    if (!dot) return;
    const st = getSyncStatus();
    const backend = getTestBackendIndicator(st);
    renderTestBackendControls(st);
    // «Всё на сервере» и фоновые сбои (degraded) не показываем: строка пустая,
    // когда данные читаются. Тревожные состояния (ошибка загрузки, работа
    // локально) едут бегущей строкой.
    const quiet = st.state === 'ok' || st.state === 'degraded' || !currentUid;
    headerSyncText = quiet ? '' : (st.state === 'error' && !st.noHint ? st.text + ' · нажмите для подробностей' : st.text);
    headerSyncState = currentUid ? st.state : 'init';
    paintHeaderStatus();
    const conn = document.getElementById('hdrConnBtn');
    if (conn) conn.dataset.state = currentUid ? st.state : 'init';
    dot.className = 'sync-dot ' + st.state;
    dot.textContent = backend.letter;
    dot.dataset.provider = backend.provider;
    const runtimeLabel = TEST_BACKEND_MODE_LABELS[window.WorkingTestAuthority?.runtimeProvider === 'ubuntu' ? 'ubuntu' : 'firebase'];
    let tip = backend.label + ' · ' + runtimeLabel + ' · ' + st.text;
    if (syncState.lastSuccessAt && (st.state === 'ok' || st.state === 'offline')) tip += ' · ' + formatTimeAgo(syncState.lastSuccessAt);
    dot.parentElement.title = tip;
    dot.parentElement.setAttribute('aria-label', tip);
    if (badge) {const count=pendingOps+offlinePendingCount();if(count>0){badge.textContent=count>99?'99+':count;badge.classList.add('show');}else badge.classList.remove('show');}
  }
  function showSyncDiagnostics() {
    const sources = ['trucks','objects','logs','status','shift','archive','trash','audit','notifications','plugins','patches','users','requests'];
    let lines = ['── ДИАГНОСТИКА ──', '', `Online: ${navigator.onLine ? 'да' : 'НЕТ'}`, `Пользователь: ${currentEmail || '—'}`, `Роль: ${ROLES[currentUserRole]?.label || currentUserRole || '—'}`, `Права загружены: ${permissionsLoaded ? 'да' : 'нет'}`, `Приехал: ${hasPermission('action_arrive') ? 'разрешено' : 'нет права'}`, `Погрузка: ${hasPermission('action_load') ? 'разрешено' : 'нет права'}`, `pendingOps: ${pendingOps}`, `Max: ${appConfig.maxEnabled ? 'вкл' : 'выкл'}`, `Патчей: ${state.patches.length}`, ''];
    lines.push('Режим сервера: ' + TEST_BACKEND_MODE_LABELS[window.WorkingTestAuthority?.runtimeProvider === 'ubuntu' ? 'ubuntu' : 'firebase'] + (window.WorkingTestAuthority?.generation ? ' (поколение ' + window.WorkingTestAuthority.generation + ')' : ''), getTestBackendIndicator(getSyncStatus()).label);
    // Вход выполняет локальный сервер Ubuntu, поэтому сессии Firebase нет и
    // синхронизация Firestore недоступна. Данные идут через Ubuntu API.
    lines.push('Вход: Ubuntu API · Firebase-синхронизация недоступна (нет сессии Firebase)');
    lines.push('Страница: ' + location.pathname, 'База: ' + firebaseConfig.projectId, 'UID: ' + (currentUid || '—'));
    Object.entries(syncState.errors || {}).forEach(([source,error]) => lines.push('ОШИБКА ' + source + ': ' + error.code + ' · ' + error.message));
    // Причина недоступной очереди — словами, а не только кодом: человек должен
    // знать, что действия целы и что их восстановит администратор.
    if(typeof offlineJournalUnreadable==='function'&&offlineJournalUnreadable())
      lines.push('', 'ОЧЕРЕДЬ ДЕЙСТВИЙ: НЕ ЧИТАЕТСЯ', String(typeof offlineJournalReadErrorText==='function'?offlineJournalReadErrorText():''));
    sources.forEach(s => { lines.push(`${s.padEnd(11)} | ${syncState.pendingWrites[s]?'ДА':'—'} | ${syncState.docCount[s]||0}`); });
    const rejected=offlineUnreviewedFailures();
    if(rejected.length) {
      lines.push('','── НЕПОДТВЕРЖДЁННЫЕ ДЕЙСТВИЯ ──');
      rejected.forEach(x=>lines.push(x.truckName||truckName(x.truckId),new Date(x.createdAt).toLocaleString('ru-RU'),offlineReasonLabel(x.result),''));
      lines.push('Карточки показывают итоговое серверное состояние.');
    }
    openDiagnosticsDialog(lines.join('\n'));
    if(rejected.length) {
      // Диагностика остаётся запасным путём для старых записей, накопленных до
      // 1.17.6: их окно с отказом уже не покажет, а висеть в шапке они не
      // должны. Обычный отказ снимает само окно с кнопками «Понятно» и
      // «Подробнее» (решение владельца 01.12.2026).
      const all=offlineJournalRead();
      all.forEach(x=>{if(x.status==='rejected')x.reviewed=true;});
      // Нечитаемый журнал не перезаписываем даже ради отметки «прочитано».
      if(!(typeof offlineJournalUnreadable==='function'&&offlineJournalUnreadable())){try{offlineJournalWrite(all);}catch(_){}}
      if(typeof updateSyncUI==='function')updateSyncUI();
    }
    // Панель «Неподтверждённые изменения» здесь больше НЕ открывается: владелец
    // видел, как после «Диагностики» выходило второе окно с зелёным «все
    // изменения подтверждены сервером». Панель осталась только в баннере
    // обновления, где она и нужна.
  }
  // Окно диагностики. Данных много, и они не помещаются на экран телефона,
  // поэтому тело окна прокручивается пальцем, а «Закрыть» есть и сверху, и
  // снизу: до нижней кнопки можно добраться прокруткой, верхняя всегда видна
  // (решение владельца 01.12.2026). Текст кладётся в <pre> как есть — без
  // экранирования и без потери переносов строк.
  // Аудит 106, п.35: общий возврат фокуса после закрытия окна. Окно запоминает
  // инициатора при открытии и зовёт __wtFocusReturn(opener, fallback) после
  // закрытия. Возвращаем только видимую и доступную цель (её центр реально
  // принимает указатель), не прокручиваем страницу и не отбираем фокус у нового
  // окна/слоя, открытого за время закрытия. Если инициатор исчез, скрыт,
  // перекрыт или отключён, берём безопасную замену fallback (элемент, селектор
  // или функция) того же контекста, иначе активную вкладку нижнего меню.
  function __wtFocusCanReceive(el) {
    if (!el || typeof el.focus !== 'function') return false;
    if (el.hasAttribute && el.hasAttribute('tabindex')) return true;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY') return !el.disabled;
    if (tag === 'A' && el.hasAttribute && el.hasAttribute('href')) return true;
    return !!(el.isContentEditable);
  }
  function __wtFocusTargetUsable(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (!el.isConnected || el.disabled || typeof el.focus !== 'function') return false;
    if (!__wtFocusCanReceive(el)) return false;
    if (el.closest && el.closest('[inert]')) return false;
    if (!el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    if (r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) return false;
    // Большой лист может быть выше или шире экрана: центр всего элемента
    // оказался бы за пределами окна, и проверка напрасно отклоняла бы его.
    // Берём центр видимой части пересечения с окном.
    const vx = Math.max(0, r.left), vy = Math.max(0, r.top);
    const vr = Math.min(innerWidth, r.right), vb = Math.min(innerHeight, r.bottom);
    if (vr <= vx || vb <= vy) return false;
    const hit = document.elementFromPoint(vx + (vr - vx) / 2, vy + (vb - vy) / 2);
    // Подложка или другое окно поверх не пропускают указатель: точка должна
    // попадать в сам элемент или его потомка, а не в предка (body тоже содержит
    // любой узел и не должен сходить за попадание).
    return !!hit && (hit === el || el.contains(hit));
  }
  // Замена исчезнувшего инициатора того же контекста: если узел перерисован
  // (журнал, карточка машины, архив), ищем новый видимый узел с той же
  // привязкой (id, data-log-id/action, data-archive-id, та же карточка и
  // класс кнопки). Не путаем две похожие записи: привязка обязательна.
  function __wtFocusReplacement(opener) {
    if (!opener || opener.nodeType !== 1) return null;
    if (opener.id) {
      const byId = document.getElementById(opener.id);
      if (byId && byId !== opener) return byId;
    }
    const data = opener.dataset || {};
    if (data.logId && data.logAction) {
      const list = document.querySelectorAll('[data-log-id][data-log-action]');
      for (let i = 0; i < list.length; i++) {
        const node = list[i];
        if (node !== opener && node.dataset && node.dataset.logId === data.logId
            && node.dataset.logAction === data.logAction) return node;
      }
    }
    if (data.archiveId) {
      const list = document.querySelectorAll('[data-archive-id]');
      for (let i = 0; i < list.length; i++) {
        const node = list[i];
        if (node !== opener && node.dataset && node.dataset.archiveId === data.archiveId) return node;
      }
    }
    const card = opener.closest ? opener.closest('.truck-card[data-truck-id]') : null;
    if (card) {
      const id = card.getAttribute('data-truck-id');
      if (id) {
        const fresh = document.querySelector('.truck-card[data-truck-id="' + String(id).replace(/"/g, '\\"') + '"]');
        if (fresh && fresh !== card) {
          const tag = String(opener.tagName || '').toLowerCase();
          const classes = String(opener.className || '').split(/\s+/).filter(Boolean);
          const sel = tag ? (classes.length ? tag + '.' + classes.join('.') : tag) : '';
          if (sel) {
            try {
              const found = fresh.querySelector(sel);
              if (found) return found;
            } catch (e) { /* нестандартный селектор — остаётся общий запасной путь */ }
          }
        }
      }
    }
    return null;
  }
  // Закрывающийся слой (анимация ухода) ещё виден и может держать фокус,
  // но это не «новый слой»: его элемент не должен отменять возврат фокуса.
  function __wtFocusInClosingLayer(el) {
    if (!el || !el.closest) return false;
    return !!el.closest('.pcm-overlay:not(.pcm-open), .modal:not(.open), .error-panel:not(.open), .wt-diag-overlay:not(.is-open), #wtDiagOverlay:not(.is-open), #chatWindow.chat-window-out');
  }
  function __wtFocusKeepCurrent(except) {
    const active = document.activeElement;
    if (!active || active === except) return false;
    if (__wtFocusInClosingLayer(active)) return false;
    return __wtFocusTargetUsable(active);
  }
  // Видимый слой выше указанного z-index (для Escape: закрывается только
  // верхний слой). Нативные dialog[open] всегда в верхнем слое браузера.
  function __wtLayerVisible(el) {
    if (!el || !el.isConnected || !el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    return Number(cs.opacity) !== 0;
  }
  function __wtHasLayerAbove(z, exclude) {
    const dialogs = document.querySelectorAll('dialog[open]');
    for (let i = 0; i < dialogs.length; i++) {
      const d = dialogs[i];
      if (exclude && (d === exclude || (exclude.contains && exclude.contains(d)))) continue;
      if (__wtLayerVisible(d)) return true;
    }
    const sel = '.pcm-overlay, #wtDiagOverlay, .wt-diag-overlay, #wtAccountMenu, .bug-report-dialog[open], .bug-report-shot-view, .bug-report-mark, .bug-bulk-modal, .tp-overlay, .modal, #onlineSheet:not([hidden])';
    const nodes = document.querySelectorAll(sel);
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (el === exclude || (exclude && exclude.contains && exclude.contains(el))) continue;
      if (!__wtLayerVisible(el)) continue;
      const zz = parseInt(getComputedStyle(el).zIndex, 10);
      if (!isNaN(zz) && zz > z) return true;
    }
    return false;
  }
  function __wtFocusReturn(opener, fallback) {
    if (typeof document === 'undefined') return false;
    if (__wtFocusKeepCurrent(opener)) return false;
    const candidates = [];
    if (__wtFocusTargetUsable(opener)) candidates.push(opener);
    else {
      const replacement = __wtFocusReplacement(opener);
      if (replacement) candidates.push(replacement);
    }
    let candidate = null;
    try {
      if (typeof fallback === 'function') candidate = fallback(opener);
      else if (typeof fallback === 'string') candidate = document.querySelector(fallback);
      else candidate = fallback || null;
    } catch (e) { candidate = null; }
    if (candidate) candidates.push(candidate);
    candidates.push(document.querySelector('#bottomNav .nav-btn.active')
      || document.querySelector('#bottomNav .nav-btn'));
    for (let i = 0; i < candidates.length; i++) {
      const target = candidates[i];
      if (!__wtFocusTargetUsable(target)) continue;
      try { target.focus({ preventScroll: true }); } catch (e) { continue; }
      if (document.activeElement === target) return true;
    }
    return false;
  }
  // Нативные dialog (табель messages.mjs, история версий, просмотрщик листа):
  // запоминаем, кто был в фокусе до showModal, и возвращаем фокус после
  // штатного close/onclose/удаления. Если инициатор к этому времени скрыт или
  // удалён, __wtFocusReturn оставит фокус на видимом элементе текущего экрана.
  if (typeof HTMLDialogElement !== 'undefined' && HTMLDialogElement.prototype
      && !HTMLDialogElement.prototype.__wtFocusHooked) {
    const nativeShowModal = HTMLDialogElement.prototype.showModal;
    if (typeof nativeShowModal === 'function') {
      HTMLDialogElement.prototype.showModal = function () {
        const dialog = this;
        // Повторный showModal по уже открытому окну не меняет инициатора;
        // новое открытие (в т.ч. до прихода прошлого события close) обновляет
        // его на фактический фокус.
        if (!dialog.open) dialog.__wtOpener = document.activeElement;
        if (!dialog.__wtCloseHooked) {
          dialog.__wtCloseHooked = true;
          dialog.addEventListener('close', function () {
            // Устаревшее событие close от прошлого закрытия, пока окно уже
            // открыто снова, не должно сбрасывать нового инициатора.
            if (dialog.open) return;
            const opener = dialog.__wtOpener;
            dialog.__wtOpener = null;
            // Без инициатора (фокус был на body) оставляем фокус как есть,
            // не уводя его на нижнее меню.
            if (!opener || opener === document.body || opener === document.documentElement) return;
            // Штатный обработчик закрытия мог уже вернуть фокус (например,
            // история версий возвращает его на свою кнопку) — не перебиваем.
            if (typeof __wtFocusKeepCurrent === 'function' && __wtFocusKeepCurrent(opener)) return;
            if (typeof __wtFocusReturn === 'function') __wtFocusReturn(opener);
          });
        }
        return nativeShowModal.apply(this, arguments);
      };
      HTMLDialogElement.prototype.__wtFocusHooked = true;
    }
  }

  function openDiagnosticsDialog(text) {
    if (typeof document === 'undefined' || !document.body) return null;
    const previous = document.getElementById('wtDiagOverlay');
    if (previous && previous.parentNode) previous.parentNode.removeChild(previous);
    const opener = document.activeElement;

    const overlay = document.createElement('div');
    overlay.className = 'wt-diag-overlay';
    overlay.id = 'wtDiagOverlay';

    const card = document.createElement('div');
    card.className = 'wt-diag-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'wtDiagTitle');

    const head = document.createElement('div');
    head.className = 'wt-diag-head';
    const title = document.createElement('div');
    title.className = 'wt-diag-title';
    title.id = 'wtDiagTitle';
    title.textContent = 'Диагностика';
    const closeTop = document.createElement('button');
    closeTop.type = 'button';
    closeTop.className = 'wt-diag-x';
    closeTop.setAttribute('aria-label', 'Закрыть');
    closeTop.dataset.action = 'close';
    closeTop.textContent = '✕';
    head.appendChild(title);
    head.appendChild(closeTop);

    const body = document.createElement('pre');
    body.className = 'wt-diag-body';
    body.textContent = String(text == null ? '' : text);

    const foot = document.createElement('div');
    foot.className = 'wt-diag-foot';
    const closeBottom = document.createElement('button');
    closeBottom.type = 'button';
    closeBottom.className = 'wt-diag-close';
    closeBottom.dataset.action = 'close';
    closeBottom.textContent = 'Закрыть';
    foot.appendChild(closeBottom);

    card.appendChild(head);
    card.appendChild(body);
    card.appendChild(foot);
    overlay.appendChild(card);

    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      document.removeEventListener('keydown', onKey);
      overlay.classList.remove('is-open');
      setTimeout(function () {
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        __wtFocusReturn(opener, function () {
          return document.querySelector('#onlineSheet:not([hidden]) .online-diag');
        });
      }, 180);
    }
    function onKey(event) {
      if (event.key !== 'Escape' && event.key !== 'Esc') return;
      if (typeof __wtHasLayerAbove === 'function' && __wtHasLayerAbove(12100, overlay)) return;
      if (event.cancelable && typeof event.preventDefault === 'function') event.preventDefault();
      close();
    }

    [closeTop, closeBottom].forEach(function (button) {
      button.addEventListener('click', close);
    });
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });
    document.addEventListener('keydown', onKey);

    document.body.appendChild(overlay);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(function () { overlay.classList.add('is-open'); });
    } else {
      overlay.classList.add('is-open');
    }
    return overlay;
  }

  function stopSync() {
    stopNasRuntime();
    lineCountAuditStop?.(); lineCountAuditStop = null; lineCountAuditKey = ''; state.lineAudit = [];
    unsubscribers.forEach(u => { try { u(); } catch(e){} }); unsubscribers = [];
    if (usersUnsubscriber) { try { usersUnsubscriber(); } catch(e){} usersUnsubscriber = null; }
    if (reqsUnsubscriber) { try { reqsUnsubscriber(); } catch(e){} reqsUnsubscriber = null; }
  }
