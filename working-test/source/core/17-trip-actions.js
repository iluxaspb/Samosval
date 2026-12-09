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
  async function performLoad(id,capturedIntent){
    if(!requireEdit('action_load')||loadInFlight[id]||lineActionInFlight[id])return {outcome:'ignored'};
    const intent=capturedIntent||captureLineIntent(id);
    if(!intent)return {outcome:'ignored'};
    return {outcome:queueLineCommand('load',id,intent)?'queued':'failed'};
  }
  async function toggleArrive(id,capturedIntent){
    if(!requireEdit('action_arrive')||lineActionInFlight[id])return {outcome:'ignored'};
    const intent=capturedIntent||captureLineIntent(id);
    if(!intent)return {outcome:'ignored'};
    return {outcome:queueLineCommand('arrive',id,intent)?'queued':'failed'};
  }
  async function toggleTtn(id,capturedIntent){
    if(!requireEdit('action_ttn')||lineActionInFlight[id])return {outcome:'ignored'};
    const intent=capturedIntent||captureLineIntent(id);
    if(!intent)return {outcome:'ignored'};
    return {outcome:queueLineCommand('ttn',id,intent)?'queued':'failed'};
  }
  async function toggleNoReturn(id,capturedIntent){
    if(!requireEdit('action_no_return')||lineActionInFlight[id])return {outcome:'ignored'};
    const intent=capturedIntent||captureLineIntent(id);
    if(!intent)return {outcome:'ignored'};
    return {outcome:queueLineCommand('no-return',id,intent)?'queued':'failed'};
  }

  // === УДЕРЖАНИЕ ===
  let holdTimer = null, vibInt = null;
  // Длинная вибрация удержания (жалоба №99, 09.12.2026): серия импульсов, пока
  // кнопка нажата. Длительность импульса настраивается в шестерёнке в разделе
  // «Вибрация» ползунком «Удержание кнопок» (settings.holdVib, 0 — выключено).
  function holdVibMs() { const ms = Number(settings.holdVib); return Number.isFinite(ms) && ms > 0 ? Math.min(80, ms) : 0; }
  function vibHoldPulse() { if (settings.hapticHold === false) return; const ms = holdVibMs(); if (ms > 0) vibrate(ms); }
  document.addEventListener('touchstart', e=>{ if(e.touches?.length) { touchStartY = e.touches[0].clientY; touchStartX = e.touches[0].clientX; isScrolling = false; } }, {passive:true});
  document.addEventListener('touchmove', e=>{ if(e.touches?.length) { if(Math.abs(e.touches[0].clientY - touchStartY) > 10 || Math.abs(e.touches[0].clientX - touchStartX) > 10) { isScrolling = true; let b=document.querySelector('.holding'); if(b) cancelHold(b); } } }, {passive:true});
  function cancelHold(b) { if(holdTimer) clearTimeout(holdTimer); if(vibInt) clearInterval(vibInt); if(b) b.classList.remove('holding'); }
  function startHold(e, type, id) {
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
    let haptic = type==='load'?settings.hapticLoad:(type==='arrive'?settings.hapticArrive:settings.hapticTtn);
    if(haptic && settings.hapticHold!==false && holdVibMs()>0) { vibHoldPulse(); vibInt = setInterval(vibHoldPulse, 120); }
    holdTimer = setTimeout(()=>{ if(!isScrolling) { cancelHold(b); executeAction(type, id); } else cancelHold(b); }, hs*1000);
  }
  function executeAction(type, id) { if(type==='arrive') { vibArrive(); toggleArrive(id); } else if(type==='load') { vibLoad(); performLoad(id); } else if(type==='no-return') { vibTtn(); toggleNoReturn(id); } else { vibTtn(); toggleTtn(id); } }
  function startArriveHold(e, id) { startHold(e, 'arrive', id); }
  function startQuickLoadHold(e, id) { startHold(e, 'load', id); }
  function startTtnHold(e, id) { startHold(e, 'ttn', id); }
  function startNoReturnHold(e, id) { startHold(e, 'no-return', id); }

