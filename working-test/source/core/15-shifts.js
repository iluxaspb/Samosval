  function buildShiftPayloadV2({shiftId,object,currentUid,currentDisplayName,workShift,startedAt}) {
    if(workShift!=='day'&&workShift!=='night')throw new Error('invalid-shift-v2-provenance');
    const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Moscow',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(startedAt);
    const part=type=>parts.find(item=>item.type===type)?.value;
    const date=`${part('year')}-${part('month')}-${part('day')}`;
    return {payloadSchemaVersion:2,id:shiftId,shiftId,objectId:object.id,objectName:object.name,startDate:`${part('day')}.${part('month')}.${part('year')}`,date,workShift,type:workShift,state:'active',isActive:true,startedAt,startedByUid:currentUid,startedBy:currentDisplayName};
  }
  async function startShiftWithObject(objName, objId, workShift) {
    if (startShiftInFlight || !requireEdit('start_shift')) return;
    if(!workShift){appNotice('Выберите тип смены: дневная или ночная');return;}
    if(workShift!=='day'&&workShift!=='night'){appNotice('Выберите тип смены: дневная или ночная');return;}
    if(state.shift?.closing){showError('Сначала завершите закрытие предыдущей смены');return;}
    if(offlinePendingCount()){showError('Сначала синхронизируйте действия предыдущей смены');return;}
    if(state.shift?.isActive)return;
    startShiftInFlight=true;
    try {
      if(isNasRuntime()){
        // Параллельные смены: старый маршрут start разрешает одну смену на всё
        // пространство и отказывает 409 shift-already-active, если смена уже
        // открыта другим. v2 создаёт смену по «объект + дата + тип» и сразу
        // делает создателя участником — мастер открывает свою смену при
        // открытой смене администратора (замечание владельца 01.12.2026:
        // «нажимает, выбирает дневную — и ничего не происходит»).
        if(typeof window.__wtCreateShiftV2==='function'&&typeof nasV2ShiftsEnabled==='function'&&nasV2ShiftsEnabled()){
          const created=await window.__wtCreateShiftV2({
            objectId:objId,
            workDate:new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Moscow',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()),
            shiftType:workShift,
            cycleMinutes:Math.min(10080,Math.max(15,Math.round(Number(settings.cycleMinutes)||15)))
          });
          if(!created||created.ok!==true){
            showError(created&&created.message?created.message:'Не удалось открыть смену. Попробуйте ещё раз.');
            return;
          }
          await nasRefreshLine();
          closeStartShiftModal();showToastEl('Смена начата',false);openTabelShiftForLine(objName,objId);return;
        }
        await nasBusinessCommand('start','current',{objectId:objId,workShift});await nasRefreshLine();closeStartShiftModal();showToastEl('Смена начата',false);openTabelShiftForLine(objName,objId);return;
      }
      await cleanupOldShiftData(); await clearAllNotifications();
      let sid = 'shift_' + Date.now();
      const startedAt=Date.now();
      await tfAwait(refs.shift.set(buildShiftPayloadV2({shiftId:sid,object:{id:objId||'',name:objName},currentUid,currentDisplayName:getUserName(),workShift,startedAt})));
      if (appConfig.maxEnabled && appConfig.notifyStart) enqueueMax(`🚀 Смена начата\n🏢 ${objName}\n📅 ${nowDateStr()}\n👤 ${getUserName()}`);
      addAudit(`🚀 Начата смена на объекте: ${objName}`).catch(()=>{});
      closeStartShiftModal(); showToastEl('Смена начата', false);
      openTabelShiftForLine(objName, objId);
    } catch(e){ showError(e.message); }
    finally{startShiftInFlight=false;}
  }
  // Смена на линии открыта → та же смена открывается в табеле (та же дата, тот же
  // объект). Табель сам подставит технику прошлого рабочего дня и не создаст
  // дубликат, если смена за эту дату уже есть. Ошибка табеля не отменяет
  // открытие смены на линии — только сообщает о ней.
  async function openTabelShiftForLine(objName, objId){
    if(!objId||!permissionsLoaded||currentUserStatus!=='active'||!hasTabAccess('timesheet'))return;
    try{
      const module=await import(new URL('./working-test/tabel-v2/entry.mjs',document.baseURI).href);
      const result=await module.ensureDay(tabelV2Host(),{objectId:objId,date:lineDateIso(state.shift?.startDate||nowDateStr()),kind:state.shift?.workShift||'day'});
      if(result?.created)showToastEl('Смена открыта и в табеле · ' + objName,false);
      // Смена открыта — сразу сверяем материалы линии с Табелем. Ошибка
      // Табеля не отменяет открытие смены на линии: только в консоль.
      try{queueLineMaterialsSync();}catch(error){console.warn('[line-materials]',error);}
    }catch(error){console.warn('[tabel] Автооткрытие смены:',error.message);}
  }
  // Линия хранит дату как ДД.ММ.ГГГГ, табель — как ГГГГ-ММ-ДД.
  function lineDateIso(value){
    const ru=/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(String(value||'').trim());
    return ru?`${ru[3]}-${ru[2].padStart(2,'0')}-${ru[1].padStart(2,'0')}`:String(value||'');
  }
  async function cleanupOldShiftData(shiftId){
    const chunkSize=currentUserRole==='admin'?20:4;
    for(const collection of [refs.logs,refs.truckStatus]){
      const snap=await collection.get({source:'server'});
      const docs=snap.docs.filter(d=>!shiftId||d.data().shiftId===shiftId);
      for(let i=0;i<docs.length;i+=chunkSize){
        const batch=db.batch();docs.slice(i,i+chunkSize).forEach(d=>batch.delete(d.ref));
        await tfAwait(batch.commit());
      }
    }
  }
  // Смена, которую закрывает кнопка линии. В многосменном режиме старый снимок
  // линии отвечает 409 multiple-active-shifts, `state.shift` остаётся от прежней
  // смены, и закрытие уходило на уже закрытую смену (дефект 01.12.2026: сервер
  // отвечал 409 shift-already-closed мастеру, хозяину и администратору).
  // Поэтому при живом v2 цель берётся из полосы смен — см. 55-close-target.js.
  function closeTarget(){
    const v2=typeof nasV2ShiftsEnabled==='function'&&nasV2ShiftsEnabled();
    let rows=[],activeId='';
    if(v2&&typeof nasV2Shifts==='function'){
      const store=nasV2Shifts()?.store;
      if(store){
        try{rows=store.visibleShifts()||[];}catch(e){rows=[];}
        try{activeId=store.activeShiftId()||'';}catch(e){activeId='';}
      }
    }
    const helper=typeof WorkingTestCloseTarget!=='undefined'?WorkingTestCloseTarget:null;
    if(helper)return helper.pick({v2:!!v2,rows,activeId,legacyShift:state.shift});
    // Без модуля выбора — прежнее поведение, чтобы закрытие не пропало совсем.
    const id=state.shift&&state.shift.id;
    if(!id||(!state.shift.isActive&&!state.shift.closing))return null;
    return {shiftId:id,closing:!!state.shift.closing,source:'legacy'};
  }
  let closeShiftInFlight=false;
  // Жалоба №91 (06.12.2026): сервер отвечает стабильным кодом, а на экране
  // было «api-http-409» — по нему нельзя понять, что делать. Переводим коды
  // закрытия в понятные слова; незнакомый код по-прежнему показываем как есть.
  function closeErrorText(error){
    const code=String(error&&(error.serverCode||error.code)||'');
    const messages={
      'material-not-confirmed':'Материал смены ещё не перенесён в табель. Нажмите «Закрыть смену» ещё раз — приложение перенесёт объёмы и завершит закрытие.',
      'material-over-import':'В табеле больше материала, чем в смене. Проверьте ручные объёмы в табеле и повторите закрытие.',
      'archive-source-mismatch':'Рейсы смены изменились после начала закрытия, и сохранённый архив уже не совпадает с линией. Закрытие остановлено — сообщите администратору.',
      'shift-changed':'Смена изменилась на другом устройстве. Обновите экран и повторите закрытие.',
      'shift-not-prepared':'Закрытие ещё не начато. Нажмите «Закрыть смену» ещё раз.',
      'shift-already-closed':'Смена уже закрыта.',
      'shift-closed':'Смена уже закрыта.',
      'tabel-not-ready':'Табель отключён на сервере — закрытие невозможно, пока его не включат.',
      'missing-shift-object':'У смены не выбран объект — закрытие невозможно.'
    };
    return messages[code]||'';
  }
  async function closeShift() {
    if (closeShiftInFlight) return;
    const target=closeTarget();
    if (!target) { appNotice('Смена не начата'); return; }
    // Жалоба №41 (04.12.2026): закрыть смену может её хозяин, старший прораб и
    // администратор — так же решает сервер. Раньше требовалось право матрицы
    // close_shift, которого у мастера-хозяина нет: смена висела в «закрывается»,
    // и сделать с ней было нечего.
    const allowed=typeof canCloseShiftNow==='function'?canCloseShiftNow(target.shiftId):hasPermission('close_shift');
    if(!allowed){showError('Закрыть смену может её хозяин, старший прораб или администратор');return;}
    if(offlinePendingCount()){showError('Сначала синхронизируйте действия перед закрытием смены');return;}
    const shiftId=target.shiftId;
    closeShiftInFlight=true;
    const button=document.getElementById('closeShiftBtn'),oldLabel=button?.textContent;
    let phase='подтверждение';
    try {
      if (!(await appConfirm(target.closing?'Завершить закрытие смены?':'Закрыть смену?'))) return;
      if(button){button.disabled=true;button.textContent='⏳ Сохраняем и закрываем смену…';}
      if(isNasRuntime()){
        // Фаза нужна только для честного текста ошибки: без неё любой сбой
        // серверного закрытия выдавался за отказ «(подтверждение)».
        phase='закрытие на сервере';
        await nasCloseCurrentShift(shiftId);showToastEl('Смена закрыта',false);return;
      }
      // Firebase-путь закрытия смены удалён (очистка 2026-11-23): Ubuntu —
      // единственный сервер данных, Firebase-режим недостижим.
    } catch(e){ console.error('[closeShift:'+phase+']',e);const human=closeErrorText(e);showError(human||('Не удалось завершить закрытие ('+phase+'): '+(e.message||e.code||e)+'. Сохранённый архив не удалён; можно повторить закрытие.')); }
    finally {closeShiftInFlight=false;if(button){button.disabled=false;button.textContent=oldLabel||'🔄 Закрыть смену';}}
  }
  let startShiftOpener = null;
  function openStartShiftModal() {
    if (!requireEdit('start_shift')) return;
    const startModal = document.getElementById('startShiftModal');
    if (!startModal.classList.contains('open')) startShiftOpener = document.activeElement;
    let c = document.getElementById('existingObjectsList');
    let objs = state.objects.slice().sort((a,b)=>a.name.localeCompare(b.name));
    c.innerHTML = objs.length === 0 ? '<div style="color:var(--muted);font-size:12px;">Нет объектов</div>' : objs.map(o=>`<div style="background:var(--bg);padding:10px;border-radius:8px;margin-bottom:6px;border:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;"><span>🏢 <b>${escapeHtml(o.name)}</b></span><button class="btn btn-quick btn-small" onclick="startShiftFromBase('${o.id}')">Выбрать</button></div>`).join('');
    document.getElementById('newObjectNameInput').value = '';
    selectWorkShift(null);
    document.getElementById('startShiftModal').classList.add('open');
  }
  function closeStartShiftModal() {
    document.getElementById('startShiftModal').classList.remove('open');
    const opener = startShiftOpener; startShiftOpener = null;
    if (typeof __wtFocusReturn === 'function') __wtFocusReturn(opener, () => document.getElementById('startShiftBtn') || document.getElementById('nav-line'));
  }
  // Тип смены выбирается явно при открытии и фиксируется вместе с датой: время
  // закрытия (01:00–03:00, через 2 дня) больше не влияет на тип и дату смены.
  function selectWorkShift(kind) {
    window.__startShiftWorkShift = kind || null;
    document.querySelectorAll('#startShiftModal [data-work-shift]').forEach(b=>{const on=b.dataset.workShift===kind;b.classList.toggle('ws-selected',on);b.classList.toggle('btn-quick',on);b.setAttribute('aria-pressed',on?'true':'false');});
  }
  function requireWorkShiftChoice() {
    if (window.__startShiftWorkShift) return window.__startShiftWorkShift;
    appNotice('Дневная смена или ночная? Выберите тип смены'); return null;
  }
  async function startShiftFromBase(id) { let o=state.objects.find(x=>x.id===id); if(o) await startShiftWithObject(o.name, o.id, requireWorkShiftChoice()); }
  async function confirmStartShift() {
    if (!requireEdit('start_shift')) return; let n = document.getElementById('newObjectNameInput').value.trim(); if (!n) { appNotice('Введите имя'); return; }
    const workShift = requireWorkShiftChoice(); if (!workShift) return;
    let ex = state.objects.find(o=>o.name.toLowerCase()===n.toLowerCase());
    if (ex) await startShiftWithObject(ex.name, ex.id, workShift);
    else { try { if(isNasRuntime()){const result=await nasSaveRecord('object','',{name:n},0);await startShiftWithObject(n,result.result.id,workShift);return;}let r=refs.objects.doc(); await tfAwait(r.set({name:n, createdAt:Date.now(), createdBy:getUserName()})); await startShiftWithObject(n, r.id, workShift); } catch(e){ showError(e.message); } }
  }
  let changeObjectOpener = null;
  function openChangeObjectModal() {
    if (!requireEdit('edit_line') || !state.shift) return;
    const changeModal = document.getElementById('changeObjectModal');
    if (!changeModal.classList.contains('open')) changeObjectOpener = document.activeElement;
    let c = document.getElementById('changeObjList');
    c.innerHTML = state.objects.map(o=>{ let isC = state.shift.objectId === o.id || state.shift.objectName === o.name; return `<div style="background:var(--bg);padding:10px;border-radius:8px;margin-bottom:6px;border:1px solid ${isC?'var(--success)':'var(--border)'};display:flex;justify-content:space-between;align-items:center;"><span>🏢 <b>${escapeHtml(o.name)}</b> ${isC?'(текущий)':''}</span><button class="btn btn-quick btn-small" onclick="applyChangeObject('${o.id}')">Выбрать</button></div>`; }).join('');
    document.getElementById('changeObjCustomInput').value = ''; document.getElementById('changeObjectModal').classList.add('open');
  }
  function closeChangeObjectModal() {
    document.getElementById('changeObjectModal').classList.remove('open');
    const opener = changeObjectOpener; changeObjectOpener = null;
    if (typeof __wtFocusReturn === 'function') __wtFocusReturn(opener, () => document.getElementById('changeObjBtn') || document.getElementById('nav-line'));
  }
  async function applyChangeObject(id) { let o = state.objects.find(x=>x.id===id); if(!o || !state.shift) return; if (state.shift.objectId === id) { closeChangeObjectModal(); return; } try { if(isNasRuntime()){await nasBusinessCommand('control','shift-object:'+state.shift.id,{type:'shift.object',shiftId:state.shift.id,objectId:o.id,expectedObjectId:state.shift.objectId||''});await nasRefreshLine();closeChangeObjectModal();return;}await tfAwait(refs.shift.update({objectId:o.id, objectName:o.name})); addAudit(`🏢 Изменен объект: ${o.name}`).catch(()=>{}); closeChangeObjectModal(); showToastEl('Объект изменен', false); } catch(e){ showError(e.message); } }
  async function confirmChangeObject() {
    let n = document.getElementById('changeObjCustomInput').value.trim();
    if (n) { let ex = state.objects.find(o=>o.name.toLowerCase()===n.toLowerCase()); if(ex) await applyChangeObject(ex.id); else { try { if(isNasRuntime()){const result=await nasSaveRecord('object','',{name:n},0);await applyChangeObject(result.result.id);return;}let r=refs.objects.doc(); await tfAwait(r.set({name:n, createdAt:Date.now(), createdBy:getUserName()})); await applyChangeObject(r.id); } catch(e){ showError(e.message); } } } else appNotice('Выберите объект');
  }

  // === ЛИНИЯ ===
  async function addTruckToLine(id) {
    if (!requireEdit('edit_line') || !state.shift) return;
    if(isNasRuntime()){
      // Канал v2: назначение идёт через v2-транспорт, иначе сервер отвечает
      // 426. Занятый самосвал получает предупреждение или confirm перевода.
      if(typeof window.__wtAddTruckToShift==='function'){await window.__wtAddTruckToShift(id);return;}
      if(typeof nasV2ShiftsEnabled==='function'&&nasV2ShiftsEnabled()){showError('Смены ещё загружаются. Подождите немного и повторите действие.');return;}
      try{await nasChangeMembership(id,true);}catch(error){showError(error.message);}return;
    }
    let ex = state.truckStatus[id];
    let d = { id, shiftId: state.shift.id, onLine: true, addedBy: getUserName(), addedAt: Date.now(), arriveStatus: null, arriveTimestamp: null, arriveBy: null, ttnStatus: null, ttnBy: null, ttnLogId: null, lastLoadTimestamp: null, lastLoadBy: null, lastLoadLogId:null, cycleRevision:0, loadedAfterArrive: false };
    state.truckStatus[id] = d; offlineRemoteStatuses[id]={...d};saveCache(); renderLine(); renderHeaderStats();
    tf((async ()=>{ if(ex) await refs.truckStatus.doc(id).update(d); else await refs.truckStatus.doc(id).set(d); })());
    if (appConfig.maxEnabled && appConfig.notifyLineStart) { let t = findTruck(id); if (t) enqueueMax(`🟢 На линию добавлен\n🚛 ${t.number}\n👤 ${getUserName()}`); }
    addAudit(`🚛 На линию добавлен: ${truckName(id)}`).catch(()=>{});
  }
  async function removeTruckFromLine(id) {
    if (!requireEdit('edit_line')) return;
    if(offlinePendingForTruck(id)){showError('Сначала синхронизируйте действия этого самосвала');return;}
    if(isNasRuntime()){try{await nasChangeMembership(id,false);}catch(error){showError(error.message);}return;}
    let tName = truckName(id);
    delete state.truckStatus[id];delete offlineRemoteStatuses[id];saveCache(); renderLine(); renderHeaderStats(); tf(refs.truckStatus.doc(id).delete());
    if (appConfig.maxEnabled && appConfig.notifyLineEnd) enqueueMax(`🔴 С линии убран\n🚛 ${tName}\n👤 ${getUserName()}`);
    addAudit(`🚛 С линии убран: ${tName}`).catch(()=>{});
  }
  const truckStatusWrites = Object.create(null);
  function robustTruckStatusUpdate(id, upd) {
    const previous = truckStatusWrites[id] || Promise.resolve();
    const task = previous.catch(() => {}).then(() => persistTruckStatusUpdate(id, upd));
    truckStatusWrites[id] = task;
    task.then(() => { if (truckStatusWrites[id] === task) delete truckStatusWrites[id]; },
      () => { if (truckStatusWrites[id] === task) delete truckStatusWrites[id]; });
    return task;
  }
  async function persistTruckStatusUpdate(id, upd) {
    pendingStart();
    try { if (!navigator.onLine) { try { await refs.truckStatus.doc(id).update(upd); } catch(e){ if(e.code!=='not-found') throw e; let st=state.truckStatus[id]||{}; await refs.truckStatus.doc(id).set(Object.assign({id, onLine:true, shiftId:state.shift?.id}, st, upd)); } return; }
      let lastE; for(let i=0; i<3; i++) { try { await refs.truckStatus.doc(id).update(upd); return; } catch(e){ lastE=e; if(e.code==='not-found'){ let st=state.truckStatus[id]||{}; try{ await refs.truckStatus.doc(id).set(Object.assign({id, onLine:true, shiftId:state.shift?.id}, st, upd)); return; }catch(e2){lastE=e2;} } if(i<2) await new Promise(r=>setTimeout(r,400)); } }
      throw lastE;
    } finally { pendingEnd(); }
  }
  // All line actions use the server state; failed writes never restore stale local copies.
  const lineActionInFlight = Object.create(null);
  const truckServerRevisions = Object.create(null);
  let logServerRevision = 0;
  function captureLineIntent(id) {
    const status=state.truckStatus[id];
    // Смена действия — та, в которой человек работает сейчас: в многосменном
    // режиме это выбранная смена полосы, а не старый снимок линии (иначе при
    // двух сменах действие адресовалось бы прежней смене и молча отменялось —
    // дефект 01.12.2026).
    const shiftId=(typeof window.__wtActiveShiftId==='function'?window.__wtActiveShiftId():'')
      ||(status&&status.shiftId)||(state.shift&&state.shift.id)||'';
    return status&&shiftId?{shiftId,status:{...status},revision:truckServerRevisions[id]||0,logRevision:logServerRevision}:null;
  }
  function signalLineTransition(id,before,after) {
    if(!before||!after||!after.onLine||!state.shift||after.shiftId!==state.shift.id)return;
    if(after.lastLoadTimestamp && after.lastLoadTimestamp!==before.lastLoadTimestamp && !after.arriveStatus){
      window.__cardJustLoaded={id,time:Date.now()};window.__cardJustArrived=null;
    }else if(after.arriveTimestamp && after.arriveTimestamp!==before.arriveTimestamp){
      window.__cardJustArrived={id,wasFaded:before.ttnStatus===true&&!before.arriveStatus,time:Date.now()};window.__cardJustLoaded=null;
    }
  }
  function refreshLineViews(){
    saveCache();renderLine();renderHeaderStats();renderStatusTicker();
    scheduleRenderForTab('report','renderReport');scheduleRenderForTab('analytics','renderAnalytics');
  }
  function acceptLineResult(id,result,intent) {
    if(!state.shift||state.shift.id!==intent.shiftId)return;
    if(result.status && (truckServerRevisions[id]||0)===intent.revision){
      signalLineTransition(id,state.truckStatus[id],result.status);
      state.truckStatus[id]={id,...result.status};offlineRemoteStatuses[id]={id,...result.status};
      truckServerRevisions[id]=(truckServerRevisions[id]||0)+1;
    }
    if(result.log && logServerRevision===intent.logRevision){
      state.logs=state.logs.filter(l=>l.id!==result.log.id);state.logs.unshift(result.log);
      state.logs.sort((a,b)=>(b.timestamp||0)-(a.timestamp||0));confirmedLoadIds.add(result.log.id);
      offlineRemoteLogs=offlineRemoteLogs.filter(l=>l.id!==result.log.id);offlineRemoteLogs.push(result.log);
    }
    if(syncState.errors)delete syncState.errors[result.type];
    refreshLineViews();updateSyncUI();
  }
  function receiveTruckStatuses(snapshot){
    markSync('status',snapshot.metadata.fromCache,snapshot.metadata.hasPendingWrites,snapshot.size);
    if(snapshot.metadata.hasPendingWrites)return;
    const next={};snapshot.forEach(doc=>{next[doc.id]={id:doc.id,...doc.data()};});
    if(snapshot.metadata.fromCache)Object.keys(next).forEach(id=>{
      const recent=offlineRemoteStatuses[id];
      if(recent&&recent.shiftId===next[id].shiftId&&Number(recent.cycleRevision||0)>Number(next[id].cycleRevision||0))next[id]=recent;
    });
    const old=state.truckStatus;offlineRemoteStatuses=next;offlineProjectState();
    Object.keys(state.truckStatus).forEach(id=>{
      if(JSON.stringify(old[id])!==JSON.stringify(state.truckStatus[id])){
        signalLineTransition(id,old[id],state.truckStatus[id]);
        truckServerRevisions[id]=(truckServerRevisions[id]||0)+1;
      }
    });
    Object.keys(old).filter(id=>!state.truckStatus[id]).forEach(id=>truckServerRevisions[id]=(truckServerRevisions[id]||0)+1);
    refreshLineViews();
  }
  function receiveLoadLogs(snapshot){
    markSync('logs',snapshot.metadata.fromCache,snapshot.metadata.hasPendingWrites,snapshot.size);
    if(snapshot.metadata.hasPendingWrites)return;
    logServerRevision++;
    const next=snapshot.docs.map(doc=>({id:doc.id,...doc.data()})).sort((a,b)=>(b.timestamp||0)-(a.timestamp||0));
    if(snapshot.metadata.fromCache){
      const included=new Set(next.map(l=>l.id));
      for(const log of offlineRemoteLogs)if(!included.has(log.id))next.push(log);
    }
    offlineRemoteLogs=next;confirmedLoadIds=new Set(offlineRemoteLogs.map(l=>l.id));
    offlineProjectState();refreshLineViews();
  }
  async function readLineState(tx,id,shiftId){
    const shift=await tx.get(refs.shift),status=await tx.get(refs.truckStatus.doc(id));
    if(!shift.exists||shift.data().id!==shiftId||shift.data().isActive===false)throw {code:'shift-changed',message:'Смена изменилась. Данные обновляются; повторите действие в текущей смене'};
    if(!status.exists||status.data().shiftId!==shiftId||!status.data().onLine)throw {code:'not-on-line',message:'Самосвал уже снят с этой линии'};
    return status.data();
  }
  function previousLoadSnapshot(s){return {wasArrived:!!s.arriveStatus,prevArriveStatus:s.arriveStatus||null,prevArriveTs:s.arriveTimestamp||null,prevArriveBy:s.arriveBy||null,prevLoadTs:s.lastLoadTimestamp||null,prevLoadBy:s.lastLoadBy||null,prevLoadLogId:s.lastLoadLogId||null,prevTtn:s.ttnStatus??null,prevTtnBy:s.ttnBy||null,prevTtnLogId:s.ttnLogId||null};}
  async function findWinningLoad(tx,id,shiftId,status){
    if(!status.lastLoadTimestamp)return null;
    const candidates=[status.lastLoadLogId,...state.logs.filter(l=>l.truckId===id&&l.shiftId===shiftId&&Number(l.timestamp)===Number(status.lastLoadTimestamp)).map(l=>l.id),`load_${id}_${shiftId}_${status.lastLoadTimestamp}`].filter(Boolean);
    for(const logId of [...new Set(candidates)].slice(0,3)){
      const log=await tx.get(refs.logs.doc(logId));
      if(log.exists&&log.data().truckId===id&&log.data().shiftId===shiftId&&Number(log.data().timestamp)===Number(status.lastLoadTimestamp))return {id:log.id,...log.data()};
    }
    return null;
  }
  async function recoverLineState(id,intent){
    try{
      const snap=await refs.truckStatus.doc(id).get({source:'server'});
      if(snap.exists)acceptLineResult(id,{status:snap.data(),type:'load'},intent);
    }catch(_){}
  }
  // Persistent, optimistic offline actions; server remains authoritative.
  const offlineJournalKey=()=> isNasRuntime()?'samosval_working_test_offline_nas_v1:'+nasStorageScope():'samosval_working_test_offline_v1_'+firebaseConfig.projectId+'_'+WORKSPACE_ID+'_'+currentUid;
  let offlineReplayRunning=false,offlineRemoteStatuses={},offlineRemoteLogs=[];
  // Пустой журнал и недоступный журнал — разные состояния (аудит 106, п.9).
  // Раньше битые байты, чужой формат и исключение localStorage давали тот же
  // [], что и пустой ключ: следующее действие записывало «[] + действие» поверх
  // неотправленной работы, а интерфейс сообщал «Всё на сервере». Теперь ошибка
  // чтения запоминается текстом, блокирует запись и видна в статусе, а исходные
  // байты остаются на устройстве для восстановления администратором.
  let offlineJournalReadError='';
  const OFFLINE_JOURNAL_UNREADABLE_TEXT='Не удалось прочитать сохранённую очередь действий. Данные не перезаписаны. Не очищайте данные приложения: обратитесь к администратору, чтобы восстановить очередь.';
  function offlineJournalUnreadable(){return !!offlineJournalReadError;}
  function offlineJournalReadErrorText(){return offlineJournalReadError;}
  function offlineJournalMarkUnreadable(){
    offlineJournalReadError=OFFLINE_JOURNAL_UNREADABLE_TEXT;
    // syncState есть в приложении, но не в тестовых песочницах: без стража
    // чтение журнала падало бы ReferenceError вместо отчёта об ошибке.
    try{
      if(typeof syncState!=='undefined'&&syncState){
        syncState.errors=syncState.errors||{};
        syncState.errors.offlineJournal={code:'journal-unreadable',message:offlineJournalReadError,at:Date.now()};
      }
    }catch(_){}
  }
  function offlineJournalMarkReadable(){
    try{if(typeof syncState!=='undefined'&&syncState&&syncState.errors)delete syncState.errors.offlineJournal;}catch(_){}
  }
  // Три исхода: пусто (ключа нет или валидный []), ок (массив записей) и ошибка
  // (исключение хранилища, не JSON, не массив, битая запись). Частично битый
  // массив отдаёт уцелевшие записи, но остаётся нечитаемым — иначе запись
  // зафиксировала бы потерю выброшенных строк.
  function offlineJournalRead(){
    offlineJournalReadError='';
    if(!currentUid)return [];
    let raw=null;
    try{raw=localStorage.getItem(offlineJournalKey());}
    catch(e){console.error(e);offlineJournalMarkUnreadable();return [];}
    if(raw==null||raw==='')return [];
    let parsed;
    try{parsed=JSON.parse(raw);}
    catch(e){console.error(e);offlineJournalMarkUnreadable();return [];}
    if(!Array.isArray(parsed)){offlineJournalMarkUnreadable();return [];}
    const valid=parsed.filter(x=>x&&x.id&&x.shiftId&&x.truckId);
    if(valid.length!==parsed.length){offlineJournalMarkUnreadable();return valid;}
    offlineJournalMarkReadable();
    return valid;
  }
  // Журнал — транспорт догона сервера, а не история. Старые версии не удаляли
  // подтверждённые записи: за месяцы работы localStorage переполнялся (~5 МБ),
  // setItem падал и погрузка не сохранялась даже в онлайне (инцидент 23.11.2026).
  // Подтверждённое сервером удаляется после доставки уведомления/аудита;
  // отменённое — после проведения игрового штрафа; отказ сервера держим только
  // непросмотренным разбором и не старше 50 последних.
  const OFFLINE_JOURNAL_MAX_REJECTED=50;
  function offlineJournalCompact(items){
    const dependencies=new Set(items.filter(x=>x&&x.status==='pending'&&x.dependencyId).map(x=>x.dependencyId));
    let unreviewed=0;
    const keep=[];
    for(let i=items.length-1;i>=0;i--){
      const x=items[i];if(!x||!x.id)continue;
      let keepIt;
      if(x.status==='pending')keepIt=true;
      else if(x.status==='confirmed')keepIt=!x.effectsDelivered;
      else if(x.status==='cancelled')keepIt=!x.penaltyDelivered;
      else if(x.status==='rejected')keepIt=!x.reviewed&&unreviewed++<OFFLINE_JOURNAL_MAX_REJECTED;
      else keepIt=false;
      if(keepIt||dependencies.has(x.id))keep.push(x);
    }
    return keep.reverse();
  }
  function offlineQuotaError(e){return !!(e&&(e.name==='QuotaExceededError'||e.code===22||/quota/i.test(String(e.message||''))));}
  // Место на устройстве. Восстановимые производные данные (кеш сессии, история
  // отмены, журналы других аккаунтов) освобождаются первыми: без этого шага
  // единственным ответом на переполнение была панель «Память телефона
  // переполнена», а погрузка не сохранялась (инцидент 28.11.2026).
  // Незавершённые действия текущего uid, вход и настройки не трогаются.
  function offlineStorageFreeRoom(){
    const journalKey=offlineJournalKey();
    let freed=0;
    const keys=[];
    try{for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);if(k)keys.push(k);}}catch(_){return 0;}
    for(const key of keys){
      try{
        if(key===journalKey)continue;
        if(key.startsWith(SESSION_CACHE_KEY_PREFIX)){
          const raw=localStorage.getItem(key)||'';
          if(raw.length<=4096)continue;
          let value=null;try{value=JSON.parse(raw);}catch(_){value=null;}
          if(value&&typeof value==='object'){
            // Кеш — ускоритель загрузки: оставляем только линию выбранной
            // смены. Архив, аудит и журналы придут с сервера.
            const minimal={trucks:value.trucks,objects:value.objects,shift:value.shift,truckStatus:value.truckStatus,savedAt:Date.now()};
            const packed=JSON.stringify(minimal);
            localStorage.setItem(key,packed);freed+=Math.max(0,raw.length-packed.length);
          }else{
            localStorage.removeItem(key);freed+=raw.length;
          }
          continue;
        }
        if(key.startsWith(OFFLINE_JOURNAL_KEY_PREFIX)){
          const raw=localStorage.getItem(key)||'';
          let items=null;try{items=JSON.parse(raw||'[]');}catch(_){items=null;}
          // Нечитаемый журнал (в том числе чужого аккаунта) не удаляем: это
          // единственная копия неотправленной работы, её восстанавливает
          // администратор. Чистка квоты не должна обходить защиту от сброса.
          if(!Array.isArray(items))continue;
          // Частично битый массив тоже не переписываем: уцелевшие записи — это
          // неотправленная работа, а «починка» зафиксировала бы потерю строк.
          if(items.some(x=>!x||!x.id||!x.shiftId||!x.truckId))continue;
          const dependencies=new Set(items.filter(x=>x&&x.status==='pending'&&x.dependencyId).map(x=>x.dependencyId));
          const keep=items.filter(x=>x&&(x.status==='pending'||dependencies.has(x.id)));
          const packed=JSON.stringify(keep);
          if(packed.length<raw.length){
            if(keep.length)localStorage.setItem(key,packed);else localStorage.removeItem(key);
            freed+=raw.length-packed.length;
          }
          continue;
        }
        if(key.startsWith('wt_undo_redo_')){
          const raw=localStorage.getItem(key)||'';
          const data=JSON.parse(raw||'null');
          if(!data||typeof data!=='object')continue;
          const packed=JSON.stringify({undo:(Array.isArray(data.undo)?data.undo:[]).slice(-5),redo:(Array.isArray(data.redo)?data.redo:[]).slice(-5)});
          if(packed.length<raw.length){localStorage.setItem(key,packed);freed+=raw.length-packed.length;}
        }
      }catch(_){/* один ключ не должен мешать остальным */}
    }
    return freed;
  }
  function offlineJournalWrite(items){
    // Запись разрешена только поверх журнала, который читается. Иначе
    // «прочитанное как []» + новое действие затирает неотправленную работу:
    // восстановить её будет не из чего. Перечитываем непосредственно перед
    // setItem — если байты уже в порядке, запись проходит как обычно.
    offlineJournalRead();
    if(offlineJournalUnreadable())throw Error(offlineJournalReadError);
    const pruned=offlineJournalCompact(items),key=offlineJournalKey();
    try{localStorage.setItem(key,JSON.stringify(pruned));}
    catch(e){
      if(!offlineQuotaError(e))throw e;
      // Память телефона переполнена. Сначала освобождаем место за счёт
      // восстановимых данных и пробуем записать очередь ещё раз; только если
      // места всё равно нет — режем сам журнал.
      const freed=offlineStorageFreeRoom();
      if(freed>0){
        try{localStorage.setItem(key,JSON.stringify(pruned));updateSyncUI();return;}
        catch(_){/* места всё ещё нет — переходим к аварийной чистке */}
      }
      // Память телефона переполнена. Пошаговая аварийная чистка: сначала
      // старые отказы и строки без незавершённых эффектов, затем — всё, кроме
      // неотправленных действий и их зависимостей (их терять нельзя).
      const dependencies=new Set(pruned.filter(x=>x.status==='pending'&&x.dependencyId).map(x=>x.dependencyId));
      const emergency=[
        pruned.filter(x=>x.status==='pending'||dependencies.has(x.id)||(x.status==='confirmed'&&!x.effectsDelivered)||(x.status==='cancelled'&&!x.penaltyDelivered)),
        pruned.filter(x=>x.status==='pending'||dependencies.has(x.id))
      ];
      for(const level of emergency){
        try{localStorage.setItem(key,JSON.stringify(level));console.warn('[offline journal] память переполнена — выполнена аварийная чистка старых записей');updateSyncUI();return;}
        catch(_){}
      }
      const failure=Error('Память устройства переполнена старыми записями: действие не удалось сохранить даже после автоматической чистки');
      failure.storageQuota=true;throw failure;
    }
    updateSyncUI();
  }
  // Одноразовая (идемпотентная) чистка раздутых ключей при старте. Старые
  // версии не удаляли подтверждённые записи журнала и писали полный аудит
  // (тысячи записей) в кеш сессии — устройство должно разблокироваться при
  // первом же открытии новой версии.
  const OFFLINE_JOURNAL_KEY_PREFIX='samosval_working_test_offline_';
  const SESSION_CACHE_KEY_PREFIX='samosval-working-test-cache-';
  const STORAGE_AUDIT_LIMIT=50;
  function storageShrinkAudit(value){
    if(Array.isArray(value.audit))value.audit=value.audit.slice(-STORAGE_AUDIT_LIMIT);
    if(Array.isArray(value.lineAudit))value.lineAudit=value.lineAudit.slice(-STORAGE_AUDIT_LIMIT);
    return value;
  }
  // Кеш сессии приводится к тому же бюджету, что пишет saveCache: полные рейсы
  // архива, корзина и восстановленные смены в localStorage не нужны — они
  // приходят с сервера. Без этой чистки старая раздутая запись оставалась на
  // устройстве и занимала место, которого не хватало журналу действий.
  function storageShrinkCache(value){
    const next=storageShrinkAudit(value&&typeof value==='object'?value:{});
    if(Array.isArray(next.archive))next.archive=next.archive.map(card=>{
      if(!card||typeof card!=='object')return card;
      const {logs,...rest}=card;return rest;
    });
    next.trash=[];next.restoredShifts=[];
    if(Array.isArray(next.notifications))next.notifications=next.notifications.slice(-10);
    return next;
  }
  function offlineStorageQuotaMigrate(){
    try{
      const keys=[];for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);if(k)keys.push(k);}
      for(const key of keys){
        if(key.startsWith(OFFLINE_JOURNAL_KEY_PREFIX)){
          try{
            const items=JSON.parse(localStorage.getItem(key)||'[]');
            if(!Array.isArray(items))continue;
            // Частично битый массив не переписываем: уцелевшие записи — это
            // неотправленная работа, а «починка» зафиксировала бы потерю
            // выброшенных строк (аудит 106, п.9).
            if(items.some(x=>!x||!x.id||!x.shiftId||!x.truckId))continue;
            const pruned=offlineJournalCompact(items);
            if(JSON.stringify(pruned)!==JSON.stringify(items)){
              if(pruned.length)localStorage.setItem(key,JSON.stringify(pruned));
              else localStorage.removeItem(key);
            }
          }catch(_){console.warn('[storage migrate] журнал не читается',key);}
        }else if(key.startsWith(SESSION_CACHE_KEY_PREFIX)){
          try{
            const raw=localStorage.getItem(key);if(!raw)continue;
            const value=storageShrinkCache(JSON.parse(raw));
            const packed=JSON.stringify(value);
            if(packed!==raw)localStorage.setItem(key,packed);
          }catch(_){console.warn('[storage migrate] кеш не читается',key);}
        }
      }
    }catch(e){console.warn('[storage migrate]',e);}
  }
  offlineStorageQuotaMigrate();
  function offlinePendingOps(){return offlineJournalRead().filter(x=>x.status==='pending');}
  // Один обход смены — одно чтение журнала (аудит 106, п.16). Обход карточек
  // звал offlinePendingForTruck() на каждую машину, а тот каждый раз читал
  // журнал: 30 карточек = 30 чтений и 30 разборов JSON за тик таймера (раз в
  // секунду) и столько же на каждую мутацию списка. Снимок берётся один раз на
  // проход и живёт ровно этот вызов: долговременного кеша нет, поэтому после
  // добавления, повтора и снятия ожидания следующий обход видит свежее
  // состояние. Нечитаемый журнал — по-прежнему не «нет действий»: снимок несёт
  // тот же признак ошибки, и все машины остаются отмеченными.
  function offlinePendingSnapshot(){
    const items=offlineJournalRead();
    const shift=(typeof state!=='undefined'&&state)?state.shift:null;
    const pending=new Set();
    if(shift)for(const x of items)if(x&&x.status==='pending'&&x.truckId&&x.shiftId===shift.id)pending.add(x.truckId);
    return {unreadable:offlineJournalUnreadable(),pending,shiftId:shift?shift.id:null};
  }
  // Нечитаемый журнал — это не «нет действий»: шлюзы (старт/закрытие смены,
  // снятие самосвала, восстановление) обязаны отказать, пока очередь не
  // прочитана. Сентинел +1 держит и счётчик, и все проверки «пусто/не пусто».
  // Второй аргумент — снимок обхода: с ним чтения нет, отметка берётся из
  // карты. Без снимка поведение прежнее (одиночный вызов читает сам), поэтому
  // шлюзы и остальные потребители не меняются.
  function offlinePendingForTruck(id,snapshot){
    const snap=snapshot||offlinePendingSnapshot();
    if(snap.unreadable)return true;
    return snap.pending.has(id);
  }
  function offlinePendingCount(){const count=offlinePendingOps().length;return count+(offlineJournalUnreadable()?1:0);}
  // navigator.onLine is only a browser hint. Firestore may be unreachable even
  // while it remains true (Wi-Fi without internet, DNS failure, captive portal).
  let offlineServerRetryAt=0,offlineServerRetryDelay=0,offlineServerUnreachable=false;
