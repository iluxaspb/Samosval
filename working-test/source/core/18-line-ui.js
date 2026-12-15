  // Явный реестр хуков Линии вместо подмен window.renderLine из фич.
  // Все модули канала выполняются в общем глобальном скоупе, поэтому фичи
  // вызывают registerLineHook напрямую. Хуки лежат списком, а вокруг
  // единственного базового отрисовщика вызывается один диспетчер — поэтому
  // снятие выключает хук сразу, а не только последний (прежняя цепочка
  // обёрток держала снятый хук в замыкании), и регистрация до загрузки
  // anim-speeds не теряется: свою версию anim-speeds отдаёт через
  // setLineRenderer (аудит 106, п.42). Порядок эффектов прежний: before — от
  // последней регистрации к первой, after — наоборот, то есть
  // line-motion-test → offline-feedback → anim-speeds. Каждая регистрация на
  // каждый вызов получает СВОЙ объект ctx: before и after одной пары делят его
  // (before кладёт состояние — after читает, в т.ч. ctx.result и ctx.error), а
  // соседние регистрации не видят ключей друг друга, даже если назовут их
  // одинаково. Раунд 1/5: общий ctx на всю отрисовку занижал контракт и ломал
  // изоляцию — хук с тем же ключом получал бы чужое состояние.
  const registeredLineHooks = [];
  let lineRenderTarget = null;
  let lineDispatchInstalled = false;
  let lineRenderPending = false;
  // Произвольные обёртки вокруг диспетчера (window.renderLine = (...args) =>
  // prev(...args), где prev — диспетчер) не поддерживаем: по контракту фичи
  // используют registerLineHook. Защита от повторного входа нужна только
  // чтобы такая обёртка не увела загрузку в бесконечный цикл.
  let lineDispatchDepth = 0;
  // Диспетчер хуков: лексическая привязка, поэтому присваивание
  // window.renderLine не может её затереть, и после чужой подмены диспетчер
  // возвращается на место.
  const lineRenderDispatch = function () {
    // Повторный вход = обёртка вокруг диспетчера вызвала его заново. Хуки уже
    // держит внешний вызов, поэтому здесь ничего не делаем: без рекурсии и без
    // второго цикла хуков. pending не трогаем — отложенный запрос не теряется.
    if (lineDispatchDepth > 0) return undefined;
    // Отрисовщик ещё не готов (anim-speeds не загружен): ранний запрос не
    // теряется и не бросает — одно фактическое обновление выполнит
    // setLineRenderer, когда отрисовщик появится, на уже свежих данных.
    if (typeof lineRenderTarget !== 'function') { lineRenderPending = true; return; }
    // Снимок списка: хук, зарегистрированный во время отрисовки, начнёт
    // работать со следующей — без удвоения вызовов в текущей.
    const hooks = registeredLineHooks.slice();
    const frames = hooks.map(entry => ({ spec: entry.spec, ctx: {} }));
    for (let i = frames.length - 1; i >= 0; i--) {
      const spec = frames[i].spec;
      if (typeof spec.before !== 'function') continue;
      try { spec.before(frames[i].ctx); } catch (e) { console.error('[line-hook:before]', e); }
    }
    // Результат и ошибка хранятся в локальных переменных: записи хуков в их
    // собственные ctx не меняют ни возвращаемое значение, ни пробрасываемую
    // ошибку — наружу всегда уходит исходный итог отрисовщика.
    let result, error, failed = false;
    lineDispatchDepth++;
    try {
      if (typeof lineRenderTarget === 'function') result = lineRenderTarget.apply(this, arguments);
    } catch (e) { error = e; failed = true; } finally { lineDispatchDepth--; }
    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i];
      const ctx = frame.ctx;
      ctx.result = result;
      if (failed) ctx.error = error;
      if (typeof frame.spec.after !== 'function') continue;
      try { frame.spec.after(ctx); } catch (e) { console.error('[line-hook:after]', e); }
    }
    if (failed) throw error;
    return result;
  };
  // Голое имя renderLine из core/04 и core/19 резолвится через глобальное
  // свойство, как на BASE: своей лексической привязки у него нет, поэтому
  // renderLine === window.renderLine, а обёртка direction-ui, заменяя
  // свойство, действует и для голых вызовов. У диспетчера привязка отдельная
  // (lineRenderDispatch), поэтому подмена window.renderLine его не затирает.
  function installLineDispatch() {
    if (lineDispatchInstalled) return;
    lineDispatchInstalled = true;
    window.renderLine = lineRenderDispatch;
  }
  // Базовый отрисовщик ставит владелец разметки (features/anim-speeds.js).
  // Диспетчер установлен с загрузки ядра, а direction-ui (modules.json: после
  // anim-speeds) оборачивает уже его, поэтому поздняя регистрация хука обёртку
  // не снимает, а подмена базового отрисовщика не теряет хуки.
  function setLineRenderer(fn) {
    // Обёртку, которая уже стоит в window (direction-ui) или сам диспетчер
    // базой не берём: такая обёртка зовёт диспетчер заново — была бы рекурсия.
    if (typeof fn !== 'function' || fn === lineRenderDispatch || window.renderLine === fn) return null;
    lineRenderTarget = fn;
    installLineDispatch();
    if (lineRenderPending) {
      lineRenderPending = false;
      // Ошибка отложенной отрисовки не валит загрузку модуля-владельца;
      // обычный вызов после готовности пробрасывает её как раньше.
      try { lineRenderDispatch(); } catch (e) { console.error('[line] отложенная перерисовка не удалась:', e); }
    }
    return fn;
  }
  function registerLineHook(phaseOrSpec, maybeFn) {
    const spec = (typeof phaseOrSpec === 'object' && phaseOrSpec !== null)
      ? phaseOrSpec
      : { [phaseOrSpec]: maybeFn };
    if (typeof spec.before !== 'function' && typeof spec.after !== 'function') return () => {};
    // Функция, назначенная в window напрямую, становится базой; диспетчер
    // возвращается на место (обёртку direction-ui не трогаем). Если это была
    // обёртка диспетчера, см. защиту от повторного входа в самом диспетчере.
    if (typeof window.renderLine === 'function' && window.renderLine !== lineRenderDispatch
        && !window.renderLine.__directionWrapped) {
      lineRenderTarget = window.renderLine;
      window.renderLine = lineRenderDispatch;
    }
    const entry = { spec };
    registeredLineHooks.push(entry);
    installLineDispatch();
    return () => {
      const i = registeredLineHooks.indexOf(entry);
      if (i < 0) return;
      registeredLineHooks.splice(i, 1);
    };
  }
  // Диспетчер ставится сразу при загрузке ядра: голое имя renderLine и
  // window.renderLine существуют до первого хука и до anim-speeds, а ранний
  // запрос запоминается до setLineRenderer (раунд 2/5).
  if (typeof window.renderLine === 'function' && window.renderLine !== lineRenderDispatch
      && !window.renderLine.__directionWrapped) {
    lineRenderTarget = window.renderLine;
  }
  installLineDispatch();
  // === П4: заморозка пересборки линии при удержании/касании ===
  // Карточки линии пересобираются через innerHTML; событие другого оператора
  // могло уничтожить кнопку прямо во время удержания (holdTimer из core/17
  // применяется к верному id, но кнопка «уезжала» из-под пальца). Пока идёт
  // удержание (кнопка .holding) или касание контейнера линии (pointerdown до
  // pointerup/cancel + грейс ~400 мс), перерисовка откладывается: расписание
  // renderLine (scheduleRenderLine в core/04) при активном флаге только
  // запоминает долг, а после снятия флага вызывает __lineFlushDeferred —
  // ни одно чужое действие не теряется, перерисовка выполняется позже.
  const LINE_HOLD_GRACE_MS = 400;
  let linePointerDown = false, linePointerGraceTimer = null;
  // Клавиатурное удержание (аудит 106, п.27): у клавиатуры нет pointerup,
  // поэтому заморозка снимается явным сигналом из core/17 (cancelHold), а
  // отложенный долг перерисовки выполняется сразу — без 400-мс грейса касания.
  let lineKeyboardHold = false;
  function lineHoldActive() {
    const holding = (typeof document.querySelector === 'function') ? !!document.querySelector('.holding') : false;
    return holding || lineKeyboardHold || linePointerDown || linePointerGraceTimer !== null;
  }
  window.__lineHoldActive = lineHoldActive;
  window.__lineKeyboardHoldStart = function () { lineKeyboardHold = true; };
  window.__lineKeyboardHoldEnd = function () {
    lineKeyboardHold = false;
    if (linePointerDown || linePointerGraceTimer !== null) return;
    if (!lineHoldActive() && typeof window.__lineFlushDeferred === 'function') window.__lineFlushDeferred();
  };
  function linePointerEnd() {
    if (!linePointerDown) return;
    linePointerDown = false;
    clearTimeout(linePointerGraceTimer);
    linePointerGraceTimer = setTimeout(() => {
      linePointerGraceTimer = null;
      if (!lineHoldActive() && typeof window.__lineFlushDeferred === 'function') window.__lineFlushDeferred();
    }, LINE_HOLD_GRACE_MS);
  }
  // Регистрация слушателей вынесена за пределы vm-моков юнит-тестов
  // (truck-phone-line.test.mjs исполняет этот файл без document.addEventListener).
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('pointerdown', e => {
      const t = e.target;
      if (t && typeof t.closest === 'function' && t.closest('#trucksLineList')) {
        linePointerDown = true;
        clearTimeout(linePointerGraceTimer);
        linePointerGraceTimer = null;
      }
    }, true);
    document.addEventListener('pointerup', linePointerEnd, true);
    document.addEventListener('pointercancel', linePointerEnd, true);
    // lostpointercapture — жест отдан системе (аудит 106, п.2): без него флаг
    // касания оставался поднятым и перерисовка линии «замерзала» навсегда.
    document.addEventListener('lostpointercapture', linePointerEnd, true);
  }

  window.addEventListener('working-test-tabel-v2-records-change', () => scheduleRender('renderHeaderStats'));
  // Шапка всегда показывает объект, календарную дату и тип выбранной смены
  // (design §10.1). v1 хранит дату в startDate, v2 — в workDate (ГГГГ-ММ-ДД);
  // тип приходит только от смены, а не выводится из времени.
  const SHIFT_TYPE_HEADER = { day: 'День', night: 'Ночь' };
  // В шапке тип смены — значок, а не слово: солнце днём, луна ночью. Слово
  // осталось в подсказке и в других местах (решение владельца 01.12.2026).
  const SHIFT_TYPE_ICON = { day: '☀️', night: '🌙' };
  function shiftHeaderDate() {
    if (!state.shift) return '';
    const raw = String(state.shift.workDate || state.shift.startDate || '');
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
    return iso ? iso[3] + '.' + iso[2] : raw;
  }
  function shiftHeaderKind() {
    if (!state.shift) return '';
    return SHIFT_TYPE_ICON[state.shift.shiftType || state.shift.workShift || state.shift.type] || '';
  }
  function shiftHeaderText() {
    if (!state.shift) return 'Смена не начата';
    const raw = String(state.shift.workDate || state.shift.startDate || '');
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
    const date = iso ? iso[3] + '.' + iso[2] + '.' + iso[1] : raw;
    // v1 line snapshot хранит тот же факт как workShift/type, v2-документ — как
    // shiftType. Без алиасов тип пропадал из шапки после любого v1-обновления,
    // хотя сама смена не менялась.
    const type = SHIFT_TYPE_HEADER[state.shift.shiftType || state.shift.workShift || state.shift.type] || '';
    return ['Смена от ' + (date || '—'), type].filter(Boolean).join(' · ');
  }
  function renderHeaderStats() {
    window.dispatchEvent(new Event('line-equipment-change'));
    let d = shiftHeaderDate() || 'Смена не начата'; let o = state.shift ? objectTitle(state.shift.objectId,state.shift.objectName) : 'Не выбран';
    let act = state.shift ? getActiveLineIds().filter(id => { let t = findTruck(id); if (!t || t.isGAI) return false; return !state.truckStatus[id] || state.truckStatus[id].ttnStatus !== true; }).length : 0;
    let logs = getLogs(); let stdLogs = logs.filter(l => !l.isGAI); let v = stdLogs.reduce((s,l)=>s+l.volume,0);
    const dateNode = document.getElementById('shiftDate'); if (dateNode) { dateNode.textContent = d; dateNode.title = shiftHeaderText(); }
    const kindNode = document.getElementById('shiftKind');
    if (kindNode) { const kind = shiftHeaderKind(); kindNode.textContent = kind; kindNode.hidden = !kind; kindNode.title = kind === '🌙' ? 'Ночная смена' : kind === '☀️' ? 'Дневная смена' : 'Тип смены'; }
    document.getElementById('headerObject').textContent = 'Объект: ' + o;
    renderShiftMyRights();
    document.getElementById('activeLineCount').textContent = act + ' маш.'; document.getElementById('totalTrips').textContent = stdLogs.length; document.getElementById('totalVolume').textContent = v + ' м³';
    const tabelCounts=document.getElementById('tabelV2Counts');if(tabelCounts&&permissionsLoaded&&hasTabAccess('timesheet'))import(new URL('./working-test/tabel-v2/summary.mjs',document.baseURI).href).then(m=>m.updateHeader(isNasRuntime()?nasTabelHost():{session:()=>({projectId:firebaseConfig.projectId,workspaceId:WORKSPACE_ID,uid:currentUid,role:currentUserRole,active:currentUserStatus==='active',view:hasTabAccess('timesheet')}),snapshot:()=>({shift:state.shift,trucks:state.trucks,statuses:state.truckStatus,logs:state.logs,audit:state.audit,lineAudit:state.lineAudit,archive:state.archive})},tabelCounts)).catch(()=>{tabelCounts.hidden=true;});else if(tabelCounts)tabelCounts.hidden=true;
  }

  // Личные права в этой смене (решение владельца 01.12.2026): «Ваши права:
  // Погрузка, ТТН». Строка нужна, чтобы человек понимал, почему у него есть
  // кнопка, которой нет у коллег. Пусто — строки нет: обычная роль ничего не
  // показывает, чтобы шапка не пухла.
  const SHIFT_RIGHT_LABELS = {
    action_arrive: 'приезд', action_load: 'погрузка', action_ttn: 'ТТН',
    action_no_return: 'без возврата', line_timer_reset: 'сброс таймера',
    edit_line: 'правка линии', close_shift: 'закрытие смены',
    start_shift: 'открытие смены', undo_action: 'отмена действия',
    edit_logs: 'правка рейсов', manage_trucks: 'техника', manage_objects: 'объекты',
    view_gai_report: 'листочки ГАИ', view_card_stats: 'статистика карточки',
    view_truck_phone: 'телефоны самосвалов', timesheet_edit: 'правка табеля'
  };
  function renderShiftMyRights() {
    const node = document.getElementById('shiftMyRights');
    if (!node) return;
    const own = typeof shiftMemberSelfRights === 'object' && shiftMemberSelfRights ? shiftMemberSelfRights : {granted: [], denied: []};
    const granted = Array.isArray(own.granted) ? own.granted : [];
    const denied = Array.isArray(own.denied) ? own.denied : [];
    const label = action => SHIFT_RIGHT_LABELS[action] || String(action).replace(/^action_/, '').replace(/_/g, ' ');
    if (!granted.length && !denied.length) { node.hidden = true; node.textContent = ''; node.removeAttribute('title'); return; }
    const plus = granted.map(label);
    const minus = denied.map(label);
    const parts = [];
    if (plus.length) parts.push('выдано: ' + plus.join(', '));
    if (minus.length) parts.push('отобрано: ' + minus.join(', '));
    node.textContent = 'Права: ' + (plus.length ? plus.join(', ') : minus.length ? 'как у роли, кроме ' + minus.join(', ') : '');
    node.title = 'Ваши права в этой смене — ' + parts.join('; ');
    node.hidden = false;
  }

  function tickTimers() {
    let now = Date.now(), cyc = (settings.cycleMinutes||15)*60000;
    document.querySelectorAll('.idle-timer').forEach(e=>{ let s=parseInt(e.getAttribute('data-since')); if(s) e.textContent=formatIdleDuration(now-s); });
    document.querySelectorAll('.load-age-card').forEach(el=>{el.textContent=formatLoadAge(el.dataset.timestamp);});
    document.querySelectorAll('.time-ago-card').forEach(e=>{ let t=parseInt(e.getAttribute('data-timestamp')); if(t) e.textContent=formatTimeAgo(t); });
    document.querySelectorAll('.cooldown-timer').forEach(e=>{ let l=parseInt(e.getAttribute('data-load-ts')); if(l) { let r=cyc-(now-l); if(r<=0) scheduleRenderLine(); else e.textContent=formatIdleDuration(r); } });
    let ticker = document.getElementById('tickerTimeAgo'); if(ticker) { let t=parseInt(ticker.getAttribute('data-timestamp')); if(t) ticker.textContent=formatTimeAgo(t); }
  }
  setInterval(tickTimers, 1000);

  // === БАЗА САМОСВАЛОВ И ОБЪЕКТОВ ===
  // Единая точка ветвления транспорта сохранения: в рабочей версии все
  // записи идут через сервер Ubuntu (nasProvider всегда 'ubuntu'), поэтому
  // firebase-ветки из функций сохранения удалены — ветвление живёт здесь.
  async function saveLineEvent(nasWork) {
    if (!isNasRuntime()) throw Error('Сохранение доступно только через сервер Ubuntu');
    return nasWork();
  }
  async function saveTruckToGlobalBase() {
    if (!requireEdit('manage_trucks')) return;
    let id = document.getElementById('editTruckId').value;
    let brand = document.getElementById('newTruckBrand').value.trim();
    let num = document.getElementById('newTruckNumber').value.trim();
    let vol = parseFloat(document.getElementById('newTruckVol').value);
    let type = document.getElementById('newTruckType').value;
    let isGAI = type === 'gai';
    if (!brand || !num) { appNotice('Заполните марку и госномер'); return; }
    if (!isGAI && (isNaN(vol) || vol <= 0)) { appNotice('Укажите объем'); return; }
    try {
      const editedId = id;
      await saveLineEvent(()=>nasSaveRecord('truck',id,{brand,number:num,defaultVol:isGAI?0:vol,isGAI},Number(document.getElementById('editTruckId').dataset.nasRevision)));
      await saveTruckPhoneFromBase(editedId);
      cancelEditTruck();
    } catch(e) { showError(e.message); }
  }
  // Телефон и имя водителя сохраняются отдельной записью: сбой телефона не отменяет
  // сохранение самого самосвала. Пустое поле телефона = «телефон не менять».
  async function saveTruckPhoneFromBase(id) {
    if(!id || !hasPermission('view_truck_phone') || !hasPermission('add_truck_phone')) return;
    // Телефон живёт только на Ubuntu-бэкенде: в firebase-режиме поля не сохраняем.
    if(typeof isNasRuntime === 'function' && !isNasRuntime()) return;
    const field = document.getElementById('newTruckPhone'); if(!field) return;
    if(!String(field.value||'').trim()) return;
    const phone = truckPhoneNormalizeInput(field.value);
    if(!phone) { appNotice('Телефон не сохранён: нужен номер с плюсом и 8–15 цифрами'); return; }
    const nameField = document.getElementById('newTruckDriver');
    const driverName = truckPhoneCleanName(nameField ? nameField.value : '');
    if(driverName === undefined) { appNotice('Телефон не сохранён: в имени допустимы буквы, цифры, пробел, точка, дефис, апостроф (до 80)'); return; }
    try { await truckPhoneRequest({ truckId:id, phone, driverName }); }
    catch(e) { showError('Телефон не сохранён: ' + (e && e.message ? e.message : 'ошибка')); }
  }
  function fillTruckPhoneFields(id) {
    const phoneGroup = document.getElementById('truckPhoneGroup'), driverGroup = document.getElementById('truckDriverGroup');
    const phoneField = document.getElementById('newTruckPhone'), driverField = document.getElementById('newTruckDriver');
    if(!phoneGroup || !driverGroup || !phoneField || !driverField) return;
    const canView = hasPermission('view_truck_phone'), canEdit = canView && hasPermission('add_truck_phone');
    const entry = canView ? truckPhoneEntry(id) : null;
    phoneGroup.style.display = canView ? 'block' : 'none';
    driverGroup.style.display = canView ? 'block' : 'none';
    phoneField.value = entry && entry.phone ? entry.phone : '';
    driverField.value = entry && entry.driverName ? entry.driverName : '';
    phoneField.disabled = !canEdit; phoneField.readOnly = !canEdit;
    driverField.disabled = !canEdit; driverField.readOnly = !canEdit;
  }
  function editGlobalTruck(id) {
    if(!requireEdit('manage_trucks')) return; let t=findTruck(id); if(!t) return;
    document.getElementById('editTruckId').dataset.nasRevision=String(nasRecordRevision('truck',id)||'');document.getElementById('editTruckId').value=t.id; document.getElementById('newTruckType').value=t.isGAI?'gai':'regular';
    document.getElementById('newTruckBrand').value=t.brand; document.getElementById('newTruckNumber').value=t.number; document.getElementById('newTruckVol').value=t.defaultVol||'';
    document.getElementById('formCardTitle').textContent='Редактировать'; document.getElementById('saveTruckBtn').textContent='💾 Сохранить'; document.getElementById('cancelEditBtn').style.display='block'; window.scrollTo(0,0); toggleVolInput();
    fillTruckPhoneFields(t.id);
    if(hasPermission('view_truck_phone')&&!truckPhoneEntry(t.id))truckPhoneRequest().then(()=>{if(document.getElementById('editTruckId').value===t.id)fillTruckPhoneFields(t.id);}).catch(()=>{});
  }
  function cancelEditTruck() {
    document.getElementById('editTruckId').value=''; document.getElementById('newTruckType').value='regular'; document.getElementById('newTruckBrand').value=''; document.getElementById('newTruckNumber').value=''; document.getElementById('newTruckVol').value='';
    const phoneGroup=document.getElementById('truckPhoneGroup'),driverGroup=document.getElementById('truckDriverGroup'),phoneField=document.getElementById('newTruckPhone'),driverField=document.getElementById('newTruckDriver');
    if(phoneGroup)phoneGroup.style.display='none'; if(driverGroup)driverGroup.style.display='none';
    if(phoneField){phoneField.value='';phoneField.disabled=true;phoneField.readOnly=true;} if(driverField){driverField.value='';driverField.disabled=true;driverField.readOnly=true;}
    document.getElementById('formCardTitle').textContent='Добавить самосвал'; document.getElementById('saveTruckBtn').textContent='➕ Добавить'; document.getElementById('cancelEditBtn').style.display='none'; toggleVolInput();
  }
  function toggleVolInput() { document.getElementById('volumeGroup').style.display = document.getElementById('newTruckType').value === 'gai' ? 'none' : 'block'; }
  async function deleteGlobalTruck(id) {
    if(!requireEdit('manage_trucks')) return; let t=findTruck(id); if(!t || !(await appConfirm('Удалить?'))) return;
    try { await saveLineEvent(()=>nasDeleteRecord('truck',id,nasRecordRevision('truck',id))); } catch(e){ showError(e.message); }
  }
  async function saveObjectToBase() {
    if (!requireEdit('manage_objects')) return;
    let id = document.getElementById('editObjectId').value, name = document.getElementById('newObjectNameBase').value.trim();
    if (!name) { appNotice('Введите имя'); return; }
    try { await saveLineEvent(()=>nasSaveRecord('object',id,{name},Number(document.getElementById('editObjectId').dataset.nasRevision)));cancelEditObject(); } catch(e){ showError(e.message); }
  }
  function editGlobalObject(id) { if(!requireEdit('manage_objects')) return; let o=state.objects.find(x=>x.id===id); if(!o) return; document.getElementById('editObjectId').dataset.nasRevision=String(nasRecordRevision('object',id)||'');document.getElementById('editObjectId').value=o.id; document.getElementById('newObjectNameBase').value=o.name; document.getElementById('formObjectCardTitle').textContent='Редактировать'; document.getElementById('saveObjectBtn').textContent='💾 Сохранить'; document.getElementById('cancelEditObjectBtn').style.display='block'; window.scrollTo(0,0); }
  function cancelEditObject() { document.getElementById('editObjectId').value=''; document.getElementById('newObjectNameBase').value=''; document.getElementById('formObjectCardTitle').textContent='Добавить объект'; document.getElementById('saveObjectBtn').textContent='➕ Добавить'; document.getElementById('cancelEditObjectBtn').style.display='none'; }
  async function deleteGlobalObject(id) {
    if(!requireEdit('manage_objects')) return; let o=state.objects.find(x=>x.id===id); if(!o || !(await appConfirm('Удалить?'))) return;
    try { await saveLineEvent(()=>nasDeleteRecord('object',id,nasRecordRevision('object',id))); } catch(e){ showError(e.message); }
  }

  // === АДМИН ПАНЕЛЬ ===
  const userAccessWrites=new Set();
  // Черновик ника: ввод живёт в поле до явного «Сохранить». Фоновые
  // перестроения списка (nasActiveRefresh ~15 с, снапшоты users/requests)
  // не должны уничтожать напечатанный текст: пока поле в фокусе,
  // перерисовка откладывается (паттерн refreshIncoming из
  // tabel-v2/workspace.mjs), а при перестроении значения и фокус полей
  // переживают innerHTML (сохранение/восстановление по data-nickname-uid).
  // Ф1 (1.8.1): то же удержание действует для select роли — открытый
  // список ролей не должен закрываться фоновой перерисовкой; выбор роли
  // по-прежнему отправляется мгновенно по onchange.
  // Ф2 (1.8.1): кнопки «Сохранить/Отмена» скрыты, пока не начат ввод ника.
  const nicknameDrafts=new Set();
  let adminDraftHoldTimer=null;
  function adminDraftFieldActive() {
    const active=document.activeElement, container=document.getElementById('usersListContainer');
    if (!active || typeof active.matches!=='function' || !container || typeof container.contains!=='function' || !container.contains(active)) return false;
    return active.matches('input:not([readonly]),textarea,select[data-role-uid]');
  }
  function adminDraftHoldActive() { return adminDraftFieldActive(); }
  function scheduleRenderAdminPanel() {
    clearTimeout(adminDraftHoldTimer);
    adminDraftHoldTimer=setTimeout(()=>{adminDraftHoldTimer=null;renderAdminPanel();},1000);
  }
  function collectDraftFields(container) {
    const drafts={};
    container.querySelectorAll('[data-nickname-uid]').forEach(f=>drafts[f.dataset.nicknameUid]={value:f.value,focused:f===document.activeElement});
    return drafts;
  }
  function restoreDraftFields(container,drafts) {
    container.querySelectorAll('[data-nickname-uid]').forEach(f=>{const d=drafts[f.dataset.nicknameUid];if(!d)return;f.value=d.value;if(d.focused)f.focus();});
  }
  // Ф2: кнопки «Сохранить/Отмена» видны только у полей с несохранённым
  // вводом. Признак «идёт ввод» — nicknameDrafts (uid), переживает
  // фоновые перерисовки, очищается сохранением/отменой.
  function setNicknameActionsVisible(container) {
    container.querySelectorAll('[data-nickname-uid]').forEach(f=>{
      const actions=f.parentElement?.querySelector('[data-nickname-actions]');
      if (actions) actions.style.display=nicknameDrafts.has(f.dataset.nicknameUid)?'inline-flex':'none';
    });
  }
  function onNicknameInput() {
    const uid=this.dataset.nicknameUid;
    const original=state.users.find(u=>u.id===uid)?.nickname||'';
    if (this.value!==original) nicknameDrafts.add(uid); else nicknameDrafts.delete(uid);
    const actions=this.parentElement?.querySelector('[data-nickname-actions]');
    if (actions) actions.style.display=nicknameDrafts.has(uid)?'inline-flex':'none';
  }
  function cancelUserNicknameDraft(uid) {
    const field=document.querySelector('[data-nickname-uid="'+uid+'"]');
    const original=state.users.find(u=>u.id===uid)?.nickname||'';
    if (field) field.value=original;
    nicknameDrafts.delete(uid);
    const actions=field?.parentElement?.querySelector('[data-nickname-actions]');
    if (actions) actions.style.display='none';
  }
  function renderAdminPanel() {
    if (!canAdmin()) return;
    renderRegistrationRequests();
    if (adminDraftHoldActive()) { scheduleRenderAdminPanel(); return; }
    const active = state.users.filter(u => u.status !== 'pending');
    const container=document.getElementById('usersListContainer');
    const drafts=collectDraftFields(container);
    container.innerHTML = active.map(u => { const isMe = u.id === currentUid; const isLocked = isNasRuntime()?u.protected===true:isForcedAdminEmail(u.email); const accessible=u.status!=='disabled'; return `<div class="user-row ${accessible?'':'user-access-limited'}"> <div class="user-row-top"><div class="user-email">${escapeHtml(u.email)}</div><div style="display:flex;gap:4px;align-items:center;"><input type="text" class="form-control" style="width:100px; padding:4px; font-size:12px;" data-nickname-uid="${escapeHtml(u.id)}" value="${escapeHtml(u.nickname||'')}" aria-label="Ник: ${escapeHtml(u.email)}"><span data-nickname-actions style="display:none;gap:4px;align-items:center;"><button type="button" class="btn btn-secondary btn-small" style="padding:4px 10px; font-size:12px; min-height:0;" data-nickname-cancel="${escapeHtml(u.id)}">Отмена</button><button type="button" class="btn btn-secondary btn-small" style="padding:4px 10px; font-size:12px; min-height:0;" data-nickname-save="${escapeHtml(u.id)}">Сохранить</button></span></div></div><div class="user-row-bottom"><select class="form-control" data-role-uid="${escapeHtml(u.id)}" onchange="changeUserRole('${u.id}', this.value)">${Object.keys(ROLES).map(r=>`<option value="${r}" ${r===u.role?'selected':''}>${ROLES[r].label}</option>`).join('')}</select>${!isMe&&!isLocked?`<button class="btn-del" onclick="deleteUser('${u.id}')">Удалить</button>`:''}</div><div class="user-access-row"><span>${accessible?'Доступ разрешён':'Доступ ограничен'}${isMe?'<small>Ваша учётная запись</small>':isLocked?'<small>Владелец приложения</small>':''}</span><label class="toggle-switch" title="${isMe?'Нельзя ограничить собственный доступ':isLocked?'Доступ владельца защищён':'Временно разрешить или ограничить доступ'}"><input type="checkbox" role="switch" data-user-access="${escapeHtml(u.id)}" aria-label="Доступ: ${escapeHtml(u.nickname||u.email)}" ${accessible?'checked':''} ${isMe||isLocked||userAccessWrites.has(u.id)?'disabled':''}><span class="toggle-slider"></span></label><label class="user-bug-report" title="Может сообщать об ошибках: кнопка 🐞 на экранах приложения"><input type="checkbox" data-user-bug-report="${escapeHtml(u.id)}" aria-label="Может сообщать об ошибках: ${escapeHtml(u.nickname||u.email)}" ${u.bugReport===true?'checked':''} ${userAccessWrites.has(u.id)?'disabled':''}> 🐞</label></div></div>`; }).join('');
    restoreDraftFields(container,drafts);
    container.querySelectorAll('[data-nickname-uid]').forEach(f=>f.oninput=onNicknameInput);
    setNicknameActionsVisible(container);
    container.querySelectorAll('[data-nickname-save]').forEach(b=>b.onclick=()=>saveUserNicknameDraft(b.dataset.nicknameSave));
    container.querySelectorAll('[data-nickname-cancel]').forEach(b=>b.onclick=()=>cancelUserNicknameDraft(b.dataset.nicknameCancel));
    document.querySelectorAll('[data-user-access]').forEach(input=>input.onchange=()=>setUserAccess(input.dataset.userAccess,input.checked));
    container.querySelectorAll('[data-user-bug-report]').forEach(input=>input.onchange=()=>setUserBugReport(input.dataset.userBugReport,input.checked));
  }
  async function setUserAccess(uid, enabled) {
    return saveLineEvent(()=>runNasAdminAction('user.access',{uid,enabled}));
  }
  // Личная галочка 🐞 «может сообщать об ошибках» (решение владельца
  // 01.12.2026): право не ролевое, поэтому живёт в профиле пользователя и
  // сохраняется обычной операцией доступа. Пока запрос идёт, галочка заперта,
  // чтобы двойное нажатие не отправило два изменения.
  async function setUserBugReport(uid, enabled) {
    if (!canAdmin() || userAccessWrites.has(uid)) return;
    userAccessWrites.add(uid);
    try { return await saveLineEvent(()=>runNasAdminAction('user.bug_report',{uid,enabled})); }
    finally { userAccessWrites.delete(uid); }
  }
  async function saveUserNicknameDraft(uid) {
    if (!canAdmin()) return;
    const field=document.querySelector('[data-nickname-uid="'+uid+'"]');
    if (!field) return;
    // Ошибку показывает runNasAdminAction (21-nas-runtime); поле не
    // очищается — черновик защищён восстановлением после перерисовки,
    // кнопки остаются, чтобы повторить или отменить.
    const ok=await updateUserNickname(uid, field.value);
    if (ok) cancelUserNicknameDraft(uid);
  }
  async function updateUserNickname(uid, nickname) { if (!canAdmin()) return; return saveLineEvent(()=>runNasAdminAction('user.nickname',{uid,nickname:nickname.trim()})); }
  async function changeUserRole(uid, newRole) { if (!canAdmin()) return; return saveLineEvent(()=>runNasAdminAction('user.role',{uid,role:newRole})); }
  async function deleteUser(uid) { if (!canAdmin() || !(await appConfirm('Удалить доступ?'))) return; return saveLineEvent(()=>runNasAdminAction('user.delete',{uid})); }
  const registrationDecisions = new Set();
  async function decideRegistration(reqId, approve) {
    if (!canAdmin() || registrationDecisions.has(reqId)) return;
    const role=document.getElementById('req_role_'+reqId)?.value || 'viewer';
    if (approve && !Object.prototype.hasOwnProperty.call(ROLES,role)) {showError('Выберите роль');return;}
    if (!approve && !(await appConfirm('Отклонить заявку и закрыть доступ пользователю?'))) return;
    return saveLineEvent(()=>runNasAdminAction(approve?'registration.approve':'registration.reject',approve?{uid:reqId,role}:{uid:reqId}));
  }
  async function approveRequest(reqId) { return decideRegistration(reqId,true); }
  async function rejectRequest(reqId) { return decideRegistration(reqId,false); }
  async function addNewUser() {
    if (!canAdmin()) return;
    const email = document.getElementById('newUserEmail').value.trim(); const pass = document.getElementById('newUserPassword').value; const role = document.getElementById('newUserRole').value;
    if (!email || !pass) { showError('Заполните поля'); return; }
    // Учётную запись создаёт сервер Ubuntu. Пароль уходит только в запросе
    // регистрации, в интерфейсе и журналах не сохраняется.
    try{
      const base=(typeof nasApiBase==='function'?nasApiBase():'').replace(/\/+$/,'');
      if(!base)throw Error('Не настроен адрес сервера Ubuntu');
      const response=await fetch(base+'/api/v1/auth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email,password:pass,device:wtDeviceInfo()}),credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer'});
      let payload=null;try{payload=await response.json();}catch(_){}
      if(!response.ok)throw Error(wtAuthMessage(payload&&typeof payload.error==='string'?payload.error:'http-'+response.status));
      const uid=payload&&payload.profile&&typeof payload.profile.uid==='string'?payload.profile.uid:'';
      if(!uid)throw Error('Сервер не вернул учётную запись');
      await refreshNasAdministration();
      await nasAdminAction('registration.approve',{uid,role});
      showToastEl('Пользователь создан на Ubuntu',false);
    }
    catch(error){showError('Создание доступа не завершено: '+error.message);}
    finally{document.getElementById('newUserPassword').value='';}
  }
  function renderPermissionsMatrix(){
    const role=document.getElementById('permRoleSelect').value,config=permissionsConfig[role]||{tabs:[],actions:[]},cont=document.getElementById('permissionsMatrixContainer');
    // «Хозяин смены» — не роль пользователя, а набор прав, который включается
    // только в смене, которой человек ведёт (решение владельца 01.12.2026).
    // Поэтому он живёт отдельной группой в списке и с отдельной подписью.
    const isOwnerRole=role==='shift_owner';
    const groups=[['Смена и линия',['start_shift','close_shift','edit_line','manage_shift_members']],['Работа самосвалов',['action_arrive','action_load','action_ttn','action_no_return','line_timer_reset']],['Последнее действие в статусе',['undo_action','undo_any']],['Журнал отмены и восстановления',['history_view','history_undo_own','history_undo_any','history_redo_own','history_redo_any']],['Данные и архив',['edit_logs','manage_trucks','manage_objects','archive_edit','archive_delete','import_backup']],['Чат',['chat_write']],['Отображение',['view_card_stats','view_header','view_gai_report','view_reis_in_ticker']]];
    const known=new Set(groups.flatMap(g=>g[1])),extra=[...new Set([...ALL_ACTIONS,...(config.actions||[])])].filter(x=>!known.has(x)&&!x.startsWith('tabel_tab_'));if(extra.length)groups.push(['Другие возможности',extra]);
    cont.innerHTML='<input id="permissionSearch" class="form-control" type="search" placeholder="Найти право…" aria-label="Поиск прав" style="margin-bottom:12px"><p style="color:var(--muted);font-size:12px">'+(isOwnerRole?'Права хозяина смены. Он может делать это сам и выдавать участникам — но не больше. Действуют только в смене, которой он ведёт; вне смены и в чужих сменах прав нет.':'Администратор имеет полный доступ. Новые права журнала у остальных ролей выключены, пока вы их не включите. Изменения применяются кнопкой сохранения.')+'</p>';
    function section(title,ids,type,labels,selected){const block=document.createElement('section');block.className='perm-group';const h=document.createElement('div');h.className='perm-group-header';h.textContent=title;block.append(h);const list=document.createElement('div');list.className='perm-list';for(const id of ids){const label=document.createElement('label');label.className='perm-item';label.dataset.search=(title+' '+(labels[id]||id)).toLowerCase();const input=document.createElement('input');input.type='checkbox';input.dataset.type=type;input.value=id;input.checked=selected.includes(id);label.append(input,document.createTextNode(' '+(labels[id]||id)));list.append(label);}block.append(list);cont.append(block);}
    section('Доступные вкладки',ALL_TABS.filter(t=>t!=='admin'),'tab',TAB_LABELS,config.tabs||[]);for(const [title,ids] of groups)section(title,ids,'action',ACTION_LABELS,config.actions||[]);
    // Табель: гранулярные вкладки. Пока роли не выдано ни одного права tabel_tab_*,
    // показываем состояние «по умолчанию: все вкладки» и ничего не сохраняем,
    // пока администратор не включит выборочный набор.
    if(role!=='admin'){
      const tabelIds=['tabel_tab_request','tabel_tab_shift','tabel_tab_table','tabel_tab_catalog','tabel_tab_history'];
      const configured=(config.actions||[]).filter(x=>tabelIds.includes(x));
      const customized=configured.length>0;
      const block=document.createElement('section');block.className='perm-group';
      const h=document.createElement('div');h.className='perm-group-header';h.textContent='Табель';block.append(h);
      const note=document.createElement('p');note.style='color:var(--muted);font-size:12px;margin:0 0 8px';
      note.textContent=customized?'Отмечены только вкладки табеля, доступные этой роли.':'По умолчанию: все вкладки. Снимите галочки, чтобы ограничить вкладки табеля для этой роли (полный сброс галочек вернёт все вкладки).';
      block.append(note);
      const list=document.createElement('div');list.className='perm-list';
      for(const id of tabelIds){
        const label=document.createElement('label');label.className='perm-item';label.dataset.search=('Табель '+(ACTION_LABELS[id]||id)).toLowerCase();
        const input=document.createElement('input');input.type='checkbox';input.dataset.type='action';input.value=id;
        input.checked=customized?configured.includes(id):true;
        label.append(input,document.createTextNode(' '+(ACTION_LABELS[id]||id).replace('Табель: ','')));
        list.append(label);
      }
      block.append(list);cont.append(block);
    }
    if(isOwnerRole){
      // Три права хозяина не делегируются: добавлять/убирать людей он может
      // сам, но выдать это участнику нельзя. В матрице они под замком, чтобы
      // администратор не искал, почему галочка «не сохраняется».
      const lock=cont.querySelector('input[data-type="action"][value="manage_shift_members"]');
      if(lock){
        lock.checked=true;lock.disabled=true;
        const mark=document.createElement('span');mark.textContent=' 🔒 только хозяин';mark.style='color:var(--muted);font-size:12px';
        lock.parentElement.append(mark);
      }
      const block=document.createElement('section');block.className='perm-group';
      const h=document.createElement('div');h.className='perm-group-header';h.textContent='Управление сменой';block.append(h);
      const list=document.createElement('div');list.className='perm-list';
      const label=document.createElement('label');label.className='perm-item';label.dataset.search='хозяин отбирать права отобрать';
      const input=document.createElement('input');input.type='checkbox';input.dataset.type='action';input.value='shift_owner_revoke';
      input.checked=(config.switches||[]).includes('shift_owner_revoke');
      label.append(input,document.createTextNode(' Хозяин может отбирать права (не только выдавать)'));
      list.append(label);block.append(list);cont.append(block);
    }
    document.getElementById('permissionSearch').oninput=e=>{const q=e.target.value.trim().toLowerCase();cont.querySelectorAll('.perm-item').forEach(x=>x.hidden=!x.dataset.search.includes(q));cont.querySelectorAll('.perm-group').forEach(x=>x.hidden=![...x.querySelectorAll('.perm-item')].some(l=>!l.hidden));};
  }

  async function savePermissions() {
    if (!canAdmin()) return;
    const role = document.getElementById('permRoleSelect').value;
    const cont = document.getElementById('permissionsMatrixContainer');
    const tabs = Array.from(cont.querySelectorAll('input[data-type="tab"]:checked')).map(i => i.value);
    let actions = Array.from(cont.querySelectorAll('input[data-type="action"]:checked')).map(i => i.value);
    // Полный набор вкладок табеля == состояние по умолчанию: не записываем
    // tabel_tab_* в роль, чтобы старые конфигурации не менялись без причины.
    const tabelAll = ['tabel_tab_request','tabel_tab_shift','tabel_tab_table','tabel_tab_catalog','tabel_tab_history'];
    if (tabelAll.every(id => actions.includes(id))) actions = actions.filter(id => !tabelAll.includes(id));
    return saveLineEvent(()=>runNasAdminAction('permissions.replace',{role,permissions:{tabs,actions}}));
  }

  // Панель длинных ошибок: одна на всё приложение, по центру экрана,
  // закрывается только кнопкой «Понятно» (без таймера и закрытия по клику
  // мимо панели).
  //
  // Второй аргумент: `autoStatus` — результат локальной автоотправки,
  // `details` — подробности, `onRead` —
  // «человек прочитал». Раньше отказ вроде «прибытие уже отметил другой
  // оператор» висел в шапке, пока не зайдёшь в «Онлайн» → «Диагностика» и не
  // пролистаешь вниз; теперь достаточно прочитать окно и нажать любую кнопку.
  // Кнопка «Сообщить о проблеме» в окне ошибки (договор
  // docs/bug-report-20261201.md, п. 1.1): отправка только по нажатию. Жалобу
  // уводит модуль features/bug-report.js — тем же путём, что и кнопка 🐞.
  function showErrorPanel(html, options) {
    const opts = options || {};
    // Сколько ждём автоотчёт, прежде чем вернуть ручную кнопку.
    const AUTO_WAIT_MS = 8000;
    let panel = document.getElementById('errorPanel');
    // Отчёт отправляется из локального завершения Promise ниже — не через
    // глобальную точку входа, чтобы жизненный цикл CTA оставался у этой панели.
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'errorPanel';
      panel.className = 'error-panel';
      panel.setAttribute('role', 'alert');
      panel.innerHTML = '<div class="error-panel-text"></div>'
        // Жалоба №79 (05.12.2026): владельцу непонятно, что делает кнопка.
        // Подсказка прямо в окне объясняет: нажмите «Сообщить о проблеме» —
        // разработчик исправит.
        + '<div class="error-panel-hint">Нажмите кнопку «Сообщить о проблеме», и разработчик исправит эту проблему</div>'
        + '<div class="error-panel-details" hidden></div>'
        + '<div class="error-panel-actions">'
        + '<button type="button" class="btn btn-secondary error-panel-more" hidden>Подробнее</button>'
        // «Сообщить о проблеме» — только по кнопке, без автоматической
        // отправки (решение владельца 01.12.2026, договор п. 1.1). Кнопку
        // показывает features/bug-report.js, когда у человека есть право 🐞.
        + '<button type="button" class="btn btn-secondary error-panel-send" hidden>Сообщить о проблеме</button>'
        + '<button type="button" class="btn btn-secondary error-panel-close">Понятно</button>'
        + '</div>';
      // Слушатели ставятся один раз на всю жизнь панели: она переиспользуется.
      const readOnce = () => {
        if (panel.dataset.read === '1') return;
        panel.dataset.read = '1';
        const callback = panel.__wtOnRead;
        panel.__wtOnRead = null;
        if (typeof callback === 'function') { try { callback(); } catch (_) { /* не критично */ } }
      };
      // «Сообщить о проблеме» — тоже действие по ошибке: строка в шапке
      // должна погаснуть, как после «Понятно».
      panel.__wtReadOnce = readOnce;
      panel.querySelector('.error-panel-close').addEventListener('click', () => {
        readOnce();
        panel.classList.remove('open');
      });
      panel.querySelector('.error-panel-more').addEventListener('click', () => {
        // «Подробнее» не закрывает окно: человек ещё читает. Но ошибка уже
        // считается прочитанной — строка в шапке гаснет сразу.
        readOnce();
        const box = panel.querySelector('.error-panel-details');
        if (box) box.hidden = !box.hidden;
      });
      // Кнопка «Сообщить о проблеме» (договор docs/bug-report-20261201.md,
      // п. 1.1). Отправка только по нажатию: сама жалоба уходит модулем
      // features/bug-report.js тем же путём, что и кнопка 🐞. Слушатель —
      // свойством onclick, чтобы у панели осталось ровно два слушателя.
      const send = panel.querySelector('.error-panel-send');
      if (send) send.onclick = () => {
        readOnce();
        const textNode = panel.querySelector('.error-panel-text');
        const text = String(textNode ? textNode.textContent || textNode.innerHTML : '').replace(/^⚠️\s*/, '').trim();
        if (typeof window.sendBugReportFromError === 'function') window.sendBugReportFromError(text);
      };
      document.body.appendChild(panel);
    }
    panel.querySelector('.error-panel-text').innerHTML = html;
    const details = panel.querySelector('.error-panel-details');
    const more = panel.querySelector('.error-panel-more');
    const hasDetails = typeof opts.details === 'string' && opts.details.length > 0;
    if (details) {
      details.innerHTML = hasDetails ? opts.details : '';
      details.hidden = true;
    }
    if (more) more.hidden = !hasDetails;
    // Право 🐞 личное: без него кнопки отправки в окне ошибки нет.
    const sendBtn = panel.querySelector('.error-panel-send');
    if (sendBtn) {
      sendBtn.disabled = false;
      sendBtn.textContent = 'Сообщить о проблеме';
      let allowed = false;
      try { allowed = typeof canBugReport === 'function' && canBugReport(); } catch (_) { allowed = false; }
      const previousStatus = opts.autoReport === true ? (opts.autoStatus || panel.dataset.autoStatus) : '';
      const alreadySent = ['sent', 'queued', 'already_sent'].includes(previousStatus);
      const pending = previousStatus === 'pending';
      sendBtn.hidden = pending || (!alreadySent && !allowed);
      sendBtn.disabled = alreadySent || pending;
      sendBtn.textContent = alreadySent ? 'Сведения об ошибке уже были отправлены администратору' : 'Сообщить о проблеме';
    }
    panel.dataset.read = '0';
    panel.__wtOnRead = typeof opts.onRead === 'function' ? opts.onRead : null;
    const token = (Number(panel.dataset.autoToken) || 0) + 1;
    panel.dataset.autoToken = String(token);
    panel.dataset.autoStatus = 'not_sent';
    const plain = String(html || '').replace(/<[^>]*>/g, ' ').replace(/^⚠️\s*/, '').replace(/\s+/g, ' ').trim();
    const sendButton = panel.querySelector('.error-panel-send');
    if (sendButton) { sendButton.hidden = true; sendButton.disabled = false; sendButton.textContent = 'Сообщить о проблеме'; }
    // Автоотчёт — только явный opt-in конкретного технического обработчика
    // (`showError(msg, { autoReport: true })`). Обычное предупреждение,
    // validation, 403 и конфликт жалобы не создают: их показывает панель,
    // а отчёт остаётся ручным по кнопке.
    const auto = opts.autoReport === true && plain && typeof window.__wtAutoError === 'function'
      ? window.__wtAutoError('modal', plain, { autoReport: true })
      : null;
    if (!auto && sendButton) {
      let permitted = false;
      try { permitted = typeof canBugReport === 'function' && canBugReport(); } catch (_) {}
      sendButton.hidden = !permitted;
    }
    if (auto && typeof auto.then === 'function') {
      panel.dataset.autoStatus = 'pending';
      panel.querySelector('.error-panel-send').hidden = true;
      // Ограниченное ожидание: если автоотчёт не завершился, считаем его
      // неотправленным и возвращаем ручную кнопку (при праве 🐞), иначе она
      // осталась бы скрытой навсегда.
      let settled = false;
      let waitTimer = 0;
      const finish = status => {
        if (settled) return;
        settled = true;
        try { clearTimeout(waitTimer); } catch (_) {}
        if (panel.dataset.autoToken !== String(token)) return;
        panel.dataset.autoStatus = status;
        const send = panel.querySelector('.error-panel-send');
        if (['sent', 'queued', 'already_sent'].includes(status)) {
          send.hidden = false;
          send.disabled = true;
          send.textContent = 'Сведения об ошибке уже были отправлены администратору';
        } else {
          let permitted = false;
          try { permitted = typeof canBugReport === 'function' && canBugReport(); } catch (_) {}
          send.hidden = !permitted;
          send.disabled = false;
          send.textContent = 'Сообщить о проблеме';
        }
      };
      waitTimer = setTimeout(() => finish('not_sent'), AUTO_WAIT_MS);
      Promise.resolve(auto).then(result => finish(result && result.status || 'not_sent')).catch(() => finish('not_sent'));
    }
    panel.classList.add('open');
  }
  function showError(msg, options) {
    console.error(msg);
    if (typeof linkHintOffline==='function'?linkHintOffline():!navigator.onLine) { showToastEl(`📴 Нет сети`, true); return; }
    // Обычное предупреждение жалобы не создаёт. Длинный текст уходит в панель и
    // получает opt-in только от конкретного технического обработчика; короткое
    // сообщение остаётся toast без кнопки (договор §1.1).
    if (String(msg).length > 60) { showErrorPanel(`⚠️ ${escapeHtml(msg)}`, options); return; }
    showToastEl(`⚠️ ${escapeHtml(msg)}`, true);
  }
  function resetToast(t) { t.className = 'toast'; t.innerHTML = ''; }
  function showToastEl(html, isError, isUndo) {
    if(window.__gameDeferToast?.(html,isError,isUndo))return;
    let t = document.getElementById('toast'); if (!t) return;
    clearTimeout(toastTimer1); clearTimeout(toastTimer2);
    t.className = 'toast' + (isError ? ' error' : '') + (isUndo ? ' slide-right-to-left' : '');
    t.innerHTML = html; void t.offsetWidth; t.classList.add('show');
    toastTimer1 = setTimeout(() => { t.classList.remove('show'); t.classList.add('hide'); toastTimer2 = setTimeout(() => resetToast(t), 700); }, 2500);
  }
  function showToast(msgHtml, tickerHtml, actionObj) { if (actionObj) pushNotification(actionObj, tickerHtml || msgHtml); else showToastEl(msgHtml, false); }
  async function pushNotification(actionObj, htmlText) {
    pendingStart();
    try { await refs.notifications.add(Object.assign({}, actionObj, { html: htmlText, timestamp: Date.now(), createdBy: getUserName(), createdByEmail: currentEmail || '' })); cleanupNotifications().catch(()=>{}); }
    catch(e) { console.warn(e); } finally { pendingEnd(); }
  }
  let notifCleanupPending = false;
  async function cleanupNotifications() {
    if (notifCleanupPending) return; notifCleanupPending = true;
    try { let snap = await refs.notifications.orderBy('timestamp', 'desc').limit(100).get(); if (snap.size < 100) return; let oldTs = snap.docs[snap.docs.length - 1].data().timestamp; let oldSnap = await refs.notifications.where('timestamp', '<', oldTs).get(); let batch = db.batch(); let cnt=0; oldSnap.forEach(d=>{batch.delete(d.ref);cnt++;}); if(cnt>0) await tfAwait(batch.commit()); }
    catch(e) {} finally { notifCleanupPending = false; }
  }
  async function clearAllNotifications() { try { let snap = await refs.notifications.get(); if(!snap.size) return; let b=db.batch(); snap.forEach(d=>b.delete(d.ref)); await tfAwait(b.commit()); } catch(e){} }
  function canUndoCurrent(last) { if (!hasPermission('undo_action') && !hasPermission('undo_any')) return false; if (hasPermission('undo_any')) return true; return last.createdByEmail === currentEmail; }

  function renderStatusTicker() {
    let t = document.getElementById('statusTicker'); if (!t) return;
    // Заголовок полосы называет объект, когда открыто несколько смен: иначе
    // действие одного объекта легко принять за действие другого.
    function scopeLabel(item) {
      let count = 0;
      try { count = Number(window.__wtVisibleShiftCount && window.__wtVisibleShiftCount()) || 0; } catch (_) { count = 0; }
      if (count < 2) return 'ПОСЛЕДНЕЕ ДЕЙСТВИЕ';
      const name = String((item && item.objectName) || (state.shift && state.shift.objectName) || '').trim();
      return name ? 'ПОСЛЕДНЕЕ ДЕЙСТВИЕ · ' + name : 'ПОСЛЕДНЕЕ ДЕЙСТВИЕ';
    }
    function refreshStripBadges() { try { window.__wtRefreshShiftBadges && window.__wtRefreshShiftBadges(); } catch (_) {} }
    let last = offlineLocalTicker() || lastValidNotification();
    if (!last) { t.style.display = 'none'; t.innerHTML = ''; lastTickerTs = 0; lastTickerId = null; refreshStripBadges(); return; }
    let isNew = (last.timestamp || 0) !== lastTickerTs; let isNewId = last.id !== lastTickerId;
    if (t.style.display === 'none' || !t.querySelector('.ticker-text-wrapper')) {
      t.style.display = 'flex';
      t.innerHTML = `<div class="ticker-row-top"><span id="tickerScope">${escapeHtml(scopeLabel(last))}</span><span id="tickerTimeAgo" class="ticker-time" data-timestamp="${last.timestamp||Date.now()}">${formatTimeAgo(last.timestamp)}</span></div><div class="ticker-row-bottom"><div class="ticker-text-wrapper"><div class="ticker-left active">${last.html||''}</div></div>${canUndoCurrent(last) ? `<button class="btn-undo" onclick="${last.offlinePending?'undoLastOfflineAction()':'undoLastAction()'}" title="Отменить">↩</button>` : ''}</div>`;
      lastTickerTs = last.timestamp || 0; lastTickerId = last.id; t.classList.remove('flash'); void t.offsetWidth; t.classList.add('flash'); refreshStripBadges(); return;
    }
    // Смена могла переключиться, а запись остаться той же: заголовок полосы
    // обязан называть объект выбранной смены, иначе он врёт.
    const scopeEl = document.getElementById('tickerScope');
    const scopeText = scopeLabel(last);
    if (scopeEl && scopeEl.textContent !== scopeText) scopeEl.textContent = scopeText;
    if (isNew && isNewId) {
      let wrapper = t.querySelector('.ticker-text-wrapper'); let oldText = wrapper.querySelector('.ticker-left.active');
      if (oldText) { let newText = document.createElement('div'); newText.className = 'ticker-left enter'; newText.innerHTML = last.html || ''; wrapper.appendChild(newText); void newText.offsetWidth; oldText.classList.remove('active'); oldText.classList.add('leave'); newText.classList.remove('enter'); newText.classList.add('active'); setTimeout(() => { if (oldText.parentNode) oldText.remove(); }, 800); }
      let undoBtn = t.querySelector('.btn-undo'); let canUndo = canUndoCurrent(last);
      if (canUndo && !undoBtn) { let btn = document.createElement('button'); btn.className = 'btn-undo'; btn.innerHTML = '↩'; btn.onclick = last.offlinePending?undoLastOfflineAction:undoLastAction; t.querySelector('.ticker-row-bottom').appendChild(btn); } else if (!canUndo && undoBtn) { undoBtn.remove(); }
      if(undoBtn&&canUndo)undoBtn.onclick=last.offlinePending?undoLastOfflineAction:undoLastAction;
      let timeEl = document.getElementById('tickerTimeAgo'); if(timeEl) { timeEl.textContent = formatTimeAgo(last.timestamp); timeEl.setAttribute('data-timestamp', last.timestamp); }
      t.classList.remove('flash'); void t.offsetWidth; t.classList.add('flash'); lastTickerTs = last.timestamp || 0; lastTickerId = last.id;
    }
  }
  let undoActionInFlight = false;
  async function undoLastAction() {
    if (undoActionInFlight) return;
    if (!hasPermission('undo_action') && !hasPermission('undo_any')) { showError('Нет права отменять действия'); return; }
    const last = lastValidNotification(); if (!last) return;
    if (!hasPermission('undo_any') && last.createdByEmail !== currentEmail) { showError('Можно отменить только своё действие'); return; }
    if (!['arrive','load','ttn'].includes(last.type)) { showError('Это действие отменяется через историю администратора'); return; }
    if (!(await appConfirm('Отменить действие?'))) return;
    undoActionInFlight = true; pendingStart();
    try {
      if (truckStatusWrites[last.truckId]) await truckStatusWrites[last.truckId];
      const localStatus = state.truckStatus[last.truckId];
      if (!localStatus) throw {code:'status-missing',message:'Статус машины не загружен. Обновите страницу'};
      const before = {...localStatus};
      const observedRevision=truckServerRevisions[last.truckId]||0;
      const notificationRef = refs.notifications.doc(last.id), statusRef = refs.truckStatus.doc(last.truckId);
      let update = null;
      await db.runTransaction(async tx => {
        const notification = await tx.get(notificationRef);
        const status = await tx.get(statusRef);
        const logRef = last.type === 'load' && last.logId ? refs.logs.doc(last.logId) : null;
        const log = logRef ? await tx.get(logRef) : null;
        // A notification is a presentation record, not the source of truth for
        // the current TTN state. It may be absent after cleanup or a delayed
        // listener update; the status transaction still proves whether this
        // exact TTN can be undone. Arrive/load keep the stricter notification
        // requirement because they also need their durable history/log.
        if (!notification.exists && last.type !== 'ttn') throw {code:'already-undone',message:'Действие уже отменено'};
        if (notification.exists && !hasPermission('undo_any') && notification.data().createdByEmail !== currentEmail) throw {code:'not-owner',message:'Можно отменить только своё действие'};
        if (!status.exists) throw {code:'status-missing',message:'Самосвал отсутствует на линии'};
        const current = status.data();
        const keys=['shiftId','onLine','arriveStatus','arriveTimestamp','arriveBy','lastLoadTimestamp','lastLoadBy','loadedAfterArrive','ttnStatus','ttnBy','ttnLogId','cycleRevision','lastLoadLogId','ttnRevision'];
        if (keys.some(key => JSON.stringify(current[key] ?? null) !== JSON.stringify(before[key] ?? null))) throw {code:'action-conflict',message:'Данные машины изменились. Обновите страницу перед отменой'};
        if (last.type === 'arrive') {
          update = last.wasArrived ? {arriveStatus:last.prevTime||null,arriveTimestamp:last.prevTs||null,arriveBy:last.prevArriveBy||null} : {arriveStatus:null,arriveTimestamp:null,arriveBy:null,loadedAfterArrive:false};
        } else if (last.type === 'load') {
          if (!log || !log.exists) throw {code:'log-missing',message:'Рейс уже удалён или не был сохранён'};
          if (!hasPermission('undo_any') && log.data().createdByEmail !== currentEmail) throw {code:'not-owner',message:'Нельзя отменить чужую погрузку'};
          if (Number(current.lastLoadTimestamp) !== Number(log.data().timestamp)) throw {code:'action-conflict',message:'У самосвала уже есть более новая погрузка'};
          update={loadedAfterArrive:false,lastLoadTimestamp:last.prevLoadTs??null,lastLoadBy:last.prevLoadBy??null};
          if (last.wasArrived) Object.assign(update,{arriveStatus:last.prevArriveStatus||null,arriveTimestamp:last.prevArriveTs||null,arriveBy:last.prevArriveBy||null});
          update.lastLoadLogId=last.prevLoadLogId||null;
          if (last.prevTtn !== undefined) update.ttnStatus=last.prevTtn;
          if (last.prevTtnBy !== undefined) update.ttnBy=last.prevTtnBy||null;
          if (last.prevTtnLogId !== undefined) update.ttnLogId=last.prevTtnLogId;
        } else {
          update={ttnStatus:last.prevTtn??null,ttnBy:last.prevTtnBy??null,ttnLogId:last.prevTtnLogId??null};
        }
        if(last.type==='arrive'||last.type==='load')update.cycleRevision=Number(current.cycleRevision||0)+1;
        if(last.type==='ttn'||last.type==='load')update.ttnRevision=Number(current.ttnRevision||0)+1;
        // TTN can be confirmed by truckStatus even when its presentation
        // notification has not arrived (or was cleaned up). Build the penalty
        // scope from the durable action in that case instead of dereferencing
        // an absent notification snapshot.
        const original=notification.exists ? notification.data() : {
          ...last,
          createdByEmail:last.createdByEmail||last.email||currentEmail,
          createdBy:last.createdBy||last.actor||getUserName(),
          type:last.type,
          truckId:last.truckId,
          logId:last.logId||current.ttnLogId||null
        };
        const penaltyKey=original.gamePenaltyKey||window.__gamePenaltyKey(last.type,last.truckId,current,last.logId,last.id);
        const savePenalty=await window.__gameStagePenalty(tx,penaltyKey,{user:original.createdByEmail,name:original.createdBy,description:({load:'Погрузка',arrive:'Прибытие',ttn:'Отметка ТТН'}[last.type])+' · '+truckName(last.truckId),...window.__gamePenaltyScope(penaltyKey,original,current)});
        tx.update(statusRef,update);
        if (logRef) tx.delete(logRef);
        savePenalty();
        tx.delete(notificationRef);
      });
      if (state.truckStatus[last.truckId] && (truckServerRevisions[last.truckId]||0)===observedRevision) {const next={...state.truckStatus[last.truckId],...update};signalLineTransition(last.truckId,state.truckStatus[last.truckId],next);state.truckStatus[last.truckId]=next;truckServerRevisions[last.truckId]=observedRevision+1;}
      if (last.type === 'load') { state.logs=state.logs.filter(l=>l.id!==last.logId); confirmedLoadIds.delete(last.logId); }
      state.notifications=state.notifications.filter(n=>n.id!==last.id);
      if (syncState.errors) delete syncState.errors.undo;
      saveCache(); renderAll();
      await addAudit('↶ Отмена: ' + ({load:'погрузка самосвала',arrive:last.wasArrived?'снятие прибытия':'прибытие на линию',ttn:'отметка ТТН'}[last.type]) + ': ' + truckName(last.truckId),{eventType:'undo',originalType:last.type,truckId:last.truckId,originalUserEmail:last.createdByEmail||''});
      showToastEl('↩️ Отменено',false,true);
    } catch(e) {
      reportSyncError('undo',e);
      showErrorPanel('Действие не отменено: ' + escapeHtml(e.message || 'Ошибка Firebase') + ' [' + escapeHtml(e.code || 'unknown') + ']');
    } finally { pendingEnd(); undoActionInFlight=false; }
  }
  async function addAudit(text, details = {}) {
    const timestamp = Date.now();
    const entry = { text, timeStr: new Date(timestamp).toLocaleString('ru-RU'), objectName: state.shift ? objectTitle(state.shift.objectId,state.shift.objectName) : '—', objectId: state.shift?.objectId || '', shiftId: state.shift?.id || '', userEmail: currentEmail || '', userName: getUserName(), createdByEmail: currentEmail || '', timestamp, ...details };
    pendingStart();
    try { await refs.audit.add(entry); }
    catch(e) { console.warn('Audit error:', e); showError('Не удалось записать событие в аудит: ' + e.message); }
    finally { pendingEnd(); }
  }
  function auditTruckAction(type, id, extra = {}) {
    const labels = { arrive: '🚛 Прибытие на линию', arrive_cancel: '↩️ Снято прибытие на линию', load: '⚡ Погрузка самосвала', ttn: '📄 Забрана ТТН', ttn_cancel: '↩️ Снята отметка ТТН', 'no-return': '🚫 Самосвал больше не приедет' };
    const name = truckName(id);
    return addAudit((labels[type] || type) + ': ' + name + (type === 'load' ? ' · ' + (extra.volume || 0) + ' м³' : ''), {eventType:type,truckId:id,truckName:name,...extra});
  }
  function renderAuditEntries() {
    return '<div style="font-size:11px;color:var(--muted);margin:8px 0">Последние ' + state.audit.length + ' событий всех пользователей (до 200). Новые события сверху.</div>' + state.audit.map(a => {
      const name = resolveUserDisplayName(a.userEmail || a.createdByEmail, a.userName);
      return `<div class="audit-item"><div class="audit-time">${escapeHtml(a.timeStr)} · ${escapeHtml(name)}</div><div>${escapeHtml(a.text)}</div><div class="audit-time" style="margin-top:5px">${escapeHtml(objectTitle(a.objectId,a.objectName))}</div></div>`;
    }).join('');
  }

  // === НАСТРОЙКИ ===
  let settingsModalOpener = null;
  function openSettingsModal() {
    const modal = document.getElementById('settingsModal');
    // Пункт 35: инициатор запоминается только при первом открытии; вложенные
    // обёртки (anim-speeds, nav-sort и др.) не перезаписывают его.
    if (modal && !modal.classList.contains('open')) settingsModalOpener = document.activeElement;
    document.getElementById('settingHoldLoad').value = settings.holdLoad;
    document.getElementById('settingHoldArrive').value = settings.holdArrive;
    document.getElementById('settingHoldTtn').value = settings.holdTtn;
    document.getElementById('settingCycleMinutes').disabled=!canAdmin();
    document.getElementById('settingCycleMinutes').value = Math.max(MIN_CYCLE_MINUTES, settings.cycleMinutes || MIN_CYCLE_MINUTES);
    for(const name of ['hapticArrive','hapticLoad','hapticTtn'])document.getElementById(name).checked=!!settings[name];
    if (modal) modal.classList.add('open');
  }
  function closeSettingsModal() {
    const modal = document.getElementById('settingsModal');
    if (!modal || !modal.classList.contains('open')) return;
    modal.classList.remove('open');
    const opener = settingsModalOpener; settingsModalOpener = null;
    if (typeof __wtFocusReturn === 'function') __wtFocusReturn(opener, () => document.querySelector('.gear-btn'));
  }
  function updateHoldSetting(t,v) { let f=parseFloat(v); f = isNaN(f)?0.5:Math.max(0,Math.min(5,f)); if(t==='load') settings.holdLoad=f; else if(t==='arrive') settings.holdArrive=f; else settings.holdTtn=f; localStorage.setItem('working-test-settings', JSON.stringify(settings)); }
  async function updateCycleMinutes(v) {
    if(!canAdmin()){showError('Время ходки задаёт администратор');return;}
    if(typeof linkHintOffline==='function'?linkHintOffline():!navigator.onLine){showError('Для изменения общего времени ходки требуется связь');return;}
    const n=Math.max(15,parseInt(v)||15);
    try{await saveLineEvent(()=>nasSaveSettings({cycleMinutes:n}));settings.cycleMinutes=n;localStorage.setItem('working-test-settings',JSON.stringify(settings));renderAll();}
    catch(e){showError('Время ходки не сохранено: '+e.message);}
  }
  function toggleSetting(k,v) { settings[k]=v; localStorage.setItem('working-test-settings', JSON.stringify(settings)); }

  function renderAll() {
    // Сменные права (решение владельца 01.12.2026): при смене смены набор
    // «кто я в этой смене» читается заново. Сама функция решает, нужен ли
    // запрос: повторяется он не чаще раза в минуту на смену.
    window.__wtRefreshShiftMemberSelfRights?.();
    renderHeaderStats();
    // П4: перерисовка линии идёт через расписание, чтобы уважать удержания.
    if (hasTabAccess('line')) scheduleRenderLine();
    // Полоса открытых смен — отдельный элемент, а не карточки линии: порядок
    // хуков и удержаний она не меняет (задача 25).
    window.__wtRenderShiftStrip?.();
    // Рейсы, оставшиеся в прежней смене: свой блок, тоже без влияния на
    // порядок карточек (design §10.2).
    window.__wtRenderDetachedTrips?.();
    if (hasTabAccess('report')) renderReport();
    if (hasTabAccess('archive')) renderArchive();
    if (hasTabAccess('trucks')) { renderGlobalTrucksManage(); renderGlobalObjectsManage(); }
    if (hasTabAccess('analytics')) renderAnalytics();
    if (canAdmin()) renderAdminPanel();
    renderStatusTicker();
    updateSyncUI();
  }

  // === SWITCH TAB (с жёсткой проверкой безопасности) ===
