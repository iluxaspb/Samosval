  // Офлайн-очередь принимает только обычные line-команды выбранной смены.
  // Принудительный перевод и завершение detached trip — online-only (§9):
  // их cross-shift CAS нельзя подтвердить из очереди, поэтому офлайн-попытка
  // остаётся read-only с причиной и ничего не ставит в очередь.
  //
  // Смена сверяется с той, в которой человек работает сейчас (выбранная смена
  // полосы), а не со старым снимком линии: при двух сменах снимок оставался от
  // прежней, и действие молча отменялось ещё до правила входа — человек не
  // видел ни окна, ни ошибки (дефект 01.12.2026).
  function activeShiftIdForWrite(){
    const fromStrip=(typeof window!=='undefined'&&typeof window.__wtActiveShiftId==='function')
      ?window.__wtActiveShiftId():'';
    return fromStrip||(state.shift&&state.shift.id)||'';
  }
  function queueLineCommand(type,id,intent){
    if(offlineIsOnlineOnlyCommand(type)){showError(offlineReasonLabel('online-only-command'));return false;}
    if(!intent)return false;
    const active=activeShiftIdForWrite();
    if(!active||intent.shiftId!==active)return false;
    return offlineQueueAction(type,id,intent);
  }
  // Замок действия по машине (аудит 106, п.14). До правки lineActionInFlight и
  // loadInFlight только читались: присваивания не было ни в одном файле, и
  // прямой повторный вызов (двойное нажатие, обёртка над обёрткой) ставил в
  // очередь вторую команду. Замок взводится до первой работы с очередью и
  // снимается после результата — когда промис действия разрешился. Сама
  // команда по-прежнему ставится синхронно, поэтому отправка не задерживается,
  // а следующее штатное удержание замок уже не видит.
  function runLineAction(action,type,id,capturedIntent){
    if(!requireEdit(action)||lineActionInFlight[id])return Promise.resolve({outcome:'ignored'});
    lineActionInFlight[id]=true;
    let result;
    try{
      const intent=capturedIntent||captureLineIntent(id);
      result=intent?{outcome:queueLineCommand(type,id,intent)?'queued':'failed'}:{outcome:'ignored'};
    }catch(e){
      delete lineActionInFlight[id];
      return Promise.reject(e);
    }
    return Promise.resolve(result).finally(()=>{delete lineActionInFlight[id];});
  }
  async function performLoad(id,capturedIntent){
    if(loadInFlight[id])return {outcome:'ignored'};
    return runLineAction('action_load','load',id,capturedIntent);
  }
  async function toggleArrive(id,capturedIntent){ return runLineAction('action_arrive','arrive',id,capturedIntent); }
  async function toggleTtn(id,capturedIntent){ return runLineAction('action_ttn','ttn',id,capturedIntent); }
  async function toggleNoReturn(id,capturedIntent){ return runLineAction('action_no_return','no-return',id,capturedIntent); }

  // === УДЕРЖАНИЕ ===
  let holdTimer = null, vibInt = null, holdPointerId = null, holdButton = null;
  // Длинная вибрация удержания (жалоба №99, 09.12.2026): серия импульсов, пока
  // кнопка нажата. Длительность импульса настраивается в шестерёнке в разделе
  // «Вибрация» ползунком «Удержание кнопок» (settings.holdVib, 0 — выключено).
  function holdVibMs() { const ms = Number(settings.holdVib); return Number.isFinite(ms) && ms > 0 ? Math.min(80, ms) : 0; }
  function vibHoldPulse() { if (settings.hapticHold === false) return; const ms = holdVibMs(); if (ms > 0) vibrate(ms); }
  document.addEventListener('touchstart', e=>{ if(e.touches?.length) { touchStartY = e.touches[0].clientY; touchStartX = e.touches[0].clientX; isScrolling = false; } }, {passive:true});
  document.addEventListener('touchmove', e=>{ if(e.touches?.length) { if(Math.abs(e.touches[0].clientY - touchStartY) > 10 || Math.abs(e.touches[0].clientX - touchStartX) > 10) { isScrolling = true; let b=document.querySelector('.holding'); if(b) cancelHold(b); } } }, {passive:true});
  // Снятие удержания гасит всё сразу: таймер, серию вибрации и подсветку.
  function cancelHold(b) {
    if(holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    if(vibInt) { clearInterval(vibInt); vibInt = null; }
    const btn = b || holdButton;
    holdPointerId = null; holdButton = null;
    if(btn && btn.classList) btn.classList.remove('holding');
  }
  // Прерывание жеста (аудит 106, п.2, 13.12.2026). Раньше таймер снимался
  // только pointerup'ом на самой кнопке, поэтому pointercancel (жест забрала
  // система или прокрутка), lostpointercapture (браузер снял захват указателя),
  // уход мыши с кнопки и второй палец оставляли удержание живым — действие
  // выполнялось уже без пальца на кнопке. Теперь конец «своего» указателя и
  // второй указатель отменяют удержание; после отмены следующий жест работает
  // как обычно.
  //
  // «Второй палец» определяется самим браузером: у второго касания в жесте
  // PointerEvent.isPrimary уже false. Поэтому между событиями никакого
  // состояния не хранится — забытый набор нажатых указателей не может
  // заблокировать следующее удержание.
  // Указатель действительно ушёл с кнопки, а не перешёл на её же значок или
  // подпись: pointerleave приходит и от дочерних элементов, а в перехвате на
  // document — от любого элемента под курсором.
  function holdPointerLeftButton(e) {
    if (!holdButton) return false;
    const r = (typeof holdButton.getBoundingClientRect === 'function') ? holdButton.getBoundingClientRect() : null;
    const x = e.clientX, y = e.clientY;
    if (r && Number.isFinite(x) && Number.isFinite(y)) {
      return x < r.left - 1 || x > r.right + 1 || y < r.top - 1 || y > r.bottom + 1;
    }
    return !(typeof holdButton.contains === 'function' && e.target && holdButton.contains(e.target));
  }
  function cancelHoldOnPointerEnd(e) {
    if (holdTimer === null) return;
    if (holdPointerId !== null && e.pointerId !== undefined && e.pointerId !== holdPointerId) return;
    cancelHold(holdButton);
  }
  if (typeof document.addEventListener === 'function') {
    // Второй указатель во время удержания — жест прерван.
    document.addEventListener('pointerdown', e => {
      if (holdTimer === null) return;
      if (e.isPrimary === false || (e.pointerId !== undefined && e.pointerId !== holdPointerId)) cancelHold(holdButton);
    }, true);
    document.addEventListener('pointerup', cancelHoldOnPointerEnd, true);
    document.addEventListener('pointercancel', cancelHoldOnPointerEnd, true);
    document.addEventListener('lostpointercapture', cancelHoldOnPointerEnd, true);
    // pointerleave не всплывает, но в фазе перехвата доходит до document.
    // Касание не считаем: у него границу кнопки держит захват указателя, а
    // конец касания приходит отдельным pointerup/pointercancel.
    document.addEventListener('pointerleave', e => {
      if (e.pointerType === 'touch') return;
      if (!holdPointerLeftButton(e)) return;
      cancelHoldOnPointerEnd(e);
    }, true);
  }
  function startHold(e, type, id) {
    // Второе нажатие во время активного удержания не запускает второй таймер:
    // иначе одно действие выполнилось бы дважды. Второй палец жеста удержание
    // не начинает вовсе.
    if (holdTimer !== null) return;
    if (e && e.isPrimary === false) return;
    let action = type === 'load' ? 'action_load' : (type === 'arrive' ? 'action_arrive' : (type === 'no-return' ? 'action_no_return' : 'action_ttn'));
    if (!requireEdit(action) || !state.shift || isScrolling) return;
    let b = e.currentTarget, hs = 0.5; if(type==='load') hs = settings.holdLoad??0.5; else if(type==='arrive') hs = settings.holdArrive??0.5; else if(type==='no-return') hs = settings.holdNoReturn??0.5; else hs = settings.holdTtn??0.5;
    let st = state.truckStatus[id]; if(!st) return;
    if(type==='no-return' && st.noReturn===true) { showToastEl('Вернуть машину — кнопкой «Приехал»', false); return; }
    let lastL = st.lastLoadTimestamp||0, gap = (settings.cycleMinutes||15)*60000;
    if(type==='load' && st.loadedAfterArrive && !st.arriveStatus) { showToastEl('Погрузка уже отмечена: '+escapeHtml(st.lastLoadBy||'другой пользователь'),false); return; }
    if(type==='load' && lastL && (Date.now()-lastL)<gap) { appNotice('Не истекло время'); return; }
    if(type==='load' && !st.arriveStatus) { appNotice('Сначала Приехал'); return; }
    if(type==='arrive' && st.noReturn!==true && lastL && (Date.now()-lastL)<gap) { appNotice('Не истекло время'); return; }
    if(hs<=0) { executeAction(type, id); return; }
    b.style.setProperty('--hold-duration', hs+'s'); b.classList.add('holding');
    holdButton = b; holdPointerId = (e && e.pointerId !== undefined) ? e.pointerId : null;
    let haptic = type==='load'?settings.hapticLoad:(type==='arrive'?settings.hapticArrive:settings.hapticTtn);
    if(haptic && settings.hapticHold!==false && holdVibMs()>0) { vibHoldPulse(); vibInt = setInterval(vibHoldPulse, 120); }
    holdTimer = setTimeout(()=>{ const scrolling=isScrolling; cancelHold(b); if(!scrolling) executeAction(type, id); }, hs*1000);
  }
  function executeAction(type, id) { if(type==='arrive') { vibArrive(); toggleArrive(id); } else if(type==='load') { vibLoad(); performLoad(id); } else if(type==='no-return') { vibTtn(); toggleNoReturn(id); } else { vibTtn(); toggleTtn(id); } }
  function startArriveHold(e, id) { startHold(e, 'arrive', id); }
  function startQuickLoadHold(e, id) { startHold(e, 'load', id); }
  function startTtnHold(e, id) { startHold(e, 'ttn', id); }
  function startNoReturnHold(e, id) { startHold(e, 'no-return', id); }

