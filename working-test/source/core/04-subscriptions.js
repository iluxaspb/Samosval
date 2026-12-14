  let lineCountAuditStop = null, lineCountAuditKey = '';
  // 1.7.11: страховка проверки учётной записи (см. wtApplyAuthUser) и
  // последняя ошибка обработчика сессии (кладётся в 05-authentication.js).
  let wtAuthCheckTimer = null, wtAuthCheckLastError = null;
  function syncLineCountAudit() {
    if(isNasRuntime()){lineCountAuditStop?.();lineCountAuditStop=null;return;}
    const shift = state.shift;
    const key = shift ? currentUid + ':' + shift.startDate : '';
    if (key === lineCountAuditKey) return;
    lineCountAuditStop?.(); lineCountAuditStop = null; lineCountAuditKey = key;
    state.lineAudit = [];
    if (!shift) return;
    const match = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(shift.startDate || '');
    const day = match ? `${match[3]}-${match[2].padStart(2,'0')}-${match[1].padStart(2,'0')}` : shift.startDate;
    const start = Date.parse(day + 'T00:00:00+03:00');
    if (!Number.isFinite(start)) return;
    lineCountAuditStop = refs.audit.where('timestamp','>=',start).where('timestamp','<',start+86400000)
      .orderBy('timestamp').onSnapshot(snapshot => {
        if (lineCountAuditKey !== key) return;
        state.lineAudit = snapshot.docs.map(d => ({id:d.id,...d.data()}));
        saveCache(); scheduleRender('renderHeaderStats');
      }, error => console.warn('Техника: история дня', error));
  }
  function startSync(sessionGeneration = authSessionGeneration) {
    stopSync();
    if(isNasRuntime())return;
    const currentSession = () => sessionGeneration === authSessionGeneration && currentUid;
    unsubscribers.push(refs.trucks.onSnapshot({ includeMetadataChanges: true }, s => { if (!currentSession()) return; state.trucks = s.docs.map(d => Object.assign({id:d.id}, d.data())); markSync('trucks', s.metadata.fromCache, s.metadata.hasPendingWrites, s.size); saveCache(); scheduleRenderForTab('trucks', 'renderGlobalTrucksManage'); scheduleRenderForTab('line', 'renderLine'); scheduleRender('renderHeaderStats'); }, e=>{if(currentSession())reportSyncError('trucks', e)}));
    unsubscribers.push(refs.objects.onSnapshot({ includeMetadataChanges: true }, s => { state.objects = s.docs.map(d => Object.assign({id:d.id}, d.data())); if(state.shift?.objectId)state.shift.objectName=objectTitle(state.shift.objectId,state.shift.objectName); for(const a of state.archive||[])if(a.objectId)a.objectName=objectTitle(a.objectId,a.objectName); markSync('objects', s.metadata.fromCache, s.metadata.hasPendingWrites, s.size); saveCache(); scheduleRenderForTab('trucks', 'renderGlobalObjectsManage'); scheduleRender('renderHeaderStats'); scheduleRenderForTab('report', 'renderReport'); scheduleRenderForTab('archive', 'renderArchive'); scheduleRenderForTab('analytics', 'renderAnalytics'); window.dispatchEvent(new Event('samosval-working-test-objects-changed')); }, e=>reportSyncError('objects', e)));
    unsubscribers.push(refs.logs.onSnapshot({includeMetadataChanges:true},receiveLoadLogs,e=>reportSyncError('logs',e)));
    unsubscribers.push(refs.truckStatus.onSnapshot({includeMetadataChanges:true},receiveTruckStatuses,e=>reportSyncError('status',e)));
    unsubscribers.push(refs.shift.onSnapshot({ includeMetadataChanges: true }, doc => { state.shift = doc.exists ? Object.assign({id:doc.id}, doc.data()) : null; if(state.shift?.objectId)state.shift.objectName=objectTitle(state.shift.objectId,state.shift.objectName); offlineProjectState();syncLineCountAudit();markSync('shift', doc.metadata.fromCache, doc.metadata.hasPendingWrites, doc.exists?1:0); if(!initialized) initialized=true; saveCache(); scheduleRender('renderAll'); }, e=>reportSyncError('shift', e)));
    unsubscribers.push(refs.archive.onSnapshot({ includeMetadataChanges: true }, s => { state.archive = s.docs.map(d => Object.assign({id:d.id}, d.data())); markSync('archive', s.metadata.fromCache, s.metadata.hasPendingWrites, s.size); saveCache(); scheduleRenderForTab('archive', 'renderArchive'); scheduleRenderForTab('analytics', 'renderAnalytics'); scheduleRender('renderHeaderStats'); }, e=>reportSyncError('archive', e)));
    unsubscribers.push(refs.trash.onSnapshot({ includeMetadataChanges: true }, s => { state.trash = s.docs.map(d => Object.assign({id:d.id}, d.data())); state.trash.sort((a,b)=>(b.deletedAt||0)-(a.deletedAt||0)); markSync('trash', s.metadata.fromCache, s.metadata.hasPendingWrites, s.size); saveCache(); scheduleRenderForTab('archive', 'renderTrash'); }, e=>reportSyncError('trash', e)));
    unsubscribers.push(refs.audit.orderBy('timestamp','desc').limit(200).onSnapshot({includeMetadataChanges:true},s => { state.audit = s.docs.map(d => Object.assign({id:d.id}, d.data()));if(!s.metadata.hasPendingWrites)window.__historyAcceptAudit?.(state.audit); markSync('audit', s.metadata.fromCache, s.metadata.hasPendingWrites, s.size); scheduleRenderForTab('analytics', 'renderAnalytics'); }, e=>reportSyncError('audit', e)));
    unsubscribers.push(refs.notifications.orderBy('timestamp','desc').limit(50).onSnapshot({ includeMetadataChanges: true }, s => { state.notifications = s.docs.map(d => Object.assign({id:d.id}, d.data())); offlineProjectTicker(); markSync('notifications', s.metadata.fromCache, s.metadata.hasPendingWrites, s.size); saveCache(); renderStatusTicker(); }, e=>reportSyncError('notifications', e)));
    unsubscribers.push(refs.plugins.onSnapshot({ includeMetadataChanges: true }, s => { state.plugins = s.docs.map(d => Object.assign({id:d.id}, d.data())); markSync('plugins', s.metadata.fromCache, s.metadata.hasPendingWrites, s.size); initPlugins(); if (canAdmin() && document.getElementById('tab-admin')?.classList.contains('active')) renderPluginsList(); }, e=>reportSyncError('plugins', e)));
    if (canAdmin()) {
      unsubscribers.push(refs.patches.onSnapshot(s => {
        state.patches = s.docs.map(d => Object.assign({id:d.id}, d.data()));
        state.patches.sort((a, b) => (a.order || 0) - (b.order || 0));
        markSync('patches', s.metadata.fromCache, s.metadata.hasPendingWrites, s.size);
        if (canAdmin() && document.getElementById('tab-admin')?.classList.contains('active')) renderPatchesList();
      }, e=>reportSyncError('audit', e)));
    }
    if (!canAdmin()) usersUnsubscriber = usersRef.onSnapshot(s => { state.users = s.docs.map(d => Object.assign({id:d.id}, d.data())); scheduleRenderForTab('report', 'renderReport'); scheduleRenderForTab('analytics', 'renderAnalytics'); scheduleRenderForTab('line', 'renderLine'); }, e=>console.warn(e));
    // === SECURITY: права и флаг готовности ===
    unsubscribers.push(permsRef.onSnapshot({ includeMetadataChanges: true }, doc => {
      if (!currentSession()) return;
      markSync('permissions', doc.metadata.fromCache, doc.metadata.hasPendingWrites, doc.exists ? 1 : 0);
      permissionsServerConfirmed = !doc.metadata.fromCache;
      if (doc.exists) {
        permissionsConfig = doc.data();
      } else {
        permsRef.set(DEFAULT_PERMISSIONS).catch(e=>console.warn(e));
        permissionsConfig = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS));
      }
      permissionsLoaded = true;
      document.body.setAttribute('data-perms-ready', '1');
      // Do not read appConfig from a restored IndexedDB session.  The profile
      // and permissions snapshots must first be confirmed by the server;
      // otherwise a transient permission error is misclassified as offline.
      if (!doc.metadata.fromCache && profileServerConfirmed) startAppConfigSync();
      updateNavUI();
      applyRoleUI();
      renderAll();
    }, e => {
      reportSyncError('permissions', e);
      permissionsLoaded = false;
      permissionsConfig = {};
      showError('Не удалось загрузить права доступа. Обновите страницу или проверьте подключение.');
      document.body.removeAttribute('data-perms-ready');
      updateNavUI();
      applyRoleUI();
      renderAll();
    }));
  }

  function startAppConfigSync(sessionGeneration = authSessionGeneration) {
    const sessionUid = currentUid;
    if (isNasRuntime() || !sessionUid || currentUserStatus !== 'active' || !profileServerConfirmed || !permissionsServerConfirmed || appConfigSyncUid === sessionUid && appConfigSyncGeneration === sessionGeneration) return;
    appConfigSyncUid = sessionUid;
    appConfigSyncGeneration = sessionGeneration;
    unsubscribers.push(appConfigRef.onSnapshot({includeMetadataChanges:true}, doc => {
      if (sessionUid !== currentUid || sessionGeneration !== authSessionGeneration || currentUserStatus !== 'active') return;
      if (doc.exists) {
        const d = doc.data();
        if(Number.isFinite(d.cycleMinutes)){
          settings.cycleMinutes=Math.max(15,d.cycleMinutes);
          localStorage.setItem('working-test-settings',JSON.stringify(settings));
        }
        appConfig = {
          maxEnabled: !!d.maxEnabled, maxUrl: d.maxUrl || '', maxToken: d.maxToken || '', maxChatId: d.maxChatId || '',
          notifyStart: d.notifyStart !== undefined ? !!d.notifyStart : true,
          notifyArrive: d.notifyArrive !== undefined ? !!d.notifyArrive : true,
          notifyLoad: d.notifyLoad !== undefined ? !!d.notifyLoad : true,
          notifyTtn: d.notifyTtn !== undefined ? !!d.notifyTtn : true,
          notifyLineStart: d.notifyLineStart !== undefined ? !!d.notifyLineStart : true,
          notifyLineEnd: d.notifyLineEnd !== undefined ? !!d.notifyLineEnd : true,
          testReviewFlags: d.testReviewFlags || {},
          gameRewardSchedule: Array.isArray(d.gameRewardSchedule) ? d.gameRewardSchedule : []
        };
        renderAppSettingsIfActive();
        if (appConfig.maxEnabled && appConfig.maxUrl) runMaxQueue();
      }
      markSync('appConfig', doc.metadata.fromCache, doc.metadata.hasPendingWrites, doc.exists ? 1 : 0);
      window.__gameConfigChanged?.(); window.__wtArcadeSync?.();
    }, e => {
      if (sessionUid !== currentUid || sessionGeneration !== authSessionGeneration) return;
      reportSyncError('appConfig', e);
    }));
  }

  // П4: перерисовка линии откладывается при активном удержании/касании карточек
  // (window.__lineHoldActive из core/18). Отложенный долг выполняется после
  // снятия флага через __lineFlushDeferred — действия другого оператора не
  // теряются. Повторная проверка в rAF закрывает случай, когда удержание
  // началось уже после того, как 50-мс таймер был запущен.
  let renderLineDeferredByHold = false;
  // Жалоба №101 (10.12.2026): «работают два оператора — полоса «последнее
  // действие» обновляется, а карточки самосвалов нет». У полосы свой путь
  // чтения (refreshNasAuxiliary), а карточки обновляет только это расписание.
  // Замок `renderLinePending` снимался ПОСЛЕ успешного renderLine(): любая
  // ошибка внутри перерисовки (карточки собираются innerHTML, затем идёт
  // анимация) оставляла его поднятым навсегда, и дальше каждое чужое действие
  // молча отбрасывалось первой же строкой. Своё действие при этом дорисовывалось
  // другим путём (acceptLineResult → refreshLineViews → renderLine напрямую),
  // поэтому «у меня видно, у второго оператора нет». Теперь замок снимается в
  // finally, а ошибка пишется в журнал один раз — следующее событие снова
  // доходит до карточек.
  let renderLineErrorLogged = false;
  function scheduleRenderLine() {
    if (typeof window.__lineHoldActive === 'function' && window.__lineHoldActive()) { renderLineDeferredByHold = true; return; }
    if (renderLinePending) return; renderLinePending = true;
    setTimeout(() => { requestAnimationFrame(() => {
      if (typeof window.__lineHoldActive === 'function' && window.__lineHoldActive()) { renderLineDeferredByHold = true; renderLinePending = false; return; }
      try { renderLine(); renderLineErrorLogged = false; }
      catch (error) {
        if (!renderLineErrorLogged) { renderLineErrorLogged = true; console.error('[line] перерисовка карточек не удалась:', error); }
      } finally { renderLinePending = false; }
    }); }, 50);
  }
  window.__lineFlushDeferred = function() {
    if (!renderLineDeferredByHold) return;
    renderLineDeferredByHold = false;
    scheduleRenderLine();
  }
  function scheduleRenderForTab(tabName, funcName) { let el = document.getElementById('tab-' + tabName); if (el && el.classList.contains('active') && typeof window[funcName] === 'function') { if (funcName === 'renderLine') scheduleRenderLine(); else window[funcName](); } }
  function scheduleRender(funcName) { if (typeof window[funcName] === 'function') window[funcName](); }

  const requestSyncStatus = {requests:false,users:false,errors:{}};
  // Выбранная админом роль заявки не должна сбрасываться фоновым снапшотом
  // users/requests (acceptRegistrationSnapshot перестраивает блок через
  // innerHTML, и select#req_role_* сбрасывался до viewer). Пока админ
  // взаимодействует с блоком заявок (фокус/открытый select), перерисовка
  // откладывается; при перестроении значения select переживают innerHTML —
  // сохраняются и восстанавливаются по id заявки.
  let registrationRoleHoldTimer=null;
  function registrationRoleHoldActive() {
    const container=document.getElementById('requestsListContainer');
    const active=document.activeElement;
    return !!(active && typeof active.matches==='function' && active.matches('select')
      && container && typeof container.contains==='function' && container.contains(active));
  }
  function scheduleRenderRegistrationRequests() {
    clearTimeout(registrationRoleHoldTimer);
    registrationRoleHoldTimer=setTimeout(()=>{registrationRoleHoldTimer=null;renderRegistrationRequests();},1000);
  }
  function saveRoleSelections(list) {
    const roles={};
    list.forEach(r=>{const sel=document.getElementById('req_role_'+r.id);if(sel&&sel.value)roles[r.id]=sel.value;});
    return roles;
  }
  function restoreRoleSelections(list,roles) {
    list.forEach(r=>{const v=roles[r.id];if(!v||!Object.prototype.hasOwnProperty.call(ROLES,v))return;const sel=document.getElementById('req_role_'+r.id);if(sel)sel.value=v;});
  }
  function pendingRegistrationRequests() {
    const result=[];
    (state.requests||[]).forEach(r=>{
      if(r.status && r.status!=='pending') return;
      const user=(state.users||[]).find(u=>u.id===r.uid || (u.email&&u.email===r.email));
      if(user && user.status!=='pending') return;
      result.push({...r,uid:r.uid||user?.id||null});
    });
    (state.users||[]).filter(u=>u.status==='pending').forEach(u=>{
      if(!result.some(r=>r.uid===u.id || (r.email&&r.email===u.email))) result.push({id:u.id,uid:u.id,email:u.email,nickname:u.nickname,createdAt:u.createdAt||0});
    });
    return result.sort((a,b)=>(Number(b.createdAt)||0)-(Number(a.createdAt)||0));
  }
  function renderRegistrationRequests() {
    if(!canAdmin())return;
    const container=document.getElementById('requestsListContainer');if(!container)return;
    const list=pendingRegistrationRequests();
    // Пока админ взаимодействует с блоком заявок, фоновая перерисовка
    // откладывается (паттерн refreshIncoming из tabel-v2/workspace.mjs):
    // открытый select не захлопывается, выбор не сбрасывается.
    if(registrationRoleHoldActive()){scheduleRenderRegistrationRequests();return;}
    const savedRoles=saveRoleSelections(list);
    const count=document.getElementById('pendingCount');if(count)count.textContent=list.length;
    const messages=Object.entries(requestSyncStatus.errors).map(([source,error])=>source+': '+error);
    container.innerHTML='<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:12px"><strong>Заявки на регистрацию · '+list.length+'</strong><button class="btn btn-secondary btn-small" id="refreshRegistrationRequestsBtn">Обновить заявки</button></div>'
      +(messages.length?'<div style="padding:10px;margin-bottom:12px;color:var(--warning);font-size:12px">Не удалось полностью загрузить заявки: '+escapeHtml(messages.join('; '))+'</div>':'')
      +(list.length?list.map(r=>`<div class="user-row"><div class="user-row-top"><div><strong>${escapeHtml(r.email)}</strong><div style="font-size:12px;color:var(--muted)">${escapeHtml(r.nickname||'')}</div></div><div class="pending-badge">Ожидает</div></div><div class="user-row-bottom"><select id="req_role_${escapeHtml(r.id)}" class="form-control" style="padding:6px;font-size:12px">${Object.keys(ROLES).map(role=>`<option value="${role}" ${role==='viewer'?'selected':''}>${escapeHtml(ROLES[role].label)}</option>`).join('')}</select><button class="btn btn-quick btn-small" data-approve-request="${escapeHtml(r.id)}">Подтвердить</button><button class="btn btn-secondary btn-small" data-reject-request="${escapeHtml(r.id)}">Отклонить</button></div></div>`).join(''):'<div class="empty-state">'+(requestSyncStatus.requests&&requestSyncStatus.users&&!messages.length?'Нет заявок':messages.length?'Проверьте доступ к базе и нажмите «Обновить заявки»':'Загружаем заявки и ожидающие учётки…')+'</div>');
    restoreRoleSelections(list,savedRoles);
    container.querySelector('#refreshRegistrationRequestsBtn').onclick=()=>refreshRegistrationRequests();
    container.querySelectorAll('[data-approve-request]').forEach(b=>b.onclick=()=>approveRequest(b.dataset.approveRequest));
    container.querySelectorAll('[data-reject-request]').forEach(b=>b.onclick=()=>rejectRequest(b.dataset.rejectRequest));
    updateAdminBadge();
  }
  function acceptRegistrationSnapshot(source,snapshot) {
    if(!canAdmin())return;
    const records=snapshot.docs.map(d=>({...d.data(),id:d.id}));
    if(source==='users'){state.users=records;}else state.requests=records;
    markSync(source,!!snapshot.metadata?.fromCache,!!snapshot.metadata?.hasPendingWrites,records.length);
    if(!snapshot.metadata?.fromCache)requestSyncStatus[source]=true;
    delete requestSyncStatus.errors[source];
    renderRegistrationRequests();
    if(document.getElementById('tab-admin')?.classList.contains('active'))renderAdminPanel();
  }
  function registrationSyncError(source,error) {
    requestSyncStatus.errors[source]=(error.code||'unknown')+' · '+(error.message||String(error));
    reportSyncError(source,error);renderRegistrationRequests();
  }
  let refreshingRegistrationRequests=false;
  async function refreshRegistrationRequests() {
    if(isNasRuntime()){try{return await refreshNasAdministration();}catch(error){registrationSyncError('nas-admin',error);return;}}
    if(!canAdmin()||refreshingRegistrationRequests)return;
    refreshingRegistrationRequests=true;
    try {
      const sources=['requests','users'];
      const results=await Promise.allSettled([requestsRef.get({source:'server'}),usersRef.get({source:'server'})]);
      results.forEach((result,index)=>{if(result.status==='fulfilled')acceptRegistrationSnapshot(sources[index],result.value);else registrationSyncError(sources[index],result.reason);});
    }finally{refreshingRegistrationRequests=false;}
  }
  function startAdminSync() {
    if(isNasRuntime()){if(canAdmin())void refreshNasAdministration().catch(error=>reportSyncError('nas-admin',error));return;}
    if(!canAdmin())return;
    if(reqsUnsubscriber)reqsUnsubscriber();
    if(usersUnsubscriber)usersUnsubscriber();
    requestSyncStatus.requests=false;requestSyncStatus.users=false;requestSyncStatus.errors={};
    // Sort on the client so legacy records without createdAt are also included.
    reqsUnsubscriber=requestsRef.onSnapshot({includeMetadataChanges:true},snapshot=>acceptRegistrationSnapshot('requests',snapshot),error=>registrationSyncError('requests',error));
    usersUnsubscriber=usersRef.onSnapshot({includeMetadataChanges:true},snapshot=>acceptRegistrationSnapshot('users',snapshot),error=>registrationSyncError('users',error));
    renderRegistrationRequests();
  }
  function updateAdminBadge() {
    const badge=document.getElementById('navAdminBadge');if(!badge)return;
    // Пункт 19: пока раздел «Админ» не открыт, значок ведёт узкий счётчик из
    // shell.html (заявки + новые жалобы по одному короткому ответу). Он же
    // складывает сюда заявки на вход, поэтому свой счёт не перетирает чужой.
    if(window.__wtAdminBadge){window.__wtAdminBadge.paint();return;}
    const count=pendingRegistrationRequests().length;
    badge.style.display=count?'block':'none';badge.textContent=count;
  }

  // === ПЛАГИНЫ ===
  let pluginDisposers = [];
  function retiredTabelPlugin(p){return p.id==='builtin-tabel'||(/табель/i.test(p.name||'')&&/1\.1\.0-test\.3/.test((p.version||'')+' '+(p.code||'')));}
  function getPluginRecords() {
    const bundled = firebaseConfig.projectId === 'samosval-working-test-offline' ? (window.SamosvalBundledPlugins || []) : [];
    const ids = new Set(bundled.map(p => p.id));
    return [...bundled.map(p => ({...p, ...(state.plugins.find(x => x.id === p.id) || {}), bundled: true})),
      ...state.plugins.filter(p => !ids.has(p.id))].filter(p=>!retiredTabelPlugin(p));
  }
  function initPlugins() {
    const activePlugin = Object.keys(pluginTabs).find(id => pluginTabs[id].container.classList.contains('active'));
    pluginDisposers.splice(0).forEach(dispose => { try { Promise.resolve(dispose()).catch(console.error); } catch(e) { console.error(e); } });
    document.getElementById('plugin-tabs-container').innerHTML = '';
    document.querySelectorAll('.dynamic-nav-btn').forEach(el => el.remove());
    pluginTabs = {}; pluginPdfButtons = [];
    const enabled = getPluginRecords().filter(p => { if (p.removed || !p.enabled) return false; if (!p.allowedRoles || p.allowedRoles.length === 0) return true; return p.allowedRoles.includes(currentUserRole); });
    enabled.forEach(p => {
      try {
        const ctx = {
          onDispose: fn => { if (typeof fn === 'function') pluginDisposers.push(fn); },
          ledgerHost: {
            workspace: wsRef,
            session: () => ({projectId: firebaseConfig.projectId, workspaceId: WORKSPACE_ID,
              uid: currentUid, name: getUserName(), role: currentUserRole, status: currentUserStatus,
              tabAccess: permissionsLoaded && currentUserStatus === 'active' && hasTabAccess('timesheet')
                && (!p.allowedRoles || !p.allowedRoles.length || p.allowedRoles.includes(currentUserRole)),
              manage: hasPermission('timesheet_manage'),
              permissions: {view: hasTabAccess('timesheet'), edit: hasPermission('timesheet_edit')}}),
            data: () => ({objects: state.objects, shift: state.shift, trucks: state.trucks,
              statuses: state.truckStatus, logs: state.logs, audit: state.audit, archive: state.archive}),
            transaction: fn => (window.__historyRawTransaction || (typeof db!=='undefined'&&db.runTransaction?db.runTransaction.bind(db):fn=>Promise.reject(new Error('Firebase SDK не загружен'))))(fn),
            serverTimestamp: () => (FIREBASE_SDK_PRESENT && typeof firebase!=='undefined' ? firebase.firestore.FieldValue.serverTimestamp() : {__stubServerTimestamp:true}),
            leave: () => switchTab('line', document.getElementById('nav-line'))
          },
          db: db, refs: refs, state: state, user: { email: currentEmail, role: currentUserRole, name: getUserName() },
          showToast: showToastEl, addAudit: addAudit, escapeHtml: escapeHtml, renderRussianPlate: renderRussianPlate,
          registerTab: (id, name, icon, renderFn) => {
            const tabId = 'plugin-' + id;
            const btn = document.createElement('button');
            btn.className = 'nav-btn dynamic-nav-btn'; btn.id = 'nav-' + tabId;
            btn.innerHTML = `<span class="nav-icon">${icon}</span><span class="nav-text">${name}</span>`;
            btn.onclick = () => switchTab(tabId, btn);
            const nav = document.getElementById('bottomNav'); const archiveBtn = document.getElementById('nav-archive');
            nav.insertBefore(btn, archiveBtn);
            const tabDiv = document.createElement('div'); tabDiv.className = 'tab-content'; tabDiv.id = 'tab-' + tabId;
            document.getElementById('plugin-tabs-container').appendChild(tabDiv);
            pluginTabs[tabId] = { render: renderFn, container: tabDiv };
          },
          registerPdfButton: (label, generateHtmlFn) => { pluginPdfButtons.push({ label, generateHtmlFn }); }
        };
        const run = new Function('ctx', p.code); run(ctx);
      } catch (e) { console.error(`Ошибка в плагине "${p.name}":`, e); showToastEl(`⚠️ Ошибка в "${p.name}": ${e.message}`, true); }
    });
    renderPluginPdfButtons();
    if (activePlugin) {
      const next = pluginTabs[activePlugin] ? activePlugin : 'line';
      switchTab(next, document.getElementById('nav-' + next));
    }
  }
  function renderPluginPdfButtons() {
    const c = document.getElementById('pluginPdfButtonsContainer'); if (!c) return;
    c.innerHTML = '';
    pluginPdfButtons.forEach((p, idx) => {
      const btn = document.createElement('button'); btn.className = 'btn btn-secondary btn-small'; btn.style.flex = '1';
      btn.textContent = `🖼 ${String(p.label).replace(/\bPDF\b/gi, 'PNG')}`;
      btn.onclick = async () => {
        try {
          showToastEl('⏳ Подготовка PNG...', false);
          const html = p.generateHtmlFn();
          const blob = await generatePNGFromHTML(html);
          // Сообщение об успехе выдаёт само сохранение: при отказе человек
          // увидит причину, а не «PNG готов».
          await downloadReportPNG(blob, `plugin_${idx}_${Date.now()}.png`, '✅ PNG готов');
        }
        catch(e) { showError('Ошибка PNG: ' + e.message); }
      };
      c.appendChild(btn);
    });
  }
  function renderPluginsList() {
    const c = document.getElementById('pluginsListContainer'); if (!c) return;
    const records = getPluginRecords().filter(p => !p.removed);
    const restore = getPluginRecords().filter(p => p.bundled && p.removed).map(p => `<button class="btn btn-secondary" onclick="togglePluginStatus('${p.id}',true)">Восстановить ${escapeHtml(p.name)}</button>`).join('');
    if (!records.length) { c.innerHTML = '<div class="empty-state">Нет добавленных расширений</div>'+restore; return; }
    c.innerHTML = records.map(p => {
      let rolesText = (p.allowedRoles || []).map(r => ROLES[r]?.label || r).join(', ') || 'Все роли';
      return `<div class="user-row" style="border-color: ${p.enabled ? 'var(--success)' : 'var(--border)'};"><div class="user-row-top"><div style="font-size: 16px; font-weight: bold;">${escapeHtml(p.icon || '🧩')} ${escapeHtml(p.name)}${p.bundled ? ' · '+escapeHtml(p.version || '') : ''}</div><label class="toggle-switch" style="transform: scale(0.8); margin: 0;"><input type="checkbox" ${p.enabled ? 'checked' : ''} onchange="togglePluginStatus('${p.id}', this.checked)"><span class="toggle-slider"></span></label></div><div style="font-size: 11px; color: var(--muted); margin-bottom: 8px;">Доступ: ${rolesText}</div><div class="user-row-bottom" style="justify-content: flex-end;"><button class="btn-edit" onclick="openPluginModal('${p.id}')">✏️ Код</button><button class="btn-del" onclick="deletePlugin('${p.id}')">Удалить</button></div></div>`;
    }).join('')+restore;
  }
  function openPluginModal(id) {
    if (!canAdmin()) return;
    const p = id ? getPluginRecords().find(x => x.id === id) : null;
    document.getElementById('editPluginId').value = id || '';
    document.getElementById('pluginName').value = p ? p.name : '';
    document.getElementById('pluginIcon').value = p ? p.icon : '🧩';
    document.getElementById('pluginCode').value = p ? p.code : `// Пример кода плагина\nctx.registerTab('my-tab', 'Моя вкладка', '📌', (container) => {\n  container.innerHTML = '<h2>Привет!</h2>';\n});`;
    document.getElementById('pluginModalTitle').textContent = p ? 'Редактировать расширение' : 'Новое расширение';
    const roleCheckboxes = document.querySelectorAll('#pluginRolesContainer input[type="checkbox"]');
    roleCheckboxes.forEach(chk => { if (p) chk.checked = (p.allowedRoles || []).includes(chk.value); else chk.checked = true; });
    document.getElementById('pluginEditModal').classList.add('open');
  }
  function closePluginModal() { document.getElementById('pluginEditModal').classList.remove('open'); }
  async function clearPluginCode() { const textarea = document.getElementById('pluginCode'); if (textarea && (await appConfirm('Очистить окно с кодом?'))) textarea.value = ''; }
  async function pastePluginCode() {
    const textarea = document.getElementById('pluginCode'); if (!textarea) return;
    try { const text = await navigator.clipboard.readText(); textarea.value = text; showToastEl('📋 Код вставлен', false); }
    catch (err) { showToastEl('⚠️ Браузер заблокировал вставку', true); }
  }
  async function savePlugin() {
    if (!canAdmin()) return;
    const id = document.getElementById('editPluginId').value;
    const name = document.getElementById('pluginName').value.trim();
    const icon = document.getElementById('pluginIcon').value.trim() || '🧩';
    const code = document.getElementById('pluginCode').value;
    const allowedRoles = Array.from(document.querySelectorAll('#pluginRolesContainer input:checked')).map(chk => chk.value);
    if (!name) { showError('Введите название'); return; }
    try { if (id) await tfAwait(refs.plugins.doc(id).set({ name, icon, code, allowedRoles }, {merge:true})); else await tfAwait(refs.plugins.add({ name, icon, code, allowedRoles, enabled: true, createdAt: Date.now() })); closePluginModal(); showToastEl('✅ Расширение сохранено', false); }
    catch(e) { showError(e.message); }
  }
  async function togglePluginStatus(id, enabled) { if (!canAdmin()) return; try { await tfAwait(refs.plugins.doc(id).set({ enabled, removed:false }, {merge:true})); } catch(e) { showError(e.message); } }
  async function deletePlugin(id) { if (!canAdmin() || !(await appConfirm('Удалить расширение?'))) return; try { if (getPluginRecords().find(p => p.id === id)?.bundled) await tfAwait(refs.plugins.doc(id).set({ enabled:false, removed:true }, {merge:true})); else await tfAwait(refs.plugins.doc(id).delete()); } catch(e) { showError(e.message); } }

  // === АВТОРИЗАЦИЯ ===
  // Сессией управляет локальный вход Ubuntu (core/05). Firebase Auth больше не
  // решает, кто вошёл: обработчик вызывается с профилем сервера.
  async function wtApplyAuthUser(user) {
    const sessionGeneration = ++authSessionGeneration;
    if (user) {
      const sessionIsCurrent = () => sessionGeneration === authSessionGeneration && currentUid === user.uid;
      stopSync();
      profileServerConfirmed = false;
      permissionsServerConfirmed = false;
      appConfigSyncUid = '';
      permissionsLoaded = false;
      permissionsConfig = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS));
      document.body.removeAttribute('data-perms-ready');
      currentEmail = user.email || ''; currentUid = user.uid || '';
      currentUserRole = null; currentUserStatus = null; currentUserNickname = ''; activeProfileKey = '';
      initialized = false; confirmedLoadIds.clear();
      syncState = { fromCache:{}, everConnected:{}, docCount:{}, pendingWrites:{}, lastSuccessAt:0, errors:{} };
      state = { trucks:[], objects:[], logs:[], truckStatus:{}, shift:null, archive:[], trash:[], audit:[], notifications:[], users:[], requests:[], plugins:[], patches:[] };
      loadCache(); offlineRemoteStatuses={...state.truckStatus};offlineRemoteLogs=state.logs.slice();offlineProjectState(); renderAll();
      document.getElementById('userBadgeLabel').textContent = '👤 Проверка учётной записи…';
      // 1.7.11: страховка от вечного «Проверка учётной записи…». Если за 45
      // секунд проверка не завершилась (роль не установлена и NAS-клиент не
      // создан), показываем понятную ошибку вместо молчаливого спиннера.
      if (wtAuthCheckTimer) { clearTimeout(wtAuthCheckTimer); }
      wtAuthCheckTimer = setTimeout(() => {
        wtAuthCheckTimer = null;
        if (sessionGeneration !== authSessionGeneration) return; // сессия уже сменилась
        if (currentUserRole || currentUserStatus || nasRuntimeClient) return; // проверка завершилась
        const badge = document.getElementById('userBadgeLabel');
        if (badge) badge.textContent = '👤 Не удалось проверить учётную запись';
        const detail = wtAuthCheckLastError ? (wtAuthCheckLastError.message || String(wtAuthCheckLastError)) : 'нет данных';
        console.error('working-test: проверка учётной записи не завершилась за 45 с; последняя ошибка:', wtAuthCheckLastError || detail);
        try { showToastEl('👤 Не удалось проверить учётную запись. Обновите страницу или войдите заново', true); } catch (_) {}
      }, 45000);
      updateSyncUI();
      document.getElementById('authOverlay').style.display = 'none';
      // Общий режим данных хранится в документе Firebase. После перехода на
      // локальный вход Firebase-сессии нет, поэтому документ не читаем: иначе
      // пользователь увидел бы ложную ошибку доступа.
      if (auth && auth.currentUser) {
        await ensureWorkingAuthority();
        try { watchWorkingAuthority(); } catch (_) {}
      }
      if(isNasRuntime()){if(userDocUnsubscriber){userDocUnsubscriber();userDocUnsubscriber=null;}await startNasRuntime(user);return;}
      const forced = isForcedAdminEmail(currentEmail); const defaultNick = sanitizeName(currentEmail);
      if (userDocUnsubscriber) userDocUnsubscriber();
      userDocUnsubscriber = usersRef.doc(currentUid).onSnapshot({ includeMetadataChanges:true }, async snap => {
        try {
        if (!sessionIsCurrent()) return;
        if (currentUid !== user.uid) return;
        markSync('profile', snap.metadata.fromCache, snap.metadata.hasPendingWrites, snap.exists ? 1 : 0);
        if (!snap.exists && snap.metadata.fromCache) { updateSyncUI(); return; }
        if (!snap.exists) {
          if (forced) { await usersRef.doc(currentUid).set({ email: currentEmail, nickname: defaultNick, role: 'admin', status: 'active', createdAt: Date.now(), bootstrap: true }); if (!sessionIsCurrent()) return; }
          else { await ensurePendingAccount(user); if (!sessionIsCurrent()) return; return; }
        }
        const data = snap.exists ? snap.data() : {};
        currentUserRole = data.role || (forced ? 'admin' : 'viewer');
        currentUserStatus = data.status || (forced ? 'active' : 'pending');
        currentUserNickname = data.nickname || defaultNick;
        if (snap.exists && !data.nickname && defaultNick && !forced) { usersRef.doc(currentUid).set({ nickname: defaultNick }, { merge: true }).catch(()=>{}); currentUserNickname = defaultNick; }
        if (forced && (currentUserRole !== 'admin' || currentUserStatus !== 'active')) { await usersRef.doc(currentUid).set({ role: 'admin', status: 'active', nickname: currentUserNickname || defaultNick }, { merge: true }); currentUserRole = 'admin'; currentUserStatus = 'active'; }
        if (currentUserStatus === 'pending') {
          try { await ensurePendingAccount(user); if (!sessionIsCurrent()) return; document.getElementById('registrationStatusText').textContent='Ваша заявка отправлена. Ожидайте решения администратора.'; }
          catch(e) { if (!sessionIsCurrent()) return; document.getElementById('registrationStatusText').textContent='Заявка не отправлена: ' + (e.message || e.code) + '. Обратитесь к администратору.'; }
          if (!sessionIsCurrent()) return;
          activeProfileKey = ''; profileServerConfirmed = false; permissionsServerConfirmed = false; appConfigSyncUid = ''; stopSync(); document.getElementById('pendingScreen').style.display = 'flex'; document.getElementById('disabledScreen').style.display = 'none'; document.getElementById('mainHeader').style.display = 'none'; document.querySelector('.container').style.display = 'none'; document.querySelector('nav').style.display = 'none'; return; }
        if (currentUserStatus === 'disabled') {
          permissionsLoaded=false; profileServerConfirmed = false; permissionsServerConfirmed = false; appConfigSyncUid = ''; document.body.removeAttribute('data-perms-ready');
          cancelHold();document.querySelectorAll('dialog[open]').forEach(d=>d.close());document.querySelectorAll('.modal.open').forEach(d=>d.classList.remove('open'));
          window.__gameAccessChanged?.(); window.__wtArcadeSync?.();
          document.getElementById('disabledStatusTitle').textContent=data.rejectionReason?'Заявка отклонена':'Доступ временно ограничен';
          document.getElementById('disabledStatusText').textContent=data.rejectionReason||'Доступ ограничен администратором. Обратитесь к администратору, чтобы восстановить доступ, или попробуйте войти позже.';
          activeProfileKey='';stopSync();document.getElementById('pendingScreen').style.display='none';document.getElementById('disabledScreen').style.display='flex';document.getElementById('mainHeader').style.display='none';document.querySelector('.container').style.display='none';document.querySelector('nav').style.display='none';return;
        }
        document.getElementById('pendingScreen').style.display = 'none'; document.getElementById('disabledScreen').style.display = 'none'; document.getElementById('mainHeader').style.display = ''; document.querySelector('.container').style.display = ''; document.querySelector('nav').style.display = 'flex';
        updateUserBadge(); updateNavUI(); applyRoleUI(); updateSyncUI();
        // A cached profile is useful for painting the shell, but it is not proof
        // that the restored Firebase session may read appConfig or the workspace.
        // Starting listeners here used to turn the cache-only permission error
        // into a false offline state and left the queue pending.
        if (!snap.metadata.fromCache && snap.exists && currentUserStatus === 'active') profileServerConfirmed = true;
        if (snap.metadata.fromCache) {
          updateSyncUI();
          return;
        }
        const profileKey = currentUid + ':' + currentUserRole + ':' + currentUserStatus;
        if (activeProfileKey === profileKey) return;
        activeProfileKey = profileKey;
        startSync(sessionGeneration); startAdminSync(); startAppConfigSync(sessionGeneration); setTimeout(() => { if (sessionIsCurrent()) runMaxQueue(); }, 1200);
        loadAndApplyPatches().catch(e => { if (sessionIsCurrent()) reportSyncError('patches', e); });
        } catch(e) { reportSyncError('profile', e); }
      }, e => {
        if (!sessionIsCurrent()) return;
        stopSync(); permissionsLoaded = false; currentUserRole = null; activeProfileKey = '';
        document.body.removeAttribute('data-perms-ready');
        document.getElementById('userBadgeLabel').textContent = '👤 Учётная запись не загружена';
        reportSyncError('profile', e);
        renderAll();
      });
    } else {
      currentEmail = ''; currentUid = ''; currentUserRole = null; currentUserStatus = null; currentUserNickname = '';
      profileServerConfirmed = false; permissionsServerConfirmed = false; appConfigSyncUid = ''; appConfigSyncGeneration = 0;
      permissionsLoaded = false;
      document.body.removeAttribute('data-perms-ready');
      if (userDocUnsubscriber) { userDocUnsubscriber(); userDocUnsubscriber = null; }
      stopSync(); initialized = false; pendingOps = 0; confirmedLoadIds.clear();
      syncState = { fromCache: {}, everConnected: {}, docCount: {}, pendingWrites: {}, lastSuccessAt: 0 };
      state = { trucks:[], objects:[], logs:[], truckStatus:{}, shift:null, archive:[], trash:[], audit:[], notifications:[], users:[], requests:[], plugins:[], patches:[] };
      // Единая точка показа экранов входа/ожидания/блокировки (core/05):
      // порядок вызовов больше не может оставить рабочую шапку видимой.
      wtShowAuthScreens('signed-out');
      document.getElementById('userBadgeLabel').textContent = '👤 Войти'; updateSyncUI();
      // Firebase Auth сам восстанавливает сессию; пароль в браузере не храним.
      const savedEmail = localStorage.getItem('working-test-saved-email');
      if (savedEmail) document.getElementById('authEmail').value = savedEmail;
      document.getElementById('authPassword').value = '';
    }
  }

  // В шапке имя сокращённое, роль короткая: «Илья И. 👑 АДМИН». Полное имя и
  // полная роль видны в меню аккаунта по нажатию.
  function updateUserBadge() {
    const badge = document.getElementById('userBadgeLabel');
    if (!badge) return;
    const roleInfo = ROLES[currentUserRole] || ROLES.viewer;
    const chip = `<span class="role-chip ${roleInfo.color}">${roleInfo.icon} ${roleInfo.short || roleInfo.label}</span>`;
    badge.innerHTML = `👤 ${escapeHtml(shortUserName(getUserName()))} ${chip}`;
  }
  function applyRoleUI() {
    startTabelBackground();
    const versionAllowed = permissionsLoaded && canAdmin();
    if (versionAllowed) document.body.setAttribute('data-release-admin', '1'); else document.body.removeAttribute('data-release-admin');
    // Пункт 19 плана: админский раздел (жалобы и лента) отложен до открытия.
    // Значок новых жалоб — это уведомление администратора, и оно работает до
    // открытия вкладки, но не ценой всей группы (243 КБ): узкий счётчик в
    // shell.html опрашивает один короткий ответ. Сама группа поднимается
    // только при открытии раздела, остальные роли её не загружают вовсе.
    window.__wtAdminBadge?.sync();
    // Кнопка 🎮 в шапке на старте — заглушка, её видимость зависит от роли,
    // прав и флагов игр: обновляем её здесь же, где меняются права.
    window.__wtArcadeSync?.();
    const historyAllowed=canViewReleaseHistory();document.body.toggleAttribute('data-release-history',historyAllowed);
    // Кнопки версии есть и в шапке, и на экране входа (#authVersionText):
    // право на историю одно, поэтому обновляем все, а не только шапку.
    document.querySelectorAll('.version-text').forEach(releaseButton=>{releaseButton.disabled=!historyAllowed;releaseButton.title=historyAllowed?'История изменений':'Номер сборки';});
    if (!historyAllowed) document.getElementById('releaseHistoryDialog')?.close();
    const viewBanner = document.getElementById('viewOnlyBanner'); const canDoAnything = hasPermission('start_shift') || hasPermission('edit_line') || hasPermission('action_load');
    if (viewBanner) viewBanner.style.display = (!canDoAnything && state.shift) ? 'block' : 'none';
    const requestBtn=document.getElementById('tabelCreateRequestBtn');if(requestBtn)requestBtn.style.display=hasTabAccess('timesheet')?'':'none';
    const startBtn = document.getElementById('startShiftBtn'); if (startBtn) startBtn.style.display = hasPermission('start_shift') ? '' : 'none';
    const truckForm = document.getElementById('truckFormCard'); if (truckForm) truckForm.style.display = hasPermission('manage_trucks') ? '' : 'none';
    const objectForm = document.getElementById('objectFormCard'); if (objectForm) objectForm.style.display = hasPermission('manage_objects') ? '' : 'none';
    const changeObjBtn = document.getElementById('changeObjBtn'); if (changeObjBtn) changeObjBtn.style.display = hasPermission('edit_line') ? 'inline-block' : 'none';
    const headerExtra = document.getElementById('headerExtraContent'); if (headerExtra) headerExtra.style.display = hasPermission('view_header') ? '' : 'none';
    const gaiToggleContainer = document.getElementById('gaiReportToggleContainer');
    if (gaiToggleContainer) { const canGai = hasPermission('view_gai_report'); gaiToggleContainer.style.display = canGai ? 'flex' : 'none'; if (!canGai) showGAITable = false; }
    // Аудит 106, п.26: экран без смены зависит от тех же прав, что и кнопки
    // выше. Профиль из кеша (fromCache) обновляет роль здесь, без renderAll, а
    // загрузка/сбой прав тоже приходят сюда — подсказка и действия не должны
    // остаться от прежней роли или от ещё не загруженных прав.
    window.__wtSyncLineEmptyState?.();
  }
