  function isForcedAdminEmail(email) { return String(email || '').toLowerCase() === FORCED_ADMIN_EMAIL; }
  function canViewReleaseHistory() { return permissionsLoaded && currentUserStatus === 'active' && ['admin','foreman','senior_foreman'].includes(currentUserRole); }
  function canAdmin() { return currentUserStatus === 'active' && currentUserRole === 'admin'; }

  // Профиль текущего человека. Сеанс (05-authentication) — самый свежий
  // источник; пока его нет, годится строка из списка пользователей (она есть
  // у администратора). Нужен для личных галочек вроде 🐞 «может сообщать об
  // ошибках»: это право живёт в профиле, а не в роли.
  function currentUserProfile() {
    try {
      if (typeof wtSession !== 'undefined' && wtSession && wtSession.profile) return wtSession.profile;
    } catch (error) { /* сеанс ещё не загружен */ }
    try {
      const row = (state.users || []).find(user => user && user.id === currentUid);
      if (row) return row;
    } catch (error) { /* список пользователей доступен только администратору */ }
    return null;
  }

  // Право сообщать об ошибках выдаётся лично, а не роли (решение владельца
  // 01.12.2026): администратор всегда, остальным — галочка 🐞 в «Юзерах»
  // (app_users.profile->>'bugReport' = true). В матрицу прав не входит.
  function canBugReport() {
    if (currentUserStatus !== 'active') return false;
    if (currentUserRole === 'admin') return true;
    const profile = currentUserProfile();
    const flag = profile ? profile.bugReport : null;
    return flag === true || flag === 'true';
  }
  // Отдельные модули (features/bug-report.js) живут в своей области видимости
  // и обращаются к праву через window — так же, как к остальным функциям ядра.
  if (typeof window !== 'undefined') window.canBugReport = canBugReport;

  // Хозяин ли человек той смены, которую сейчас смотрит. Хозяйство — это
  // `ownerUid` смены (после передачи) либо её автор до первой передачи. Права
  // хозяина действуют ТОЛЬКО в этой смене: в чужой смене набор не включается,
  // иначе бывший хозяин навсегда сохранил бы себе ГАИ и архив (слово владельца
  // 01.12.2026).
  function currentShiftOwnerUid(){
    const shift = state && state.shift ? state.shift : null;
    if(!shift) return shiftOwnerUid || '';
    const owner = shift.ownerUid || shift.startedByUid || shift.openedByUid || '';
    return owner || shiftOwnerUid || '';
  }
  function isShiftOwnerNow(){
    const owner = currentShiftOwnerUid();
    return !!owner && !!currentUid && owner === currentUid;
  }
  // Хозяин конкретной смены по её id: сначала полоса смен (v2), потом текущий
  // снимок линии. Один источник для проверки закрытия (жалоба №41, 04.12.2026).
  function shiftOwnerUidFor(shiftId){
    const id = typeof shiftId === 'string' ? shiftId : '';
    let row = null;
    try {
      const bridge = typeof nasV2Shifts === 'function' ? nasV2Shifts() : null;
      const rows = bridge && bridge.store && typeof bridge.store.visibleShifts === 'function'
        ? bridge.store.visibleShifts() : [];
      if (Array.isArray(rows)) {
        row = rows.find(item => item && (item.shiftId === id || item.id === id)) || null;
      }
    } catch (error) { row = null; }
    if (!row && state && state.shift && (!id || state.shift.id === id)) row = state.shift;
    const owner = row ? (row.ownerUid || row.startedByUid || row.openedByUid || '') : '';
    if (owner) return owner;
    return id && state && state.shift && state.shift.id === id ? (shiftOwnerUid || '') : '';
  }
  // Кто может закрыть смену: администратор, старший прораб и её хозяин — ровно
  // как на сервере (canCloseShift). Право матрицы close_shift само по себе
  // закрытия чужой смены не даёт, поэтому обязательным условием не является.
  // Жалоба №41 (04.12.2026): у мастера-хозяина этого права нет, и его смена
  // висела в «закрывается», хотя сервер закрыть её разрешал.
  function canCloseShiftNow(shiftId){
    if (currentUserStatus !== 'active') return false;
    const role = typeof currentUserRole === 'string' ? currentUserRole : '';
    if (role === 'admin' || role === 'senior_foreman') return true;
    const owner = shiftOwnerUidFor(shiftId);
    if (owner && currentUid && owner === currentUid) return true;
    return hasPermission('close_shift');
  }
  // Действующее право хозяина: только когда он хозяин этой смены и только из
  // набора `shift_owner`, который настраивает администратор.
  function ownerGrants(kind, name){
    if(!isShiftOwnerNow()) return false;
    const list = shiftOwnerRights && Array.isArray(shiftOwnerRights[kind]) ? shiftOwnerRights[kind] : [];
    return list.includes(name);
  }
  // Личные права участника: сервер отдаёт два списка — `granted` (выдано
  // хозяином) и `denied` (отобрано). Вкладки сюда не входят: личные права —
  // про действия в смене, поэтому проверяются только действия.
  function memberSelfGrants(name){
    const list = shiftMemberSelfRights && Array.isArray(shiftMemberSelfRights.granted) ? shiftMemberSelfRights.granted : [];
    return list.includes(name);
  }
  function memberSelfDenies(name){
    const list = shiftMemberSelfRights && Array.isArray(shiftMemberSelfRights.denied) ? shiftMemberSelfRights.denied : [];
    return list.includes(name);
  }

  // === SECURITY: пока permissionsLoaded === false, разрешаем только 'line' (и админа) ===
  function hasTabAccess(tabName) {
    if(currentUserStatus!=='active')return false;
    if (currentUserRole === 'admin') return true;
    if (!permissionsLoaded) return tabName === 'line';
    if(tabName==='timesheet'&&(currentUserRole==='foreman'||currentUserRole==='senior_foreman'))return true;
    const own = permissionsConfig[currentUserRole];
    const byRole = !!own && Array.isArray(own.tabs) && own.tabs.includes(tabName);
    if(byRole) return true;
    return ownerGrants('tabs', tabName);
  }

  function hasPermission(action) {
    if(currentUserStatus!=='active')return false;
    if (currentUserRole === 'admin') return true;
    if (!permissionsLoaded) return false;
    if(memberSelfDenies(action))return false;
    const actions = permissionsConfig[currentUserRole]?.actions;
    if(Array.isArray(actions) && actions.includes(action)) return true;
    if(ownerGrants('actions', action)) return true;
    return memberSelfGrants(action);
  }

  // Вкладки табеля, доступные текущему пользователю. Пока роли не выдано ни одного
  // granular-права tabel_tab_*, возвращаем null: табель показывает все вкладки как
  // раньше, чтобы существующие права пользователей не менялись автоматически.
  function tabelTabViews(){
    if(currentUserRole === 'admin') return null;
    const granted = ['shift','table','request','catalog','history'].filter(tab => hasPermission('tabel_tab_' + tab));
    return granted.length ? granted : null;
  }
  // Журнал истории — право матрицы ролей, а не хозяйство смены. Сервер
  // (/api/v1/history) пускает только admin и роли с history_*; хозяин смены
  // получает через ownerGrants другие действия, и раньше клиент из-за этого
  // просил журнал и ловил 403 в консоль (жалоба №41, 04.12.2026).
  function canViewHistoryJournal(){
    if(currentUserStatus!=='active')return false;
    if(currentUserRole==='admin')return true;
    const actions = permissionsConfig[currentUserRole]?.actions;
    if(!Array.isArray(actions))return false;
    return ['history_view','history_undo_own','history_undo_any','history_redo_own','history_redo_any'].some(action => actions.includes(action));
  }
  function requireEdit(action, actionName) { if (hasPermission(action)) return true; showError('👁 Нет прав на ' + (actionName || 'это действие')); return false; }

  // === SECURITY: обновляем классы perm-blocked для кнопок ===
  function updateNavUI() {
    renderTestBackendControls();
    ALL_TABS.forEach(tab => {
      const btn = document.getElementById(tab==='timesheet'?'nav-tabel-v2':'nav-' + tab);
      if (btn) {
        const allowed = tab === 'admin' ? canAdmin() : hasTabAccess(tab);
        btn.style.display = allowed ? '' : 'none';
        if (allowed) btn.classList.remove('perm-blocked');
        else btn.classList.add('perm-blocked');
      }
    });
  }

  // === УТИЛИТЫ ===
  function sanitizeName(name) { if (!name) return ''; let s = String(name).trim(); let at = s.indexOf('@'); if (at > 0) s = s.substring(0, at); return s ? s.charAt(0).toUpperCase() + s.slice(1) : ''; }
  function getUserName() { return currentUserNickname || sanitizeName(currentEmail) || '—'; }
  // Короткое имя для шапки: «Илья Иванов» → «Илья И.». Полное имя остаётся в
  // меню аккаунта, где места хватает. Одно слово оставляем как есть.
  function shortUserName(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) return parts[0] || '—';
    const initial = parts[parts.length - 1].charAt(0).toUpperCase();
    return parts[0] + ' ' + initial + '.';
  }
  function resolveUserDisplayName(email, fallbackNick) {
    const clean=value=>String(value||'').trim(),normal=value=>clean(value).toLowerCase();
    const identity=normal(email);
    if(identity&&identity===normal(currentEmail)&&clean(currentUserNickname))return clean(currentUserNickname);
    const user=identity?(state.users||[]).find(u=>normal(u.email)===identity):null;
    if(clean(user?.nickname))return clean(user.nickname);
    const fallback=clean(fallbackNick);
    if(fallback&&fallback!=='—'&&(!identity||normal(fallback)!==identity))return fallback;
    return sanitizeName(email||fallback)||'—';
  }
