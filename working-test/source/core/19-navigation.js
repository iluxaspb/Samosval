  // Шапка (решение владельца 01.12.2026): нулевая строка состояния, первая
  // строка значков и вторая строка линии. Дата в шапке короткая («01.12»),
  // тип смены — значок ☀️/🌙, полная дата в подсказке. Это пишет
  // renderHeaderStats() (18-line-ui.js) сам: отдельного «сокращателя» текста
  // больше нет.

  // UI задачи 25 создаётся только при наличии включённого v2-моста. Если
  // флаг канала выключен, не подменяем операции v2 командами старого клиента.
  let shiftSelector = null;
  let shiftManagement = null;
  let shiftTransferUi = null;
  let shiftUiBridge = null;
  let lobby = null;
  let onlineScreen = null;
  let presenceBeacon = null;
  // Экран админки «Приветственный экран» (52-lobby-settings.js). Создаётся
  // при первом открытии вкладки и живёт до смены пользователя.
  let lobbySettingsScreen = null;
  let lobbySettingsTransport = null;
  // Цепочки плиток лобби (53-lobby-routes.js).
  let lobbyRoutes = null;

  // Цепочки плиток лобби (53-lobby-routes.js, решение 01.12.2026):
  // каждая плитка ведёт прямо в свой экран, а возврат — в лобби, а не на
  // «Линию». Рабочие экраны открывает только вход в смену.
  // Маршруты не зависят от v2-моста: плитка должна работать и до его поднятия.
  function ensureLobbyRoutes() {
    if (typeof WorkingTestLobbyRoutes !== 'undefined' && !lobbyRoutes) {
      lobbyRoutes = WorkingTestLobbyRoutes.createLobbyRoutes({
        handlers: {
          games: function () {
            // Пункт 19 плана: кнопку 🎮 на старте создаёт заглушка в shell.html,
            // поэтому она есть всегда; нажатие поднимает отложенную группу игр.
            const entry = document.getElementById('arcade-entry');
            if (!entry) return false;
            entry.click();
            return true;
          },
          timesheet_history: function () {
            // Лобби уступает экран только живому табелю: если табель не
            // открылся, человек остаётся на приветственном экране.
            void openTabelV2(false).then(function (opened) {
              if (opened === true && lobby) { try { lobby.browseAway(); } catch (_) { /* уже скрыто */ } }
            }).catch(function () { /* табель не открылся — остаёмся в лобби */ });
            return true;
          },
          directories: function () { switchTab('archive', null); return true; },
          history: function () {
            const version = document.querySelector('#mainHeader .version-text');
            if (!version) return false;
            version.click();
            return true;
          },
          settings: function () {
            if (typeof openSettingsModal !== 'function') return false;
            openSettingsModal();
            return true;
          },
          admin: function () { switchTab('admin', null); return true; },
          // «Чат» — обычный раздел: лобби уступает экран, назад — «← Лобби».
          chat: function () { switchTab('chat', null); return true; },
          online: function () {
            if (!onlineScreen) return false;
            onlineScreen.open();
            return true;
          },
          start: function () {
            if (typeof openStartShiftModal !== 'function') return false;
            openStartShiftModal();
            return true;
          },
          manage: function () {
            if (typeof window.openShiftManagement !== 'function') return false;
            window.openShiftManagement();
            return true;
          },
          requests: function () {
            if (!lobby) return false;
            lobby.show();
            lobby.render();
            const block = document.querySelector('#lobbyScreen .lobby-incoming');
            if (block && typeof block.scrollIntoView === 'function') {
              try { block.scrollIntoView({ block: 'start' }); } catch (_) { /* прокрутка не критична */ }
            }
            return true;
          }
        },
        notify: function (message, isError) {
          if (isError) { if (typeof showError === 'function') showError(message); }
          else if (typeof showToastEl === 'function') showToastEl(message, false);
        }
      });
    }
    return lobbyRoutes;
  }

  // Действующий приветственный экран: свой или опубликованный модулем лобби.
  function currentLobby() {
    if (lobby) return lobby;
    return (typeof window !== 'undefined' && window.__wtLobby) || null;
  }

  // Лист «Кто онлайн» показывает заявки сверху. Когда список заявок
  // меняется в лобби, открытый лист перерисовывается сразу — иначе решение
  // по одной заявке оставляло бы в листе устаревшую строку до таймера.
  function refreshOnlineRequests() {
    if (!onlineScreen || typeof onlineScreen.refreshRequests !== 'function') return;
    try { onlineScreen.refreshRequests(); } catch (_) { /* лист обновится сам */ }
  }

  // Свои права в текущей смене (решение владельца 01.12.2026).
  //
  // Хозяин смены видит свои права по набору `shift_owner`, участник — то, что
  // ему лично выдал хозяин. Приходят они отдельным запросом: профиль сеанса
  // отвечает «кто я», а не «что мне дали в этой смене». Читается один раз на
  // смену и после каждой выдачи; без сети тихо остаётся как было.
  let memberSelfRightsShift = '';
  let memberSelfRightsAt = 0;
  // Повтор при неудаче — не чаще раза в минуту: без сети renderAll зовётся
  // часто, и запрос на каждую перерисовку был бы штормом.
  const MEMBER_RIGHTS_RETRY_MS = 60000;
  function currentShiftId() {
    const shift = typeof state === 'object' && state ? state.shift : null;
    const id = shift && (shift.id || shift.shiftId);
    return typeof id === 'string' ? id : '';
  }
  function refreshShiftMemberSelfRights() {
    const shiftId = currentShiftId();
    if (!shiftId) return Promise.resolve(null);
    const nowMs = Date.now();
    if (shiftId === memberSelfRightsShift && nowMs - memberSelfRightsAt < MEMBER_RIGHTS_RETRY_MS) {
      return Promise.resolve(null);
    }
    const bridge = shiftBridge();
    if (!bridge || !bridge.transport || typeof bridge.transport.readShiftMemberRights !== 'function') {
      return Promise.resolve(null);
    }
    memberSelfRightsShift = shiftId;
    memberSelfRightsAt = nowMs;
    return bridge.transport.readShiftMemberRights({ shiftId: shiftId }).then(function (result) {
      if (!result || result.ok !== true) return null;
      const mine = (Array.isArray(result.members) ? result.members : [])
        .find(function (entry) { return entry && entry.uid === currentUid; });
      shiftOwnerUid = result.ownerUid || '';
      shiftMemberSelfRights = {
        granted: mine && Array.isArray(mine.granted) ? mine.granted.slice() : [],
        denied: mine && Array.isArray(mine.denied) ? mine.denied.slice() : []
      };
      try { renderAll(); } catch (_) { /* экран обновится тиком */ }
      return result;
    }).catch(function () { return null; });
  }
  window.__wtRefreshShiftMemberSelfRights = refreshShiftMemberSelfRights;

  function openLobbyRoute(id) {
    const routes = ensureLobbyRoutes();
    if (!routes) return { ok: false, id: id, code: 'unavailable' };
    return routes.open(id);
  }

  // Число людей онлайн в значке связи. Источник — ответ присутствия
  // (51-online.js), своего счёта приложение не ведёт.
  function setHeaderOnlineCount(total) {
    const node = document.getElementById('hdrOnlineCount');
    if (!node) return;
    const value = Number(total);
    if (!Number.isFinite(value) || value < 0) { node.hidden = true; return; }
    node.textContent = value > 99 ? '99+' : String(value);
    node.hidden = value === 0;
    const conn = document.getElementById('hdrConnBtn');
    if (conn) conn.setAttribute('aria-label', 'Кто онлайн: ' + value + '. Связь и присутствие');
  }
  window.__wtSetHeaderOnlineCount = setHeaderOnlineCount;

  // Объединённый значок связи: нажатие открывает лист «Кто онлайн», а при
  // недоступном разделе — диагностику соединения.
  function wireHeaderConnection() {
    const conn = document.getElementById('hdrConnBtn');
    if (!conn || conn.dataset.wired === '1') return;
    conn.dataset.wired = '1';
    conn.addEventListener('click', function () {
      const result = openLobbyRoute('online');
      if (!result || result.ok !== true) {
        if (typeof showSyncDiagnostics === 'function') showSyncDiagnostics();
      }
    });
  }

  // «← Лобби» — одна кнопка на всё приложение (она вне шапки, поэтому видна и
  // в сжатой админке, и поверх табеля). Возврат обязан погасить полноэкранный
  // табель: он рисуется выше лобби и иначе остался бы поверх.
  function onLobbyReturn() {
    try { if (globalThis.__tabelV2Instance) globalThis.__tabelV2Instance.hide(); } catch (_) { /* уже скрыт */ }
    document.querySelectorAll('.nav-btn').forEach(e => e.classList.remove('active'));
    updateNavScrollHint();
  }
  // Нижнее меню в лобби: «Линия» неактивна, пока смена не выбрана. Нажатие
  // показывает «Сначала войдите в смену» и не уводит с приветственного экрана.
  // Событие приходит от самого лобби (50-lobby.js), поэтому правило работает
  // и для экрана, созданного не здесь.
  window.addEventListener('samosval-lobby-visibility', function (event) {
    const detail = event && event.detail;
    updateLobbyNav(!!(detail && detail.visible === true));
  });
  function updateLobbyNav(visible) {
    const line = document.getElementById('nav-line');
    if (line) {
      // Тот же запрет нужен и внешним экранам (проверки, плагины): открытый
      // лобби закрывает «Линию» в нижнем меню.
      line.classList.toggle('is-lobby-locked', visible === true);
      if (visible === true) line.setAttribute('aria-disabled', 'true');
      else line.removeAttribute('aria-disabled');
    }
    // П.26 (I5): пустой блок «Линии» скрывается под фактически открытым
    // лобби и возвращается при выходе. Помощник один и уже проверяет смену,
    // права и видимость лобби; полной перерисовки Линии здесь нет.
    if (typeof window.__wtSyncLineEmptyState === 'function') {
      try { window.__wtSyncLineEmptyState(); } catch (_) { /* экран обновится при renderLine */ }
    }
  }
  function shiftRights() {
    return {
      start_shift: typeof hasPermission === 'function' && hasPermission('start_shift'),
      close_shift: typeof hasPermission === 'function' && hasPermission('close_shift'),
      manage_shift_members: typeof hasPermission === 'function' && hasPermission('manage_shift_members'),
      manage_trucks: typeof hasPermission === 'function' && hasPermission('manage_trucks'),
      force_transfer_truck: typeof hasPermission === 'function' && hasPermission('force_transfer_truck'),
      action_arrive: typeof hasPermission === 'function' && hasPermission('action_arrive'),
      action_load: typeof hasPermission === 'function' && hasPermission('action_load'),
      action_ttn: typeof hasPermission === 'function' && hasPermission('action_ttn'),
      edit_line: typeof hasPermission === 'function' && hasPermission('edit_line')
    };
  }
  // §6: перевод разрешён админу и старшему прорабу; матрица прав одна этого
  // не доказывает, сервер проверяет роль отдельно.
  function mayForceTransfer() {
    const role = typeof currentUserRole === 'string' ? currentUserRole : '';
    return shiftRights().force_transfer_truck === true && (role === 'admin' || role === 'senior_foreman');
  }
  function hideDetachedTrips() {
    const mount = document.getElementById('detachedTripsBlock');
    if (mount) { mount.textContent = ''; mount.hidden = true; }
  }
  function shiftBridge() {
    try { return typeof nasV2Shifts === 'function' ? nasV2Shifts() : null; } catch (_) { return null; }
  }
  // Отметки просмотра уведомлений по сменам. Хранятся на устройстве: сервер
  // не должен знать, что именно оператор уже увидел, а точка на вкладке —
  // подсказка этому устройству, а не общая отметка «прочитано».
  const SHIFT_SEEN_KEY = 'samosval-wt-shift-seen-v1';
  let shiftSeenCache = null;
  let shiftSeenCacheKey = '';
  function shiftSeenStorageKey() {
    const workspace = typeof WORKSPACE_ID === 'string' && WORKSPACE_ID ? WORKSPACE_ID : 'workspace';
    const uid = typeof currentUid === 'string' && currentUid ? currentUid : 'anon';
    return SHIFT_SEEN_KEY + ':' + workspace + ':' + uid;
  }
  function shiftSeenMap() {
    const key = shiftSeenStorageKey();
    if (shiftSeenCache && shiftSeenCacheKey === key) return shiftSeenCache;
    let map = {};
    try {
      const raw = localStorage.getItem(key);
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed;
    } catch (_) {
      map = {};
    }
    shiftSeenCache = map;
    shiftSeenCacheKey = key;
    return map;
  }
  function shiftSeenAt(shiftId) {
    if (typeof shiftId !== 'string' || !shiftId) return 0;
    const value = Number(shiftSeenMap()[shiftId]);
    return Number.isFinite(value) && value > 0 ? value : 0;
  }
  function markShiftSeen(shiftId) {
    if (typeof shiftId !== 'string' || !shiftId) return;
    const map = shiftSeenMap();
    map[shiftId] = Date.now();
    try { localStorage.setItem(shiftSeenCacheKey, JSON.stringify(map)); } catch (_) { /* место в хранилище не критично */ }
  }
  // Самое свежее уведомление смены: по нему вкладка понимает, что там было
  // действие, которое оператор ещё не видел.
  function shiftActionAt(shiftId) {
    if (typeof shiftId !== 'string' || !shiftId) return 0;
    let newest = 0;
    for (const item of (state.notifications || [])) {
      if (!item || item.shiftId !== shiftId) continue;
      const ts = Number(item.timestamp) || 0;
      if (ts > newest) newest = ts;
    }
    return newest;
  }
  function visibleShiftCount() {
    const bridge = shiftBridge();
    if (!bridge || !bridge.store || typeof bridge.store.visibleShifts !== 'function') return 0;
    try {
      const rows = bridge.store.visibleShifts();
      return Array.isArray(rows) ? rows.length : 0;
    } catch (_) {
      return 0;
    }
  }
  window.__wtVisibleShiftCount = visibleShiftCount;
  window.__wtRefreshShiftBadges = function () {
    try { if (shiftSelector) shiftSelector.refreshBadges(); } catch (_) { /* полосы нет — обновлять нечего */ }
  };

  // Админ в чужой смене только смотрит (решение владельца 01.12.2026): смена
  // видна целиком, но менять в ней ничего нельзя, пока он не войдёт. Первая
  // же правка открывает окно «Войти в смену?» — «Войти» делает его участником,
  // и дальше он работает наравне с остальными и виден в «Кто онлайн».
  // Само правило решения — в 40-shift-contexts.js (`needsJoin`).
  function shiftRowById(shiftId) {
    const bridge = shiftBridge();
    if (!bridge || !bridge.store || typeof bridge.store.visibleShifts !== 'function') return null;
    if (typeof shiftId !== 'string' || !shiftId) return null;
    try {
      const rows = bridge.store.visibleShifts();
      return (Array.isArray(rows) ? rows : []).find(row => row && row.shiftId === shiftId) || null;
    } catch (_) {
      return null;
    }
  }
  window.shiftJoinRequired = function (shiftId) {
    if (!currentUid) return false;
    const rules = typeof WorkingTestShiftContexts !== 'undefined' ? WorkingTestShiftContexts : null;
    if (!rules || typeof rules.needsJoin !== 'function') return false;
    const row = shiftRowById(shiftId || (state.shift && state.shift.id) || '');
    if (!row) return false;
    return rules.needsJoin(row, { uid: currentUid, role: currentUserRole });
  };
  // После входа строка смены сразу становится «своей»: без этого окно входа
  // спрашивало бы снова и снова до следующего опроса списка смен.
  function markShiftMember(shiftId) {
    const bridge = shiftBridge();
    if (!bridge || !bridge.store || typeof bridge.store.replaceVisibleShifts !== 'function') return;
    try {
      const rows = bridge.store.visibleShifts();
      const next = (Array.isArray(rows) ? rows : []).map(row => (row && row.shiftId === shiftId
        ? Object.assign({}, row, { isMember: true })
        : row));
      bridge.store.replaceVisibleShifts(next);
    } catch (_) { /* строка обновится опросом списка смен */ }
  }
  window.ensureShiftJoined = function (shiftId) {
    const id = shiftId || (state.shift && state.shift.id) || '';
    if (!window.shiftJoinRequired(id)) return Promise.resolve(true);
    const question = typeof window.showConfirmModal === 'function'
      ? window.showConfirmModal(
        'Войти в смену?',
        'Вы смотрите чужую смену. Чтобы отмечать рейсы и что-то в ней менять, войдите — тогда вы появитесь в списке участников и сможете работать наравне с остальными.',
        {
          confirmLabel: 'Войти', cancelLabel: 'Отмена', variant: 'primary',
          icon: '❓', focus: 'cancel', enterConfirms: false
        }
      )
      : Promise.resolve(false);
    return Promise.resolve(question).then(function (ok) {
      if (!ok) return false;
      const ui = ensureShiftUi();
      const management = ui && ui.management;
      if (!management || typeof management.addMember !== 'function') {
        if (typeof showError === 'function') showError('Смена ещё загружается. Подождите немного и повторите.');
        return false;
      }
      return management.addMember({ shiftId: id, uid: currentUid }).then(function (result) {
        if (!result || result.ok !== true) {
          if (typeof showError === 'function') {
            showError('Не удалось войти в смену: ' + (management.describe(result) || 'проверьте связь'));
          }
          return false;
        }
        markShiftMember(id);
        // Отметка «я онлайн» сразу, а не через 45 секунд: человек только что
        // вошёл и должен видеть себя в списке участников.
        if (presenceBeacon && typeof presenceBeacon.beat === 'function') void presenceBeacon.beat();
        if (typeof showToastEl === 'function') showToastEl('Вы вошли в смену', false);
        try { if (shiftSelector) shiftSelector.refreshBadges(); } catch (_) { /* полоса обновится сама */ }
        renderAll();
        return true;
      }, function () {
        if (typeof showError === 'function') showError('Не удалось войти в смену: проверьте связь');
        return false;
      });
    });
  };
  // Единая точка «можно ли писать в эту смену». Ею пользуются все правки линии:
  // рейс, погрузка, ТТН, состав самосвалов. Раньше правило входа стояло только
  // в очереди рейсов, поэтому администратор в чужой смене спокойно управлял
  // машинами (замечание владельца 01.12.2026: «не должен делать исподтишка»).
  // Возвращает Promise<boolean>: false значит «не пишем», а окно уже объяснило
  // причину. Проверка прав сервера не заменяется — она остаётся на сервере.
  window.ensureShiftWriteAllowed = function (shiftId) {
    const id = shiftId || (window.__wtActiveShiftId && window.__wtActiveShiftId()) || (state.shift && state.shift.id) || '';
    if (!window.shiftJoinRequired(id)) return Promise.resolve(true);
    if (typeof window.ensureShiftJoined !== 'function') return Promise.resolve(false);
    return Promise.resolve(window.ensureShiftJoined(id)).catch(function () { return false; });
  };
  // Смена, в которой сейчас работает человек. В многосменном режиме это
  // выбранная смена полосы, а не старый снимок линии: иначе правило входа
  // сверялось бы не с той сменой (дефект 01.12.2026).
  window.__wtActiveShiftId = function () {
    const bridge = shiftBridge();
    if (bridge && bridge.store && typeof bridge.store.activeShiftId === 'function') {
      try {
        const id = bridge.store.activeShiftId();
        if (typeof id === 'string' && id) return id;
      } catch (_) { /* ниже — старый снимок */ }
    }
    return (state.shift && state.shift.id) || '';
  };
  // Люди в смене (решение владельца 01.12.2026): хозяин своей смены и
  // администратор добавляют и убирают участников и передают хозяйство прямо в
  // листе «Кто сейчас онлайн». Здесь только подготовка — справочник людей,
  // снимок смены для CAS и подтверждения. Сами команды и русские тексты
  // ошибок живут в 44-shift-management.js, правила проверяет сервер.
  function shiftPeopleCandidates() {
    const users = Array.isArray(state.users) ? state.users : [];
    const out = [];
    for (const user of users) {
      if (!user || user.status === 'pending' || user.status === 'deleted') continue;
      // Наблюдатель входит по заявке, администратору членство не нужно — это
      // те же правила, что на сервере (MEMBER_ROLES, viewer-request-only).
      if (user.role === 'admin' || user.role === 'viewer') continue;
      const uid = typeof user.id === 'string' && user.id ? user.id
        : (typeof user.uid === 'string' ? user.uid : '');
      if (!uid) continue;
      const name = user.nickname || (typeof sanitizeName === 'function' ? sanitizeName(user.email) : '') || uid;
      out.push({ uid: uid, name: String(name), role: String(user.role || '') });
    }
    out.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    return out;
  }

  // Командам состава нужна ревизия смены: без неё сервер не примет CAS.
  // Снимок читается только в момент действия, а не на каждой перерисовке.
  function ensureShiftSnapshot(shiftId) {
    const bridge = shiftBridge();
    if (!bridge || !bridge.store || typeof bridge.store.context !== 'function') return Promise.resolve(false);
    let context = null;
    try { context = bridge.store.context(shiftId); } catch (_) { context = null; }
    const revisions = context && context.revisions ? context.revisions : null;
    if (revisions && Number.isFinite(Number(revisions.shift))) return Promise.resolve(true);
    if (!bridge.transport || typeof bridge.transport.readShiftSnapshot !== 'function') return Promise.resolve(false);
    return Promise.resolve(bridge.transport.readShiftSnapshot({ shiftId: shiftId, requestKind: 'ui' }))
      .then(function () {
        let next = null;
        try { next = bridge.store.context(shiftId); } catch (_) { next = null; }
        const fresh = next && next.revisions ? next.revisions : null;
        return !!(fresh && Number.isFinite(Number(fresh.shift)));
      }, function () { return false; });
  }

  function shiftPeopleManager() {
    const ui = ensureShiftUi();
    const management = ui && ui.management;
    return management && typeof management.addMember === 'function' ? management : null;
  }

  function askPeopleConfirm(title, message, confirmLabel, variant) {
    if (typeof window.showConfirmModal !== 'function') return Promise.resolve(false);
    const danger = variant === 'danger';
    return window.showConfirmModal(title, message, {
      confirmLabel: confirmLabel, cancelLabel: 'Отмена',
      variant: danger ? 'danger' : 'primary', icon: danger ? '⚠️' : '❓',
      focus: 'cancel', enterConfirms: false
    });
  }

  // После любой правки состава обновляем то, что видно сразу: свои права в
  // смене, полосу смен и линию. Список людей экран перечитает сам.
  function afterShiftPeopleChange() {
    try { refreshShiftMemberSelfRights(); } catch (_) { /* права обновятся опросом */ }
    try { window.__wtRefreshShiftBadges(); } catch (_) { /* полосы нет */ }
    try { renderAll(); } catch (_) { /* экран обновится тиком */ }
  }

  function peopleResult(management, result) {
    if (result && result.ok === true) {
      afterShiftPeopleChange();
      return result;
    }
    const message = management && typeof management.describe === 'function'
      ? management.describe(result) : '';
    return { ok: false, code: (result && result.code) || 'failed', message: message };
  }

  function addShiftPerson(shiftId, uid) {
    const management = shiftPeopleManager();
    if (!management) return Promise.resolve({ ok: false, message: 'Смена ещё загружается. Подождите немного и повторите.' });
    return ensureShiftSnapshot(shiftId).then(function (ready) {
      if (!ready) return { ok: false, message: 'Не удалось прочитать смену. Проверьте связь и повторите.' };
      return management.addMember({ shiftId: shiftId, uid: uid }).then(function (result) {
        return peopleResult(management, result);
      });
    });
  }

  function removeShiftPerson(shiftId, uid, person) {
    const management = shiftPeopleManager();
    if (!management) return Promise.resolve({ ok: false, message: 'Смена ещё загружается. Подождите немного и повторите.' });
    const name = (person && person.name) || 'этот человек';
    return askPeopleConfirm(
      'Убрать из смены?',
      name + ' больше не будет видеть эту смену и не сможет в ней работать. Вернуть можно добавлением в смену.',
      'Убрать', 'danger'
    ).then(function (ok) {
      if (!ok) return { ok: false, cancelled: true };
      return ensureShiftSnapshot(shiftId).then(function (ready) {
        if (!ready) return { ok: false, message: 'Не удалось прочитать смену. Проверьте связь и повторите.' };
        return management.removeMember({ shiftId: shiftId, uid: uid }).then(function (result) {
          return peopleResult(management, result);
        });
      });
    });
  }

  function transferShiftToPerson(shiftId, uid, person) {
    const management = shiftPeopleManager();
    if (!management) return Promise.resolve({ ok: false, message: 'Смена ещё загружается. Подождите немного и повторите.' });
    const name = (person && person.name) || 'этому человеку';
    return askPeopleConfirm(
      'Передать смену?',
      'Хозяином смены станет ' + name + ' — вы останетесь участником, но управление составом и правами перейдёт к нему.',
      'Передать', 'primary'
    ).then(function (ok) {
      if (!ok) return { ok: false, cancelled: true };
      return ensureShiftSnapshot(shiftId).then(function (ready) {
        if (!ready) return { ok: false, message: 'Не удалось прочитать смену. Проверьте связь и повторите.' };
        return management.transferOwner({ shiftId: shiftId, uid: uid }).then(function (result) {
          return peopleResult(management, result);
        });
      });
    });
  }

  function ensureShiftUi() {
    const bridge = shiftBridge();
    const mount = document.getElementById('shiftStrip');
    if (!bridge || !bridge.store || !bridge.transport || typeof WorkingTestShiftSelector === 'undefined') {
      if (mount) { mount.textContent = ''; mount.hidden = true; }
      if (shiftSelector) shiftSelector.destroy();
      shiftSelector = null;
      shiftManagement = null;
      shiftTransferUi = null;
      shiftUiBridge = null;
      if (lobby) { try { lobby.destroy(); } catch (_) { /* уже снят */ } lobby = null; }
      if (presenceBeacon) { try { presenceBeacon.stop(); } catch (_) { /* уже остановлен */ } presenceBeacon = null; }
      if (onlineScreen) { try { onlineScreen.destroy(); } catch (_) { /* уже снят */ } onlineScreen = null; }
      if (lobbySettingsScreen) { try { lobbySettingsScreen.destroy(); } catch (_) { /* уже снят */ } lobbySettingsScreen = null; }
      const lobbyMount = document.getElementById('lobbyScreen');
      if (lobbyMount) { lobbyMount.textContent = ''; lobbyMount.hidden = true; }
      const onlineMount = document.getElementById('onlineSheet');
      if (onlineMount) { onlineMount.textContent = ''; onlineMount.hidden = true; }
      const lobbyHeader = document.getElementById('shiftHeaderLobby');
      if (lobbyHeader) { lobbyHeader.textContent = ''; lobbyHeader.hidden = true; }
      hideDetachedTrips();
      window.__wtRenderShiftStrip = function () { if (mount) mount.hidden = true; };
      window.__wtRenderDetachedTrips = hideDetachedTrips;
      // Без v2-моста занятый самосвал добавляется старым путём: v2-функции нет.
      delete window.__wtAddTruckToShift;
      delete window.__wtCreateShiftV2;
      const button = document.getElementById('shiftManagementBtn');
      if (button) button.hidden = false;
      return null;
    }
    if (shiftUiBridge !== bridge) {
      if (shiftSelector) shiftSelector.destroy();
      shiftSelector = null;
      shiftManagement = null;
      shiftTransferUi = null;
      if (lobby) { try { lobby.destroy(); } catch (_) { /* уже снят */ } lobby = null; }
      if (presenceBeacon) { try { presenceBeacon.stop(); } catch (_) { /* уже остановлен */ } presenceBeacon = null; }
      if (onlineScreen) { try { onlineScreen.destroy(); } catch (_) { /* уже снят */ } onlineScreen = null; }
      if (lobbySettingsScreen) { try { lobbySettingsScreen.destroy(); } catch (_) { /* уже снят */ } lobbySettingsScreen = null; }
      shiftUiBridge = bridge;
    }
    if (!shiftSelector) {
      shiftSelector = WorkingTestShiftSelector.createShiftSelector({
        store: bridge.store, doc: document, mount, legacyState: state,
        onSwitch: function () { renderAll(); },
        select: function (id) { return window.shiftStripSelect(id); },
        lastActionAt: shiftActionAt,
        seenAt: shiftSeenAt,
        markSeen: markShiftSeen,
        offline: function () { return typeof navigator !== 'undefined' && navigator.onLine === false; },
        // Шестерёнка на своём чипе смены: админ — везде, остальные — только в
        // смене, которой ведут (решение владельца 01.12.2026). Смена может
        // быть закрыта — тогда управления нет, шестерёнки тоже.
        canManage: function (shiftId) {
          if (!currentUid) return false;
          if (currentUserRole === 'admin') return true;
          let rows = [];
          try { rows = bridge.store.visibleShifts(); } catch (_) { rows = []; }
          const row = (Array.isArray(rows) ? rows : []).find(item => item && item.shiftId === shiftId);
          if (!row) return false;
          const owner = row.ownerUid || row.startedByUid || row.openedByUid || '';
          const closing = row.closing === true || row.state === 'closing';
          return !!owner && owner === currentUid && !closing;
        },
        onManage: function (shiftId) {
          if (typeof window.shiftStripSelect === 'function') window.shiftStripSelect(shiftId);
          openLobbyRoute('online');
        }
      });
      shiftManagement = WorkingTestShiftManagement.createShiftManagement({
        transport: bridge.transport, store: bridge.store,
        // Права читаются на каждый вызов: хозяин смены получает расширение по
        // факту хозяйства и теряет его после передачи (решение 01.12.2026).
        rights: function () { return shiftRights(); },
        // Хозяин смены на клиенте определяется по uid: без него передача
        // смены была бы доступна только администратору.
        currentUser: function () {
          return {
            uid: typeof currentUid === 'string' ? currentUid : '',
            role: typeof currentUserRole === 'string' ? currentUserRole : '',
            displayName: typeof getUserName === 'function' ? getUserName() : ''
          };
        }
      });
      // Крупное подтверждение перевода и блок оставшихся рейсов — только на
      // живом v2-мосте (design §10.2).
      shiftTransferUi = typeof WorkingTestShiftTransferUi !== 'undefined'
        ? WorkingTestShiftTransferUi.createShiftTransferUi({
          store: bridge.store,
          transport: bridge.transport,
          doc: document,
          mount: document.getElementById('detachedTripsBlock'),
          confirm: function (title, message, opts) {
            return typeof window.showConfirmModal === 'function'
              ? window.showConfirmModal(title, message, opts)
              : Promise.resolve(false);
          },
          notify: function (message, isError) {
            if (isError) { if (typeof showError === 'function') showError(message); }
            else if (typeof showToastEl === 'function') showToastEl(message, false);
          },
          truckLabel: function (id) { return typeof truckName === 'function' ? truckName(id) : ''; },
          objectLabel: function (id) {
            const found = (state.objects || []).find(row => row.id === id);
            return found ? found.name : '';
          },
          describeError: function (result) {
            return shiftManagement ? shiftManagement.describe(result) : '';
          },
          online: function () { return typeof navigator === 'undefined' || navigator.onLine !== false; },
          rights: shiftRights,
          forceTransferAllowed: mayForceTransfer,
          onChange: function () {
            // Команда обновила контексты store, а линия рисуется из проекции.
            // Без этого шага карточки самосвалов ждали бы следующего опроса.
            try { bridge.store.projectActiveContextToLegacyState(state); } catch (_) { /* проекция не критична для отчёта */ }
            try { if (typeof offlineAdoptShiftProjection === 'function') offlineAdoptShiftProjection(); } catch (_) { /* основа не критична для показа */ }
            renderAll();
          }
        })
        : null;
      // Приветственный экран «Лобби» (50-lobby.js): открытые смены и заявки.
      // Создаётся один раз на живой v2-мост; данные приходят из того же
      // списка смен, что и полоса, поэтому второй источник правды не нужен.
      if (typeof WorkingTestLobby !== 'undefined' && !lobby) {
        let journal = null;
        try {
          if (typeof WorkingTestOfflineV2 !== 'undefined'
            && typeof WorkingTestOfflineV2.createOfflineJournalV2 === 'function'
            && typeof currentUid === 'string' && currentUid
            && typeof WORKSPACE_ID === 'string') {
            journal = WorkingTestOfflineV2.createOfflineJournalV2({
              uid: currentUid, workspaceId: WORKSPACE_ID, storage: window.localStorage
            });
          }
        } catch (_) { journal = null; }
        const lobbyUser = () => ({
          uid: typeof currentUid === 'string' ? currentUid : '',
          displayName: typeof getUserName === 'function'
            ? getUserName()
            : (typeof currentUserNickname === 'string' ? currentUserNickname : ''),
          role: typeof currentUserRole === 'string' ? currentUserRole : '',
          // Статус профиля: pending/disabled видят только запрет, а не лобби.
          status: typeof currentUserStatus === 'string' ? currentUserStatus : ''
        });
        const lobbyOwns = (row) => {
          const user = lobbyUser();
          if (user.role === 'admin' || user.role === 'senior_foreman') return true;
          if (!user.uid) return false;
          return row.ownerUid === user.uid || row.startedByUid === user.uid;
        };
        lobby = WorkingTestLobby.createLobby({
          doc: document,
          mount: document.getElementById('lobbyScreen'),
          headerMount: document.getElementById('shiftHeaderLobby'),
          returnMount: document.getElementById('lobbyReturnBtn'),
          onReturn: onLobbyReturn,
          transport: bridge.transport,
          journal: journal,
          currentUser: lobbyUser,
          // Права блока «Действия» — из общей матрицы, новых настроек нет.
          hasPermission: function (action) {
            return typeof hasPermission === 'function' && hasPermission(action) === true;
          },
          onStartShift: function () { return openLobbyRoute('start'); },
          onManageShifts: function () { return openLobbyRoute('manage'); },
          onRequests: function () { return openLobbyRoute('requests'); },
          // Чат ещё не сделан: пока права на чат в матрице нет, плитка-обещание
          // видна всем активным. Как только право появится — его отсутствие
          // скроет плитку (решение владельца 01.12.2026).
          canChat: function () {
            const role = typeof currentUserRole === 'string' ? currentUserRole : '';
            const cfg = (typeof permissionsConfig !== 'undefined' && permissionsConfig)
              ? permissionsConfig[role] : null;
            const actions = cfg && Array.isArray(cfg.actions) ? cfg.actions : [];
            const knowsChat = actions.some(function (action) {
              return String(action).indexOf('chat') === 0;
            });
            if (!knowsChat) return true;
            return typeof hasPermission === 'function' && hasPermission('chat') === true;
          },
          activeShiftId: function () {
            try { return bridge.store && typeof bridge.store.activeShiftId === 'function' ? bridge.store.activeShiftId() : null; }
            catch (_) { return null; }
          },
          confirm: function (title, message, opts) {
            return typeof window.showConfirmModal === 'function'
              ? window.showConfirmModal(title, message, opts)
              : Promise.resolve(false);
          },
          notify: function (message, isError) {
            if (isError) { if (typeof showError === 'function') showError(message); }
            else if (typeof showToastEl === 'function') showToastEl(message, false);
          },
          // Выход из лобби. Лобби спрашивает своим окном с точным текстом,
          // поэтому handleLogout получает confirmed: true и второго окна не
          // показывает. Другого пути выхода нет — только эта функция.
          onLogout: function () {
            return typeof handleLogout === 'function' ? handleLogout({ confirmed: true }) : false;
          },
          describeError: function (result) { return shiftManagement ? shiftManagement.describe(result) : ''; },
          online: function () { return typeof navigator === 'undefined' || navigator.onLine !== false; },
          hasTab: function (tab) { return typeof hasTabAccess === 'function' ? hasTabAccess(tab) : false; },
          // Меню гасит «Линию», пока лобби открыт и смены нет.
          onVisibility: function (visible) { updateLobbyNav(visible); },
          gamesEnabled: true,
          // Заявки читаются только по сменам, которыми человек управляет;
          // права на кнопки повторяют серверные правила (наблюдатель — админ).
          fetchIncoming: async function (rows) {
            if (!bridge.transport || typeof bridge.transport.readJoinRequests !== 'function') return [];
            const user = lobbyUser();
            const out = [];
            for (const row of Array.isArray(rows) ? rows : []) {
              if (!lobbyOwns(row) || !row.shiftId) continue;
              const list = await bridge.transport.readJoinRequests({ shiftId: row.shiftId });
              if (!list || list.ok !== true) continue;
              for (const item of list.items) {
                const targetRole = item.targetRole || item.role;
                const canDecide = user.role === 'admin'
                  || (targetRole !== 'viewer' && (user.role === 'senior_foreman'
                    || (user.uid && (row.ownerUid === user.uid || row.startedByUid === user.uid))));
                out.push(Object.assign({}, item, {
                  shiftId: row.shiftId,
                  shift: row,
                  shiftOwnerUid: row.ownerUid || row.startedByUid,
                  canDecide: canDecide
                }));
              }
            }
            return out;
          },
          onIncoming: function (row) {
            try { lobby.notifyRequest(row); } catch (_) { /* окно не критично */ }
            refreshOnlineRequests();
          },
          // Список заявок поменялся (пришла, одобрена, отклонена) — открытый
          // лист «Кто онлайн» обновляется сразу, а не по таймеру.
          onChanged: function () { refreshOnlineRequests(); },
          onOpenShift: function (row) {
            const shiftId = row && (row.shiftId || row.id);
            if (!shiftId) return;
            // Вход командой только что прошёл, а список смен ещё не обновился:
            // store считает смену чужой и не даёт её открыть. Сервер участие
            // уже подтвердил, поэтому отмечаем его локально — следующий список
            // с сервера это подтвердит.
            try {
              if (typeof bridge.store.canOpenShift === 'function'
                  && bridge.store.canOpenShift(shiftId) === false
                  && typeof bridge.store.markShiftOpen === 'function') {
                bridge.store.markShiftOpen(shiftId);
              }
            } catch (_) { /* отметка не критична: список догонит */ }
            if (typeof window.shiftStripSelect === 'function') window.shiftStripSelect(shiftId);
            else { try { bridge.store.selectShift(shiftId); } catch (_) { /* выбор не критичен */ } }
            try { lobby.dismiss(); } catch (_) { /* уже скрыт */ }
            try { renderAll(); } catch (_) { /* экран обновится тиком */ }
          },
          // Плитка ведёт прямо в свой экран (53-lobby-routes.js). Разделы-
          // вкладки сами уводят с лобби, окна открываются поверх него: закрыл
          // окно — снова видишь лобби, а не пустую «Линию».
          onSection: function (id) {
            return openLobbyRoute(id);
          },
          // «Кто онлайн» из лобби и из шапки смены открывает один и тот же
          // лист поверх экрана (51-online.js).
          onOnline: function () { return openLobbyRoute('online'); }
        });
        lobby.start();
        lobby.refresh();
      }
      // Права в текущей смене (решение владельца 01.12.2026): кто хозяин и что
      // он лично выдал мне. Читается один раз на смену и после каждой выдачи,
      // чтобы переключатели в листе онлайна и права в приложении не расходились.
      refreshShiftMemberSelfRights();
      // Экран «Кто сейчас онлайн» и heartbeat: данные только с сервера,
      // никаких собственных правил видимости. Heartbeat работает, пока
      // приложение открыто, а не только на этом экране.
      if (typeof WorkingTestOnline !== 'undefined' && !onlineScreen) {
        const presenceTransport = {
          readPresenceOverview: function () {
            return typeof bridge.transport.readPresenceOverview === 'function'
              ? bridge.transport.readPresenceOverview()
              : Promise.resolve({ ok: false, code: 'transport-unavailable' });
          },
          presenceHeartbeat: function () {
            return typeof bridge.transport.presenceHeartbeat === 'function'
              ? bridge.transport.presenceHeartbeat()
              : Promise.resolve({ ok: false, code: 'transport-unavailable' });
          },
          // Сменные права участников (решение владельца 01.12.2026): читает и
          // сохраняет только сервер, экран лишь показывает переключатели.
          readShiftMemberRights: function (input) {
            return typeof bridge.transport.readShiftMemberRights === 'function'
              ? bridge.transport.readShiftMemberRights(input)
              : Promise.resolve({ ok: false, code: 'transport-unavailable' });
          },
          saveShiftMemberRights: function (input) {
            return typeof bridge.transport.saveShiftMemberRights === 'function'
              ? bridge.transport.saveShiftMemberRights(input)
              : Promise.resolve({ ok: false, code: 'transport-unavailable' });
          }
        };
        onlineScreen = WorkingTestOnline.createOnlineScreen({
          doc: document,
          mount: document.getElementById('onlineSheet'),
          transport: presenceTransport,
          now: function () { return Date.now(); },
          // Заявки в мои смены — сверху листа (решение владельца 01.12.2026):
          // красная цифра на значке связи ведёт именно сюда, и решать заявку
          // можно здесь же, не уходя в лобби. Список и решения остаются у
          // лобби — второго источника и второго набора правил не появляется.
          requests: function () {
            const screen = currentLobby();
            if (!screen || typeof screen.state !== 'function') return [];
            try { return screen.state().incoming || []; } catch (_) { return []; }
          },
          onDecide: function (row, decision) {
            const screen = currentLobby();
            if (!screen) return Promise.resolve({ ok: false, code: 'lobby-unavailable' });
            if (decision === 'approve') return screen.approve(row);
            if (decision === 'reject-shift') return screen.reject(row, 'shift');
            return screen.reject(row, 'now');
          },
          // Число людей онлайн показывается прямо в значке связи в шапке.
          onCount: function (total) { setHeaderOnlineCount(total); },
          // Кто я сейчас: по этим данным экран решает, показывать ли хозяину
          // смены управление правами. Само право всё равно проверяет сервер.
          me: function () {
            return { uid: currentUid, role: currentUserRole, name: getUserName() };
          },
          onSaveRights: function (shiftId, uid, sets) {
            return presenceTransport.saveShiftMemberRights({
              shiftId: shiftId, uid: uid,
              grant: (sets && sets.grant) || [], deny: (sets && sets.deny) || []
            }).then(function (result) {
              // Свои права могли измениться и у меня самого — пересчитываем.
              if (result && result.ok === true) refreshShiftMemberSelfRights();
              return result;
            });
          },
          // Люди в смене (решение владельца 01.12.2026): добавить, убрать,
          // передать хозяйство. Подтверждения и команды — снаружи, экран только
          // показывает кнопки; окончательное право проверяет сервер.
          candidates: shiftPeopleCandidates,
          onAddMember: function (shiftId, uid) { return addShiftPerson(shiftId, uid); },
          onRemoveMember: function (shiftId, uid, person) { return removeShiftPerson(shiftId, uid, person); },
          onTransferOwner: function (shiftId, uid, person) { return transferShiftToPerson(shiftId, uid, person); },
          // «Диагностика» в листе «Кто сейчас онлайн» открывает окно с
          // подробностями соединения (решение владельца 01.12.2026).
          onDiagnostics: function () {
            if (typeof showSyncDiagnostics === 'function') showSyncDiagnostics();
          },
          online: function () { return typeof navigator === 'undefined' || navigator.onLine !== false; }
        });
        presenceBeacon = WorkingTestOnline.createPresenceBeacon({
          transport: presenceTransport,
          online: function () { return typeof navigator === 'undefined' || navigator.onLine !== false; }
        });
        presenceBeacon.start();
        // Живой счёт для значка связи: опрос идёт в фоне, пока приложение
        // открыто, а не только после нажатия на значок (замечание владельца
        // 01.12.2026). Открытый лист обновляет счёт сам, фон в это время молчит.
        onlineScreen.startWatch();
      }
      // Значок связи и «Кто онлайн» — одна кнопка в шапке. Нажатие открывает
      // лист «Кто сейчас онлайн»; если раздел недоступен, показываем
      // диагностику соединения.
      wireHeaderConnection();
      window.__wtRenderShiftStrip = function () { shiftSelector?.render(); };
      window.__wtRenderDetachedTrips = function () {
        if (shiftTransferUi) shiftTransferUi.render();
        else hideDetachedTrips();
      };
      // Открытие своей смены при уже открытой чужой. Старый маршрут start
      // разрешает одну смену на всё пространство и отвечает 409
      // shift-already-active, поэтому у мастера кнопка «Открыть смену» молчала
      // (замечание владельца 01.12.2026). v2 создаёт параллельную смену по
      // «объект + дата + тип» и сразу делает создателя участником, а понятный
      // текст отказа приходит вместе с результатом.
      window.__wtCreateShiftV2 = function (input) {
        if (!shiftManagement) return Promise.resolve({ ok: false, code: 'transport-unavailable', message: 'Смены ещё загружаются. Подождите немного и повторите.' });
        const settings = input || {};
        return shiftManagement.createShift({
          objectId: settings.objectId,
          workDate: settings.workDate,
          shiftType: settings.shiftType,
          cycleMinutes: settings.cycleMinutes
        }).then(function (result) {
          if (!result || result.ok !== true) {
            return Object.assign({ ok: false }, result || {}, {
              message: shiftManagement.describe(result) || 'Не удалось открыть смену. Попробуйте ещё раз.'
            });
          }
          const shift = result.result && result.result.shift ? result.result.shift : null;
          const shiftId = shift && shift.shiftId ? shift.shiftId : '';
          // Новый список смен с сервера, затем новая смена становится рабочей:
          // человек сразу видит свою линию, а не ждёт следующего опроса.
          return Promise.resolve(bridge.transport.listShifts({})).then(function (list) {
            if (list && list.ok === true && shiftId) {
              try {
                if (typeof bridge.store.markShiftOpen === 'function') bridge.store.markShiftOpen(shiftId);
                else bridge.store.selectShift(shiftId);
                if (typeof window.__wtRenderShiftStrip === 'function') window.__wtRenderShiftStrip();
              } catch (_) { /* выбор догонит следующий список */ }
            }
            return result;
          }, function () { return result; });
        }, function () {
          return { ok: false, code: 'transport-failed', message: 'Не удалось связаться с сервером. Проверьте связь и повторите.' };
        });
      };
      // Добавление самосвала на линию в режиме v2 идёт через v2-транспорт:
      // занятый самосвал получает предупреждение или крупный confirm перевода.
      // Сначала — правило входа: администратор в чужой смене не добавляет
      // машину молча, а получает окно «Войти в смену?» (решение владельца
      // 01.12.2026), иначе его правка была бы скрытой от участников.
      window.__wtAddTruckToShift = function (truckId) {
        if (!shiftTransferUi) return Promise.resolve({ ok: false, code: 'transport-unavailable' });
        const shiftId = (typeof window.__wtActiveShiftId === 'function' ? window.__wtActiveShiftId() : '')
          || (state.shift && state.shift.id) || '';
        return Promise.resolve(window.ensureShiftWriteAllowed(shiftId)).then(function (allowed) {
          if (!allowed) return { ok: false, code: 'shift-join-required', cancelled: true };
          return shiftTransferUi.addTruckToShift({ truckId: truckId });
        }).then(function (result) {
          if (!result.ok && result.code !== 'truck-assigned-to-other-shift' && !result.cancelled) {
            if (typeof showError === 'function') showError(result.message);
          }
          return result;
        });
      };
      // Кнопка листа управления имеет смысл только когда v2-мост поднят.
      const button = document.getElementById('shiftManagementBtn');
      if (button) button.hidden = false;
    }
    return { bridge, selector: shiftSelector, management: shiftManagement };
  }
  window.__wtRenderShiftStrip = function () {
    const ui = ensureShiftUi();
    if (ui) ui.selector.render();
  };
  window.shiftStripSelect = function (shiftId) {
    const ui = ensureShiftUi();
    if (!ui || !ui.selector.switchTo(shiftId)) return false;
    // Снимок выбранной смены читается сразу, а не через интервал опроса:
    // иначе после переключения экран ждал бы следующего тика.
    try { ui.bridge.handle?.wake?.(); } catch (_) { /* тик не критичен для выбора */ }
    return true;
  };
  // Админский экран «Приветственный экран» (этап 3): матрица разделов по
  // ролям. Чтение и сохранение — через транспорт v2. Пока мост не поднят,
  // экран честно показывает значения по умолчанию и не даёт сохранить.
  window.renderLobbySectionsAdmin = function () {
    const mount = document.getElementById('lobbySettingsRoot');
    if (!mount) return null;
    if (typeof WorkingTestLobbySettings === 'undefined') {
      mount.textContent = 'Настройка недоступна в этой версии приложения.';
      return null;
    }
    const bridge = shiftBridge();
    const transport = bridge && bridge.transport ? bridge.transport : null;
    if (lobbySettingsScreen && lobbySettingsTransport !== transport) {
      try { lobbySettingsScreen.destroy(); } catch (_) { /* уже снят */ }
      lobbySettingsScreen = null;
    }
    if (!lobbySettingsScreen) {
      lobbySettingsTransport = transport;
      lobbySettingsScreen = WorkingTestLobbySettings.createLobbySettings({
        doc: document,
        mount: mount,
        transport: transport,
        confirm: function (title, message, opts) {
          return typeof window.showConfirmModal === 'function'
            ? window.showConfirmModal(title, message, opts)
            : Promise.resolve(false);
        },
        notify: function (message, isError) {
          if (isError) { if (typeof showError === 'function') showError(message); }
          else if (typeof showToastEl === 'function') showToastEl(message, false);
        },
        onChange: function () {
          // Настройка меняет то, что видит роль до входа в смену: обновляем
          // лобби сразу, не дожидаясь следующего опроса списка смен.
          try { if (lobby) void lobby.refreshSections(); } catch (_) { /* обновится тиком */ }
        }
      });
    }
    void lobbySettingsScreen.load();
    return lobbySettingsScreen;
  };
  // Кнопка «← Лобби» поверх табеля (см. shell.html): табель занимает весь
  // экран, поэтому возврат из «Табеля прошлых смен» идёт своей кнопкой и
  // всегда ведёт в лобби, а не на «Линию».
  // Плитка лобби может открыть свой раздел и из плагина/теста: маршруты —
  // единственный вход в экраны приветственного экрана (53-lobby-routes.js).
  window.openLobbySection = function (id) { return openLobbyRoute(id); };
  // Возврат на приветственный экран по кнопке «← Лобби». Вызывается прямо из
  // разметки (shell.html), поэтому не зависит от того, успел ли модуль лобби
  // повесить свой обработчик: сначала гасим полноэкранные разделы, затем
  // показываем лобби.
  window.returnToLobby = function () {
    onLobbyReturn();
    const screen = currentLobby();
    if (screen) {
      try { screen.show(); screen.render(); } catch (_) { /* экран обновится тиком */ }
    }
    return true;
  };
  // Лист управления сменой: только реальные операции v2. Пока мост выключен,
  // лист честно говорит причину и не подменяет v2 командами старого клиента.
  window.openShiftManagement = function () {
    const modal = document.getElementById('shiftManagementModal');
    const body = document.getElementById('shiftManagementBody');
    const button = document.getElementById('shiftManagementBtn');
    const ui = ensureShiftUi();
    if (!modal || !body) return;
    modal.classList.add('open');
    if (button) button.hidden = false;
    body.textContent = '';
    if (!ui) {
      const note = document.createElement('p');
      note.className = 'shift-management-note';
      note.textContent = 'Управление сменами доступно после включения канала v2.';
      body.appendChild(note);
      return;
    }
    // Права могли измениться после загрузки UI: пересчитываем их на каждый вход.
    shiftManagement = WorkingTestShiftManagement.createShiftManagement({
      transport: ui.bridge.transport, store: ui.bridge.store, rights: shiftRights(),
      currentUser: function () {
        return {
          uid: typeof currentUid === 'string' ? currentUid : '',
          role: typeof currentUserRole === 'string' ? currentUserRole : '',
          displayName: typeof getUserName === 'function' ? getUserName() : ''
        };
      }
    });
    const management = shiftManagement;
    const store = ui.bridge.store;
    const status = document.createElement('p');
    status.className = 'shift-management-status';
    status.hidden = true;
    body.appendChild(status);
    const report = (result, successText) => {
      status.hidden = false;
      status.className = 'shift-management-status ' + (result && result.ok ? 'is-ok' : 'is-error');
      status.textContent = result && result.ok ? successText : management.describe(result);
    };
    const section = title => {
      const box = document.createElement('div');
      box.className = 'shift-management-section';
      const head = document.createElement('h4');
      head.textContent = title;
      box.appendChild(head);
      body.appendChild(box);
      return box;
    };
    const activeShiftId = store.activeShiftId ? store.activeShiftId() : null;
    const visibleRows = store.visibleShifts ? store.visibleShifts() : [];
    const activeRow = visibleRows.find(row => row.shiftId === activeShiftId) || null;
    // Жалоба №41 (04.12.2026): смена может зависнуть в «закрывается» и при этом
    // не быть выбранной — тогда кнопок закрытия не было вовсе. Если своей
    // активной смены нет, лист берёт закрывающуюся смену, которую человек
    // вправе закрыть (хозяин, старший прораб, администратор).
    const stuckRow = activeRow ? null : visibleRows.find(row => row
      && (row.state === 'closing' || row.closing === true)
      && management.canClose(row.shiftId)) || null;
    const targetShiftId = activeShiftId || (stuckRow ? stuckRow.shiftId : null);
    const targetRow = activeRow || stuckRow;

    // Создать смену: объект, дата и тип уходят в createShift без локальных подмен.
    const createBox = section('Создать смену');
    const objectSelect = document.createElement('select');
    objectSelect.className = 'form-control';
    const canManageObjects = typeof hasPermission === 'function' && hasPermission('manage_objects');
    for (const object of (state.objects || []).slice().sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
      const option = document.createElement('option');
      option.value = object.id;
      option.textContent = object.name;
      objectSelect.appendChild(option);
    }
    let newObjectInput = null;
    const newObjectOption = document.createElement('option');
    newObjectOption.value = '__new_object__';
    newObjectOption.textContent = '➕ Новый объект…';
    newObjectOption.hidden = !canManageObjects;
    if (canManageObjects) objectSelect.appendChild(newObjectOption);
    if (canManageObjects) {
      newObjectInput = document.createElement('input');
      newObjectInput.type = 'text';
      newObjectInput.className = 'form-control';
      newObjectInput.placeholder = 'Название нового объекта';
      newObjectInput.hidden = true;
      objectSelect.addEventListener('change', () => { newObjectInput.hidden = objectSelect.value !== '__new_object__'; });
    }
    const dateInput = document.createElement('input');
    dateInput.type = 'date';
    dateInput.className = 'form-control';
    const today = new Date();
    dateInput.value = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
    const typeSelect = document.createElement('select');
    typeSelect.className = 'form-control';
    for (const [value, label] of [['day', 'День'], ['night', 'Ночь']]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      typeSelect.appendChild(option);
    }
    const createButton = document.createElement('button');
    createButton.className = 'btn btn-quick';
    createButton.textContent = 'Создать смену';
    createButton.disabled = !management.canCreate();
    createButton.addEventListener('click', async () => {
      createButton.disabled = true;
      try {
        // Новый объект создаётся до смены: если нужного объекта нет в списке,
        // раньше приходилось уходить в базу и возвращаться — при уже открытых
        // сменах это единственный путь, и его не было.
        let objectId = objectSelect.value;
        if (objectId === '__new_object__') {
          const name = String(newObjectInput && newObjectInput.value || '').trim();
          if (!name) { report({ ok: false, code: 'invalid-object-name' }, ''); return; }
          let created;
          try {
            created = await nasSaveRecord('object', '', { name }, 0);
          } catch (error) {
            report({ ok: false, code: 'object-create-failed' }, '');
            if (typeof showError === 'function') showError(error && error.message ? error.message : 'Не удалось создать объект');
            return;
          }
          const createdId = created && created.result && created.result.id;
          if (!createdId) { report({ ok: false, code: 'object-create-failed' }, ''); return; }
          const option = document.createElement('option');
          option.value = createdId;
          option.textContent = name;
          objectSelect.appendChild(option);
          objectSelect.value = createdId;
          if (newObjectInput) { newObjectInput.value = ''; newObjectInput.hidden = true; }
          objectId = createdId;
        }
        const result = await management.createShift({
          objectId, workDate: dateInput.value, shiftType: typeSelect.value,
          // `cycleMinutes` is a required field of the documented creation body
          // (§5.2). Without it the server refuses every creation as
          // `invalid-command`, so the sheet passes the configured cycle. The
          // server accepts only a safe integer in 15…10080
          // (requireCycleMinutes), so a fractional value from old settings or a
          // hand-edited localStorage must be rounded before it reaches the body.
          cycleMinutes: Math.min(10080, Math.max(15, Math.round(Number(settings.cycleMinutes) || 15)))
        });
        report(result, 'Смена создана');
        if (result.ok) renderAll();
      } finally {
        createButton.disabled = !management.canCreate();
      }
    });
    createBox.appendChild(objectSelect);
    if (newObjectInput) createBox.appendChild(newObjectInput);
    createBox.appendChild(dateInput);
    createBox.appendChild(typeSelect);
    createBox.appendChild(createButton);

    // Участники выбранной смены: список и точные add/remove с CAS из контекста.
    const membersBox = section('Участники' + (activeRow && activeRow.objectName ? ' · ' + activeRow.objectName : ''));
    const context = activeShiftId && store.context ? store.context(activeShiftId) : null;
    const members = context && context.snapshot && Array.isArray(context.snapshot.members) ? context.snapshot.members : [];
    if (!activeShiftId) {
      const empty = document.createElement('p');
      empty.className = 'shift-management-note';
      empty.textContent = 'Смена не выбрана.';
      membersBox.appendChild(empty);
    } else if (!members.length) {
      const empty = document.createElement('p');
      empty.className = 'shift-management-note';
      empty.textContent = 'Участники ещё не загружены или смена без участников.';
      membersBox.appendChild(empty);
    }
    const userName = uid => {
      const user = (state.users || []).find(item => item.id === uid);
      return user ? (user.nickname || sanitizeName(user.email) || uid) : uid;
    };
    // Критические действия листа подтверждаются крупным окном с точным
    // текстом из дизайна (правила интерфейса 30.11.2026). Без окна действие
    // не выполняется: молча ничего не убираем и не закрываем.
    const confirmAction = (title, message, confirmLabel, cancelLabel, variant) => {
      if (typeof window.showConfirmModal !== 'function') return Promise.resolve(false);
      const danger = variant !== 'primary';
      return window.showConfirmModal(title, message, {
        confirmLabel, cancelLabel, variant: danger ? 'danger' : 'primary', icon: danger ? '⚠️' : '❓',
        focus: 'cancel', enterConfirms: false
      });
    };
    const nameOfRow = row => row && row.objectName
      ? row.objectName + (row.shiftType === 'night' ? ', Ночь' : row.shiftType === 'day' ? ', День' : '')
      : 'эта смена';
    const activeShiftName = nameOfRow(activeRow);
    const targetShiftName = nameOfRow(targetRow);
    for (const member of members) {
      const row = document.createElement('div');
      row.className = 'shift-management-member';
      const label = document.createElement('span');
      label.textContent = userName(member.uid);
      const remove = document.createElement('button');
      remove.className = 'btn btn-small btn-danger';
      remove.textContent = 'Убрать';
      remove.disabled = !management.canManageMembers();
      remove.addEventListener('click', async () => {
        const ok = await confirmAction(
          'Убрать участника',
          'Убрать ' + userName(member.uid) + ' из смены «' + activeShiftName + '»? Он вернётся на приветственный экран.',
          'Убрать',
          'Отмена'
        );
        if (!ok) return;
        remove.disabled = true;
        try {
          const result = await management.removeMember({ shiftId: activeShiftId, uid: member.uid });
          report(result, 'Участник убран');
          if (result.ok) openShiftManagement();
        } finally {
          remove.disabled = !management.canManageMembers();
        }
      });
      row.appendChild(label);
      row.appendChild(remove);
      membersBox.appendChild(row);
    }
    if (activeShiftId) {
      const candidates = (state.users || [])
        .filter(user => user.status !== 'pending' && !members.some(member => member.uid === user.id))
        .sort((a, b) => userName(a.id).localeCompare(userName(b.id)));
      const addSelect = document.createElement('select');
      addSelect.className = 'form-control';
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = 'Добавить участника…';
      addSelect.appendChild(placeholder);
      for (const user of candidates) {
        const option = document.createElement('option');
        option.value = user.id;
        option.textContent = userName(user.id);
        addSelect.appendChild(option);
      }
      const addButton = document.createElement('button');
      addButton.className = 'btn btn-secondary';
      addButton.textContent = 'Добавить';
      addButton.disabled = !management.canManageMembers();
      addButton.addEventListener('click', async () => {
        if (!addSelect.value) { report({ code: 'invalid-uid' }, ''); return; }
        addButton.disabled = true;
        try {
          const result = await management.addMember({ shiftId: activeShiftId, uid: addSelect.value });
          report(result, 'Участник добавлен');
          if (result.ok) openShiftManagement();
        } finally {
          addButton.disabled = !management.canManageMembers();
        }
      });
      membersBox.appendChild(addSelect);
      membersBox.appendChild(addButton);
    }

    // Передача смены: видна только текущему хозяину и администратору.
    // Сначала выбор участника (кроме хозяина), затем крупное подтверждение с
    // точным текстом дизайна. Без подтверждения команда не уходит.
    const ownerOfRow = (row, context) => {
      if (row && typeof row.ownerUid === 'string' && row.ownerUid) return row.ownerUid;
      if (row && typeof row.startedByUid === 'string' && row.startedByUid) return row.startedByUid;
      const snapshotShift = context && context.snapshot && context.snapshot.shift;
      if (snapshotShift && typeof snapshotShift.ownerUid === 'string' && snapshotShift.ownerUid) return snapshotShift.ownerUid;
      if (snapshotShift && typeof snapshotShift.startedByUid === 'string' && snapshotShift.startedByUid) return snapshotShift.startedByUid;
      return '';
    };
    const currentOwnerUid = ownerOfRow(activeRow, context);
    // Строка смены может прийти из списка или из снимка контекста: для текста
    // окна нужны объект и тип, поэтому берём любую доступную.
    const snapshotShift = context && context.snapshot && context.snapshot.shift;
    const transferRow = activeRow || snapshotShift
      ? Object.assign({}, snapshotShift || {}, activeRow || {})
      : null;
    const transferShift = activeShiftId && transferRow && management.canTransferOwner(transferRow) ? transferRow : null;
    if (transferShift) {
      const transferBox = section('Передать смену');
      const transferNote = document.createElement('p');
      transferNote.className = 'shift-management-note';
      transferNote.textContent = 'Вы останетесь участником, новый хозяин будет одобрять заявки.';
      transferBox.appendChild(transferNote);
      const candidates = members.filter(member => member && member.uid && !member.removedAt && member.uid !== currentOwnerUid);
      if (!candidates.length) {
        const empty = document.createElement('p');
        empty.className = 'shift-management-note';
        empty.textContent = 'В смене нет других участников, передавать некому.';
        transferBox.appendChild(empty);
      } else {
        const targetSelect = document.createElement('select');
        targetSelect.className = 'form-control';
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = 'Кому передать смену…';
        targetSelect.appendChild(placeholder);
        for (const member of candidates) {
          const option = document.createElement('option');
          option.value = member.uid;
          option.textContent = userName(member.uid);
          targetSelect.appendChild(option);
        }
        const transferButton = document.createElement('button');
        transferButton.className = 'btn btn-quick';
        transferButton.textContent = 'Передать смену';
        transferButton.disabled = false;
        transferButton.addEventListener('click', async () => {
          const uid = targetSelect.value;
          if (!uid) { report({ code: 'invalid-owner-target' }, ''); return; }
          const name = userName(uid);
          const message = typeof WorkingTestLobby !== 'undefined'
            && typeof WorkingTestLobby.transferQuestion === 'function'
            ? WorkingTestLobby.transferQuestion(transferShift, name)
            : 'Передать смену «' + activeShiftName + '» ' + name + '? Он станет хозяином и будет одобрять заявки. Вы останетесь участником.';
          const ok = await confirmAction('Передать смену', message, 'Передать', 'Отмена', 'primary');
          if (!ok) return;
          transferButton.disabled = true;
          try {
            const result = await management.transferOwner({ shiftId: activeShiftId, uid: uid });
            report(result, 'Смена передана');
            if (result.ok) {
              // Новый хозяин сразу виден в шапке и карточке: стор обновлён
              // самой командой, осталось перерисовать полосу и лобби.
              try { window.__wtRenderShiftStrip?.(); } catch (_) { /* обновится тиком */ }
              try { if (lobby) lobby.refresh(); } catch (_) { /* обновится тиком */ }
              openShiftManagement();
            }
          } finally {
            transferButton.disabled = false;
          }
        });
        transferBox.appendChild(targetSelect);
        transferBox.appendChild(transferButton);
      }
    }

    // Смена уже закрывается: закрывать её второй раз нечего, зато её можно
    // вернуть в работу. Права те же, что у закрытия (хозяин, старший прораб,
    // администратор) — их и проверяет management.canClose(shiftId).
    const closingNow = !!targetShiftId && [targetRow, snapshotShift].some(row => row
      && typeof row === 'object'
      && (row.state === 'closing' || row.closing === true));
    if (closingNow) {
      const cancelBox = section('Закрытие смены');
      const cancelNote = document.createElement('p');
      cancelNote.className = 'shift-management-note';
      cancelNote.textContent = 'Смена закрывается: новые участники не принимаются, архив ещё не опубликован.';
      cancelBox.appendChild(cancelNote);
      // Закрытие, начатое прежним способом, доводится той же кнопкой линии:
      // второй реализации закрытия не появляется (дефект 01.12.2026 — смена
      // висела в closing, и закрыть её было нечем).
      const finishButton = document.createElement('button');
      finishButton.className = 'btn btn-danger';
      finishButton.textContent = 'Завершить закрытие';
      finishButton.disabled = !management.canClose(targetShiftId);
      finishButton.addEventListener('click', function () {
        closeShiftManagement();
        if (typeof window.closeShift === 'function') window.closeShift();
      });
      cancelBox.appendChild(finishButton);
      const cancelButton = document.createElement('button');
      cancelButton.className = 'btn btn-secondary';
      cancelButton.textContent = 'Отменить закрытие';
      cancelButton.disabled = !management.canClose(targetShiftId);
      cancelButton.addEventListener('click', async () => {
        const ok = await confirmAction(
          'Отменить закрытие',
          'Отменить закрытие смены «' + targetShiftName + '»? Смена снова станет рабочей, участники смогут присоединяться.',
          'Отменить закрытие',
          'Оставить как есть',
          'primary'
        );
        if (!ok) return;
        cancelButton.disabled = true;
        try {
          const result = await management.cancelClose({ shiftId: targetShiftId });
          report(result, 'Закрытие отменено');
          if (result.ok) {
            // Смена снова рабочая: обновляем полосу, лобби и сам лист, чтобы
            // человек увидел актуальное состояние, а не прежнюю пометку.
            try { window.__wtRenderShiftStrip?.(); } catch (_) { /* обновится тиком */ }
            try { if (lobby) lobby.refresh(); } catch (_) { /* обновится тиком */ }
            renderAll();
            openShiftManagement();
          }
        } finally {
          cancelButton.disabled = !management.canClose(targetShiftId);
        }
      });
      cancelBox.appendChild(cancelButton);
      return;
    }

    // Закрыть смену: материал и объём заполняются, только если в смене есть рейсы.
    const closeBox = section('Закрыть смену');
    const materialInput = document.createElement('input');
    materialInput.type = 'text';
    materialInput.className = 'form-control';
    materialInput.placeholder = 'Материал (если в смене есть рейсы)';
    const volumeInput = document.createElement('input');
    volumeInput.type = 'number';
    volumeInput.min = '0';
    volumeInput.step = '0.1';
    volumeInput.className = 'form-control';
    volumeInput.placeholder = 'Объём материала, м³';
    const closeButton = document.createElement('button');
    closeButton.className = 'btn btn-danger';
    closeButton.textContent = 'Закрыть смену';
    closeButton.disabled = !targetShiftId || !management.canClose(targetShiftId);
    closeButton.addEventListener('click', async () => {
      if (!targetShiftId) return;
      const ok = await confirmAction(
        'Закрыть смену',
        'Закрыть смену «' + targetShiftName + '»? Данные уйдут в архив, участники вернутся на приветственный экран.',
        'Закрыть',
        'Отмена'
      );
      if (!ok) return;
      closeButton.disabled = true;
      try {
        const result = await management.closeShift({
          shiftId: targetShiftId,
          materialId: materialInput.value.trim() || undefined,
          volume: volumeInput.value === '' ? undefined : Number(volumeInput.value)
        });
        report(result, 'Смена закрыта');
        if (result.ok) { renderAll(); closeShiftManagement(); }
      } finally {
        closeButton.disabled = !targetShiftId || !management.canClose(targetShiftId);
      }
    });
    closeBox.appendChild(materialInput);
    closeBox.appendChild(volumeInput);
    closeBox.appendChild(closeButton);
  };
  window.closeShiftManagement = function () {
    const modal = document.getElementById('shiftManagementModal');
    if (modal) modal.classList.remove('open');
  };
  // Explicit-просмотр архивной ревизии: без сети и без v1-подмен. Меняется
  // только выбранная ревизия в модалке архива, default pointer остаётся прежним.
  window.openArchiveRevision = function (revision) {
    return typeof openArchiveRevisionView === 'function' ? openArchiveRevisionView(revision) : false;
  };
  window.closeArchiveRevision = function () {
    return typeof closeArchiveRevisionView === 'function' ? closeArchiveRevisionView() : false;
  };
  window.addEventListener('samosval-working-test-shifts', function () {
    // Шапка показывает «Сменить смену»/«Кто онлайн» и счётчик заявок только
    // при активной смене: после входа в смену и после выхода из неё её нужно
    // перерисовать, иначе значки остаются от прежнего состояния. Делаем это
    // до проверки полосы смен: она может быть ещё не готова, а шапка есть.
    const screen = currentLobby();
    if (screen && typeof screen.renderHeader === 'function') {
      try { screen.renderHeader(); } catch (_) { /* шапка обновится тиком */ }
    }
    const ui = ensureShiftUi();
    if (!ui) return;
    ui.selector.render();
    // Список смен меняется — блок оставшихся рейсов тоже пересобирается.
    window.__wtRenderDetachedTrips?.();
    // Первый список (или смена активной смены) проецируется в старую линию:
    // без этого экран остаётся «Смена не начата», хотя выбранная смена уже
    // есть в полосе, а у прораба с одной сменой полосы нет вовсе.
    const active = ui.selector.activeShiftId();
    const current = state.shift && (state.shift.shiftId || state.shift.id);
    if (active && active !== current) ui.selector.switchTo(active);
  });
  window.addEventListener('samosval-working-test-shift-snapshot', function (event) {
    const ui = ensureShiftUi();
    if (!ui) return;
    ui.selector.refreshBadges();
    // Снимок выбранной смены — это её рейсы и статусы машин. Первый снимок
    // почти всегда приходит уже ПОСЛЕ выбора смены (список виден раньше), и
    // без перерисовки линия оставалась пустой: карточки не появлялись, пока
    // пользователь не переключит смену вручную.
    const detail = event && event.detail;
    if (!detail || detail.applied !== true) return;
    if (detail.shiftId !== ui.selector.activeShiftId()) return;
    // П.17: «Сводка» (журнал рейсов и лист) обновляется результатом операции,
    // а не только возвратом на вкладку. Подпись ниже описывает всё, что
    // рисует renderReport для выбранной смены, поэтому повтор того же снимка
    // (опрос каждые 4 секунды) ничего не перерисовывает.
    function reportViewSignature() {
      const row = (l) => [l.id, l.truckId, l.truckName, l.volume, l.isGAI ? 1 : 0,
        l.timeStr, l.comment || '', l.createdBy || '', l.createdByEmail || '',
        l.timestamp || 0, l.offlinePending ? 1 : 0];
      const shift = state.shift || {};
      const statuses = Object.keys(state.truckStatus || {}).sort().map((id) => {
        const st = state.truckStatus[id] || {};
        return [id, st.onLine ? 1 : 0, st.noReturn ? 1 : 0, String(st.ttnStatus),
          st.ttnLogId || '', st.arriveStatus || '', st.arriveBy || ''];
      });
      const trucks = (state.trucks || []).map((t) => [t.id, t.brand || '', t.number || '', t.defaultVol || 0, t.isGAI ? 1 : 0]);
      const pending = (typeof offlinePendingOps === 'function' ? (offlinePendingOps() || []) : [])
        .map((op) => [op.id, op.type, op.shiftId, op.truckId, op.volume || 0]);
      const restored = (state.restoredShifts || []).map((r) => [r.shift && r.shift.id, (r.logs || []).map(row)]);
      return JSON.stringify([shift.shiftId || shift.id || '', shift.objectId || '',
        shift.objectName || '', shift.startDate || '', (state.logs || []).map(row),
        statuses, trucks, pending, restored]);
    }
    // Что именно нарисовано в «Сводке», запоминаем ДО проекции: после неё
    // сравниваем и перерисовываем журнал, только если показанные данные
    // действительно изменились.
    const reportSigBefore = reportViewSignature();
    ui.bridge.store.projectActiveContextToLegacyState(state);
    // Основа офлайн-проекции := этот снимок. Без этого следующая перерисовка
    // начинала бы с пустой основы (карточки на миг исчезали) или с данных
    // прежней смены.
    try { if (typeof offlineAdoptShiftProjection === 'function') offlineAdoptShiftProjection(); } catch (_) { /* основа не критична для показа */ }
    // Перерисовывается только то, что зависит от проекции: карточки линии и
    // сводка шапки. Полный renderAll на каждый снимок гонял бы все вкладки
    // каждые 4 секунды, а renderLine сам пропускает неизменные данные.
    renderHeaderStats();
    scheduleRenderLine();
    // П.17: результат удаления/правки рейса приходит применённым снимком.
    // Без этой перерисовки журнал («Сводка», «Лист») оставался с прежними
    // 12 м³ и кнопками удалённого рейса до ручного переключения вкладки.
    // Рисуем ровно один раз и только при изменении показанных данных.
    if (typeof renderReport === 'function' && reportViewSignature() !== reportSigBefore) {
      renderReport();
    }
    // Снимок приносит и detached-рейсы выбранной смены: обновляем блок.
    window.__wtRenderDetachedTrips?.();
  });

  // Пункт 19, круг 2 ревью: если роль сняли, пока грузилась админка, вкладка
  // закрывалась, но человек оставался на пустом экране (ни одной активной
  // вкладки и ни одной активной кнопки меню). Запоминаем раздел, который был
  // открыт до нажатия, и возвращаем его; если запомнить нечего — «Линию».
  let adminPrevTab = null;
  function rememberTabBeforeAdmin() {
    // Повторное нажатие по «Админ», пока группа ещё грузится, не должно
    // затирать запомненный раздел самой админкой: возвращать было бы нечего.
    if (adminPrevTab) return;
    const active = document.querySelector('.tab-content.active');
    if (!active || active.id === 'tab-admin') return;
    adminPrevTab = {
      name: active.id.indexOf('tab-') === 0 ? active.id.slice(4) : '',
      nav: document.querySelector('.nav-btn.active')
    };
  }
  // Разрешён ли раздел для возврата: те же правила, что у switchTab, но без
  // сообщений. Круг 3 ревью: после снятия роли нельзя возвращать «Базу»,
  // «Аналитику» или архив, которых у новой роли нет, — человек увидел бы
  // запрещённые данные. Пока права не подтверждены, открыта только «Линия».
  function canRestoreTab(name) {
    if (!name || name === 'admin') return false;
    if (!document.getElementById('tab-' + name)) return false;
    if (name === 'line') return true; // базовый экран, как в switchTab
    if (!permissionsLoaded) return false;
    if (name.startsWith('plugin-')) return true; // плагины вне матрицы прав
    const screen = currentLobby();
    const allowedByLobby = !!(screen && typeof screen.allowsTab === 'function'
      && screen.allowsTab(name));
    return (typeof hasTabAccess === 'function' && hasTabAccess(name)) || allowedByLobby;
  }
  function restoreTabAfterAdminDenied() {
    const prev = adminPrevTab; adminPrevTab = null;
    let name = prev && prev.name;
    if (!canRestoreTab(name)) name = 'line';
    document.querySelectorAll('.tab-content').forEach(e => e.classList.remove('active'));
    document.querySelectorAll('.nav-btn').forEach(e => e.classList.remove('active'));
    const tab = document.getElementById('tab-' + name); if (tab) tab.classList.add('active');
    const nav = prev && prev.nav && prev.name === name && document.contains(prev.nav)
      ? prev.nav : document.getElementById('nav-' + name);
    if (nav) { nav.classList.add('active'); revealNavButton(nav); }
    else updateNavScrollHint();
    // Сохранённый раздел тоже возвращаем: иначе обновление страницы снова
    // пыталось бы открыть запрещённую админку.
    try { if (window.WorkingTestLastTab) window.WorkingTestLastTab.saveTab(window.localStorage, name); } catch (error) { /* не критично */ }
    window.scrollTo(0, 0);
  }
  // ===== Нижнее меню: указатель прокрутки и видимость выбранной вкладки =====
  // Указатель #navScrollHint живёт в правом жёлобе вне #bottomNav, поэтому не
  // перекрывает кнопки и не растягивает прокрутку меню или страницы. Жёлоб
  // включается только при настоящем переполнении: если кнопки помещаются в
  // полную ширину, меню занимает её целиком и остаётся без стрелки.
  let navLastSignature = '';
  let navRevealPending = false;
  let navWasHidden = false;

  function navBar() { return document.getElementById('bottomNav'); }

  function navBarVisible(nav) {
    if (!nav || !nav.isConnected) return false;
    const cs = getComputedStyle(nav);
    return cs.display !== 'none' && cs.visibility !== 'hidden'
      && nav.clientWidth > 0 && nav.clientHeight > 0;
  }

  function navButtonVisible(btn) {
    if (!btn || !btn.isConnected) return false;
    if (btn.classList.contains('perm-blocked') || btn.classList.contains('hidden') || btn.hidden) return false;
    const cs = getComputedStyle(btn);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    const rect = btn.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function setNavHintShown(hint, show) {
    if (!hint) return;
    if (hint.hidden === show) hint.hidden = !show;
    if (hint.classList.contains('is-on') !== show) hint.classList.toggle('is-on', show);
    const aria = show ? 'false' : 'true';
    if (hint.getAttribute('aria-hidden') !== aria) hint.setAttribute('aria-hidden', aria);
    const tab = show ? 0 : -1;
    if (hint.tabIndex !== tab) hint.tabIndex = tab;
  }

  function setNavGutter(nav, on) {
    if (nav.classList.contains('nav-hint-on') !== on) nav.classList.toggle('nav-hint-on', on);
  }

  function updateNavScrollHint() {
    const nav = navBar();
    const hint = document.getElementById('navScrollHint');
    if (!nav || !hint) return;
    // Пока полоса скрыта (вход, ожидание, блокировка, клавиатура, hidden),
    // стрелка тоже скрыта полностью: не видна, вне Tab, без нажатия.
    if (!navBarVisible(nav)) {
      setNavHintShown(hint, false);
      setNavGutter(nav, false);
      return;
    }
    let gutter = nav.classList.contains('nav-hint-on');
    if (!gutter) {
      if (nav.scrollWidth > nav.clientWidth + 1) {
        setNavGutter(nav, true);
        gutter = true;
      }
    } else {
      // С жёлобом полоса уже, поэтому проверяем, поместились бы кнопки в
      // полную ширину без него: тогда жёлоб и стрелка не нужны.
      const fullWidth = Math.max(nav.getBoundingClientRect().left
        + document.documentElement.clientWidth, nav.clientWidth);
      if (nav.scrollWidth <= fullWidth + 1) {
        setNavGutter(nav, false);
        gutter = false;
      }
    }
    const overflow = nav.scrollWidth > nav.clientWidth + 1;
    const hiddenRight = overflow && nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 1;
    setNavHintShown(hint, gutter && hiddenRight);
  }

  function navSignature(nav) {
    const btns = Array.from(nav.querySelectorAll('.nav-btn'));
    return nav.clientWidth + '|' + btns.map(b => (navButtonVisible(b) ? '' : '-') + b.id).join(',');
  }

  function revealNavButton(btn) {
    const nav = navBar();
    if (!nav || !btn) return false;
    if (!navBarVisible(nav) || !navButtonVisible(btn)) {
      navRevealPending = true;
      return false;
    }
    const nr = nav.getBoundingClientRect();
    const bandLeft = nr.left;
    const bandRight = nr.left + nav.clientWidth;
    const br = btn.getBoundingClientRect();
    let delta = 0;
    if (br.left < bandLeft - 0.5) delta = br.left - bandLeft;
    else if (br.right > bandRight + 0.5) delta = br.right - bandRight;
    if (Math.abs(delta) > 0.5) {
      const max = Math.max(0, nav.scrollWidth - nav.clientWidth);
      nav.scrollLeft = Math.max(0, Math.min(max, nav.scrollLeft + delta));
    }
    navRevealPending = false;
    updateNavScrollHint();
    return true;
  }

  function syncNavLayout(forceReveal) {
    const nav = navBar();
    if (!nav) return;
    if (!navBarVisible(nav)) {
      navWasHidden = true;
      updateNavScrollHint();
      return;
    }
    if (navWasHidden) { navWasHidden = false; forceReveal = true; navLastSignature = ''; }
    updateNavScrollHint();
    const sig = navSignature(nav);
    if (forceReveal || navRevealPending || sig !== navLastSignature) {
      navLastSignature = sig;
      const active = nav.querySelector('.nav-btn.active');
      if (active && navButtonVisible(active)) revealNavButton(active);
      else updateNavScrollHint();
    }
  }

  window.__wtNavOrderChanged = function () {
    navLastSignature = '';
    syncNavLayout(true);
  };

  function initNavMenuUi() {
    const nav = navBar();
    const hint = document.getElementById('navScrollHint');
    if (nav && !nav.__wtNavScrollWired) {
      nav.__wtNavScrollWired = true;
      nav.addEventListener('scroll', updateNavScrollHint, { passive: true });
    }
    if (hint && !hint.__wtNavHintWired) {
      hint.__wtNavHintWired = true;
      hint.addEventListener('wheel', function (event) {
        const bar = navBar();
        if (!bar) return;
        const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
        if (!delta) return;
        event.preventDefault();
        bar.scrollLeft += delta;
      }, { passive: false });
      let gesture = null;
      hint.addEventListener('click', function () {
        if (hint.__wtNavSwiped) { hint.__wtNavSwiped = false; return; }
        const bar = navBar();
        if (!bar) return;
        bar.scrollLeft += Math.max(54, Math.round(bar.clientWidth * 0.5));
      });
      hint.addEventListener('pointerdown', function (event) {
        const bar = navBar();
        if (!bar) return;
        gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, scroll: bar.scrollLeft, moved: false };
        try { hint.setPointerCapture(event.pointerId); } catch (_) { /* не критично */ }
      });
      hint.addEventListener('pointermove', function (event) {
        if (!gesture || event.pointerId !== gesture.id) return;
        const dx = event.clientX - gesture.x;
        const dy = event.clientY - gesture.y;
        if (Math.abs(dx) > 6 && Math.abs(dx) >= Math.abs(dy)) {
          gesture.moved = true;
          const bar = navBar();
          if (bar) bar.scrollLeft = gesture.scroll - dx;
        }
      });
      const endGesture = function (event) {
        if (!gesture || (event && event.pointerId !== gesture.id)) return;
        const moved = gesture.moved;
        gesture = null;
        if (moved) {
          hint.__wtNavSwiped = true;
          setTimeout(function () { hint.__wtNavSwiped = false; }, 450);
        }
      };
      hint.addEventListener('pointerup', endGesture);
      hint.addEventListener('pointercancel', endGesture);
      hint.addEventListener('lostpointercapture', endGesture);
    }
    if (nav && typeof MutationObserver !== 'undefined' && !nav.__wtNavObs) {
      nav.__wtNavObs = new MutationObserver(function () { syncNavLayout(false); });
      nav.__wtNavObs.observe(nav, {
        childList: true, subtree: true, attributes: true,
        attributeFilter: ['style', 'class', 'hidden']
      });
    }
    if (nav && typeof ResizeObserver !== 'undefined' && !nav.__wtNavResizeObs) {
      nav.__wtNavResizeObs = new ResizeObserver(function () { syncNavLayout(false); });
      nav.__wtNavResizeObs.observe(nav);
    }
    if (document.body && typeof MutationObserver !== 'undefined' && !document.body.__wtNavBodyObs) {
      document.body.__wtNavBodyObs = new MutationObserver(function () { syncNavLayout(false); });
      document.body.__wtNavBodyObs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }
    syncNavLayout(false);
  }

  // Отказ приходит из двух мест (switchTab и switchAdminTab, 05-authentication.js):
  // закрываем админку и показываем сообщение один раз, пока она открыта.
  function denyAdminAccess() {
    const tab = document.getElementById('tab-admin');
    if (!tab || !tab.classList.contains('active')) {
      // Человек уже ушёл с админки, пока грузились права. Не возвращаем его
      // назад, но и не оставляем запомненный раздел: иначе следующий отказ
      // вернул бы давно покинутый экран.
      adminPrevTab = null;
      return;
    }
    restoreTabAfterAdminDenied();
    showError('Только админ');
  }
  window.__wtDenyAdminAccess = denyAdminAccess;

  function switchTab(name, btn) {
    if (name === 'admin' && !canAdmin()) { showError('Только админ'); return; }
    // Пункт 19: админский раздел (жалобы и лента) грузится при открытии, а не
    // на старте. Значок новых жалоб работает отдельным узким счётчиком
    // (shell.html, window.__wtAdminBadge), поэтому группа поднимается здесь —
    // ровно при открытии защищённой вкладки. После загрузки права проверяются
    // ещё раз: за время запроса роль могли сменить.
    if (name === 'admin' && window.__wtLazy) {
      rememberTabBeforeAdmin();
      window.__wtLazy.load('admin').then(function () {
        // Успешная загрузка закрывает «сеанс» запоминания: раздел открылся,
        // возвращать ничего не нужно. Иначе запомненный раздел переживёт
        // успех и следующий отказ (после снятия роли) вернёт давний экран.
        if (canAdmin()) { adminPrevTab = null; return; }
        denyAdminAccess();
      }, function () {
        // Отказ загрузки раньше был молчаливым, и раздел оставался пустым.
        // Возвращаем прежний раздел и говорим причину: сообщение не должно
        // остаться на скрытом экране. Повторное нажатие вкладки пробует снова —
        // загрузчик держит состояние failed и берёт только незагруженный остаток.
        // Круг 4 ревью: человек мог уйти с админки, пока группа грузилась.
        // Тогда не перетягиваем его назад и не перезаписываем сохранённый
        // раздел — он сам выбрал экран; запоминание забываем.
        const tab = document.getElementById('tab-admin');
        if (!tab || !tab.classList.contains('active')) adminPrevTab = null;
        else restoreTabAfterAdminDenied();
        showError('Админка не загрузилась. Нажмите вкладку ещё раз');
      });
    }
    // Лобби — базовый экран: без входа в смену остальные разделы не
    // открываются, иначе человек проваливался бы в пустой экран.
    // Жалоба №63 (05.12.2026): «Линия» — исключение. У неё есть собственная
    // заглушка «Смена ещё не начата» с кнопкой «🚀 Начать смену», поэтому
    // нажатие на «Линию» без смены открывает именно её, а не оставляет
    // человека в лобби с красной ошибкой «Сначала войдите в смену».
    const screen = currentLobby();
    if (name !== 'line' && screen && typeof screen.blocksTab === 'function'
      && screen.blocksTab(name)) {
      if (btn) showError('Сначала войдите в смену');
      return;
    }
    // Раздел, включённый в настройке приветственного экрана, открывается и
    // без права в матрице прав (решение 01.12.2026). Админка — исключение:
    // её проверка стоит выше и настройкой не обходится.
    const allowedByLobby = !!(screen && typeof screen.allowsTab === 'function'
      && screen.allowsTab(name));
    if (!name.startsWith('plugin-') && name !== 'admin' && !hasTabAccess(name)
      && !allowedByLobby) { showError('Нет доступа'); return; }
    // === SECURITY: до загрузки прав разрешена только вкладка line ===
    if (!permissionsLoaded && name !== 'line' && name !== 'admin') {
      showError('Подождите, идёт загрузка прав...'); return;
    }
    document.querySelectorAll('.tab-content').forEach(e=>e.classList.remove('active'));
    document.querySelectorAll('.nav-btn').forEach(e=>e.classList.remove('active'));
    // Табель — обычная вкладка: при уходе на другую кнопку панели он закрывается.
    if (name !== 'tabel-v2' && globalThis.__tabelV2Instance) { try { globalThis.__tabelV2Instance.hide(); } catch(e){} }
    let t = document.getElementById('tab-'+name); if(t) t.classList.add('active');
    let activeNavBtn = btn;
    if (!activeNavBtn && name) {
      const byName = document.getElementById('nav-' + name);
      if (byName && byName.classList.contains('nav-btn')) activeNavBtn = byName;
    }
    if (activeNavBtn) {
      activeNavBtn.classList.add('active');
      revealNavButton(activeNavBtn);
    } else {
      updateNavScrollHint();
    }
    // Жалоба №32 (04.12.2026): запоминаем раздел, чтобы после обновления
    // вернуться туда же, а не всегда на «Линию».
    try { if (window.WorkingTestLastTab) window.WorkingTestLastTab.saveTab(window.localStorage, name); } catch (error) { /* не критично */ }
    // Жалоба №33 (04.12.2026): открытие админки включает её подраздел. По
    // умолчанию «Жалобы», а если человек уже выбирал другой — возвращаем его.
    if (name === 'admin' && typeof switchAdminTab === 'function') {
      const saved = window.WorkingTestLastTab ? window.WorkingTestLastTab.readAdmin(window.localStorage) : '';
      const adminTab = saved || 'bugs';
      switchAdminTab(adminTab, document.querySelector('.admin-tab-btn[data-admin-tab="' + adminTab + '"]'));
    }
    window.scrollTo(0,0);
    // Always open Summary on the regular truck sheet; GAI is opt-in per visit.
    if (name === 'report') showGAITable = false;
    // Раздел открылся — лобби уступает экран. Вернуться можно кнопкой
    // «← Лобби» в шапке (она видна, когда смены нет).
    if (screen) { try { screen.browseAway(); } catch (_) { /* лобби уже скрыто */ } }
    if (pluginTabs[name]) pluginTabs[name].render(pluginTabs[name].container); else renderAll();
  }

  window.addEventListener('DOMContentLoaded', () => {
    loadMaxQueue(); renderAll(); updateSyncUI();
    window.addEventListener('online', () => { offlineTransportRecovered(); updateSyncUI(); runMaxQueue(); offlineReplayJournal(); });
    window.addEventListener('offline', updateSyncUI);
    let e = localStorage.getItem('working-test-saved-email_test347'); if(e) document.getElementById('userBadgeLabel').textContent = '👤 ' + sanitizeName(e);
    document.getElementById('newTruckType').addEventListener('change', toggleVolInput);
    setTimeout(runMaxQueue, 2000);
    preloadTabelV2Modules();
  });
  // Жалоба №89 (06.12.2026): в APK клавиатура поднимала нижнее меню и
  // закрывала пол-экрана. Пока клавиатура открыта, меню прячется.
  window.addEventListener('DOMContentLoaded', () => {
    try { if (typeof WorkingTestKeyboardDock !== 'undefined') WorkingTestKeyboardDock.attach(window, document); } catch (_) { /* меню просто останется на месте */ }
  });
  setInterval(updateSyncUI, 3000);
  setInterval(offlineReplayJournal, 8000);
  setInterval(() => { if (maxQueue.length && !maxSenderRunning) runMaxQueue(); }, 20000);

  // Built-in test module. No plugin installation or production writes.
  let tabelV2Opening = false;
  // Индикатор «Открываю табель…» — показывается в момент нажатия кнопки,
  // пока грузятся модули tabel-v2 и справочник объектов (раньше до 8+ секунд
  // кнопка молчала и экран оставался пустым).
  function showTabelOpeningIndicator() {
    let overlay = document.getElementById('tabel-v2-opening');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'tabel-v2-opening';
      overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(15,23,42,.6);color:#fff;font:600 16px/1.4 system-ui,sans-serif;text-align:center;';
      overlay.textContent = 'Открываю табель…';
      document.body.append(overlay);
    }
    overlay.hidden = false;
  }
  function hideTabelOpeningIndicator() {
    const overlay = document.getElementById('tabel-v2-opening');
    if (overlay) overlay.remove();
  }
  async function openTabelV2(settingsOnly, requestFirst = false) {
    // Возвращает true, если табель действительно открылся: по этому признаку
    // кнопка «← Лобби» показывается только поверх живого табеля.
    if (tabelV2Opening) return false;
    tabelV2Opening = true;
    showTabelOpeningIndicator();
    try {
      // В режиме Ubuntu табель строится по справочнику объектов. Если справочник
      // ещё не пришёл, таблица открывается пустой — поэтому сначала дожидаемся его.
      if (isNasRuntime() && !(state.objects && state.objects.length)) {
        try {
          await Promise.race([
            refreshNasObjects(),
            new Promise(resolve => setTimeout(resolve, 8000))
          ]);
        } catch (e) { console.warn('Табель: справочник объектов', e.message); }
      }
      if (isNasRuntime() && !(state.objects && state.objects.length)) {
        showError('Справочник объектов ещё не загружен. Проверьте связь с сервером Ubuntu и откройте табель снова.');
        return false;
      }
      const module = await import(new URL('./working-test/tabel-v2/entry.mjs', document.baseURI).href);
      const tabelOpened = await module.open(tabelV2Host(), settingsOnly, {requestFirst});
      // «Настройки линии» (⚙ в шапке) — это только окно настроек объекта:
      // табель на экран не выходит, вкладки не переключаются, человек остаётся
      // на «Линии» (замечание владельца 01.12.2026).
      if (settingsOnly) return true;
      // Отмена выбора адреса в «Создать заявку»: entry.mjs возвращает null.
      // Табель не открылся — не гасим текущую вкладку и не подсвечиваем «Табель».
      if (!tabelOpened) return false;
      // Табель — отдельный экран поверх приложения: активные вкладки (включая
      // «Админ → Сервер» с его внутренними кнопками) должны быть погашены,
      // иначе под табелем остаются чужие навигационные панели.
      document.querySelectorAll('.tab-content').forEach(e=>e.classList.remove('active'));
      // Табель подсвечивается в нижней панели, остальные вкладки гаснут.
      document.querySelectorAll('.nav-btn').forEach(e=>e.classList.remove('active'));
      const nb = document.getElementById('nav-tabel-v2'); if (nb) { nb.classList.add('active'); revealNavButton(nb); }
      else updateNavScrollHint();
      return true;
    } catch (error) { showError(error.message || 'Табель не открылся'); return false; } finally { hideTabelOpeningIndicator(); tabelV2Opening = false; }
  }

  // Фоновая предзагрузка модулей табеля: после старта приложения, в свободное
  // время (requestIdleCallback / setTimeout), грузим entry.mjs и workspace.css,
  // чтобы первый клик по «Табель» не ждал сети на медленном соединении.
  let tabelModulesPreloaded = false;
  function preloadTabelV2Modules() {
    if (tabelModulesPreloaded) return;
    tabelModulesPreloaded = true;
    const preload = () => {
      import(new URL('./working-test/tabel-v2/entry.mjs', document.baseURI).href)
        .catch(e => { tabelModulesPreloaded = false; console.warn('Табель: предзагрузка', e.message); });
      if (!document.querySelector('[data-tabel-v2-css]')) {
        const l = document.createElement('link');
        l.rel = 'stylesheet';
        l.href = new URL('./working-test/tabel-v2/workspace.css', document.baseURI);
        l.dataset.tabelV2Css = '';
        document.head.append(l);
      }
    };
    const ric = globalThis.requestIdleCallback;
    if (typeof ric === 'function') ric(preload, { timeout: 4000 }); else setTimeout(preload, 3000);
  }


  function tabelV2Host(){
      if(isNasRuntime())return nasTabelHost();
      const session = () => ({projectId: firebaseConfig.projectId, workspaceId: WORKSPACE_ID,
        uid: currentUid, name: getUserName(), role: currentUserRole, active: currentUserStatus === 'active',
        view: permissionsLoaded && hasTabAccess('timesheet'), edit: hasPermission('timesheet_edit'),
        tabelTabs: tabelTabViews(),
        objectId: state.shift && state.shift.objectId});
      return {session, workspace: wsRef, refs,
        users:async()=>state.users.length?state.users:(await usersRef.get()).docs.map(d=>({...d.data(),id:d.id})),
        transaction:fn=>db.runTransaction(fn),
        documentId:()=>(FIREBASE_SDK_PRESENT && typeof firebase!=='undefined' ? firebase.firestore.FieldPath.documentId() : 'firebase-unavailable'),
        get shift(){return state.shift;}, get objects(){return state.objects;},
        snapshot:()=>({shift:state.shift,trucks:state.trucks,statuses:state.truckStatus,logs:state.logs,audit:state.audit,lineAudit:state.lineAudit,archive:state.archive}),
        createObject:async(name,startDate)=>{
          if(!hasPermission('manage_objects')||currentUserStatus!=='active')throw Error('Нет права создавать объекты');
          name=String(name||'').trim();if(!name||name.length>180)throw Error('Введите название объекта');
          const existing=state.objects.find(o=>o.name.toLowerCase()===name.toLowerCase());if(existing)return {...existing};
          const ref=refs.objects.doc(),data={name,startDate,createdAt:Date.now(),createdBy:getUserName()};
          await tfAwait(ref.set(data));return {id:ref.id,...data};
        }

      };
  }
  let tabelBackgroundStarting=false;
  function startTabelBackground(){
    if(tabelBackgroundStarting||tabelV2Opening||!permissionsLoaded||currentUserStatus!=='active'||!hasTabAccess('timesheet'))return;
    tabelBackgroundStarting=true;
    import(new URL('./working-test/tabel-v2/entry.mjs',document.baseURI).href).then(m=>m.background(tabelV2Host())).catch(e=>console.warn('Табель: фоновая очередь',e.message)).finally(()=>{tabelBackgroundStarting=false;});
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', initNavMenuUi, { once: true });
  } else {
    initNavMenuUi();
  }
