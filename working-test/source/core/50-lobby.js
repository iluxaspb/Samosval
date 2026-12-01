// Приветственный экран «Лобби»: выбор открытой смены и заявки на вход
// (design §«Как устроено», правила интерфейса 30.11.2026).
//
// Модуль рисует только то, что пришло с сервера, и ничего не решает за него:
// состояние кнопки берётся из поля `joinState` строки списка смен
// (`member` / `pending` / `can-request` / `bypass` / `blocked`), право решать
// заявку — из `canDecide` (а если сервер его не прислал, повторяются те же
// правила: наблюдателя решает только администратор). Итоговое слово всегда за
// сервером: клиент не выдаёт участие сам.
//
// Экран компактный: плотные карточки, крупные зоны нажатия, только переменные
// темы (--bg/--card/--text/--muted/--border/--primary/--danger), поэтому он
// читается и на светлой, и на тёмной теме.
//
// Любое критическое действие (вход в другую смену, одобрение, отказ, отзыв)
// идёт через модальное окно подтверждения с точным текстом из дизайна. Без
// confirm-функции действие не выполняется: молча ничего не меняем.
//
// Офлайн: заявка «Присоединиться» кладётся в журнал v2 (42-offline-v2.js) и
// уйдёт при появлении связи; одобрение и отказ офлайн невозможны.
//
// Файл — classic script (IIFE → globalThis). DOM, транспорт, журнал, время и
// подтверждение инжектируются, поэтому экран проверяется фейковым DOM без
// браузера и без сети.
(function (root) {
  'use strict';

  const PROTOCOL_VERSION = 2;
  const SHIFT_TYPE_LABELS = { day: 'День', night: 'Ночь' };
  const ROLE_LABELS = {
    admin: 'Администратор',
    senior_foreman: 'Старший прораб',
    foreman: 'Прораб',
    master: 'Мастер',
    lopater: 'Лопатер',
    viewer: 'Наблюдатель'
  };
  const JOIN_STATES = Object.freeze({
    member: true, pending: true, 'can-request': true, bypass: true, blocked: true
  });
  const BUTTONS = Object.freeze({
    member: { label: 'Войти', enabled: true, action: 'open' },
    pending: { label: 'Ждём одобрения', enabled: false, action: null },
    'can-request': { label: 'Присоединиться', enabled: true, action: 'request' },
    bypass: { label: 'Войти без заявки', enabled: true, action: 'bypass' },
    blocked: { label: 'Вход закрыт', enabled: false, action: null }
  });
  const STATUS_LABELS = {
    pending: 'Ждёт решения',
    approved: 'Одобрена',
    rejected: 'Отклонена',
    withdrawn: 'Отозвана'
  };
  const OFFLINE_NOTE = 'Нет связи: заявка уйдёт, когда связь появится.';
  const NO_SHIFT_NOTE = 'Линия и рейсы откроются после входа в смену.';
  // Разделы приветственного экрана (design «Этап 3»). Идентификаторы те же,
  // что у сервера (миграция 037), поэтому ответ GET /api/v2/lobby/sections
  // сопоставляется с подписями напрямую. «Чат» и «Кто онлайн» живут не в
  // списке разделов, а в блоке «Действия» и в шапке — их видимость тоже
  // приходит с сервера.
  const SECTION_CATALOG = Object.freeze([
    Object.freeze({ id: 'games', label: 'Игры', icon: '🎮' }),
    Object.freeze({ id: 'timesheet_history', label: 'Табель прошлых смен', icon: '▦' }),
    Object.freeze({ id: 'directories', label: 'Справочники', icon: '🗄' }),
    Object.freeze({ id: 'history', label: 'История', icon: '🕘' }),
    Object.freeze({ id: 'settings', label: 'Настройки', icon: '⚙️' }),
    Object.freeze({ id: 'admin', label: 'Админка', icon: '👑' })
  ]);
  // Выход из аккаунта: окно подтверждения с точным текстом (решение
  // владельца 01.12.2026). Сам выход выполняет handleLogout() приложения —
  // здесь только вопрос, чтобы он не спрашивал второй раз.
  const LOGOUT_TITLE = 'Выйти из аккаунта';
  const LOGOUT_QUESTION = 'Выйти из аккаунта? Чтобы вернуться, нужно будет войти заново.';
  const CLOSING_LABEL = 'Смена закрывается';
  const UNKNOWN_OBJECT = 'Объект не указан';
  const UNKNOWN_DATE = 'Дата не указана';
  const UNKNOWN_TYPE = 'Тип смены не указан';
  const UNKNOWN_PERSON = 'Без имени';
  const UNKNOWN_SHIFT = 'Смена не указана';
  // Экран статуса аккаунта (решение владельца 01.12.2026): пока профиль ждёт
  // подтверждения или отключён, лобби не показывает ни смен, ни разделов.
  const ACCESS_DENIED_TEXT = 'Доступ запрещён. Обратитесь к администратору.';
  const SOON_LABEL = 'скоро';

  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
  }

  function shiftIdOf(row) {
    if (!isRecord(row)) return '';
    if (isNonEmptyString(row.shiftId)) return row.shiftId;
    return isNonEmptyString(row.id) ? row.id : '';
  }

  function shiftTypeOf(row) {
    const type = row.shiftType || row.type || row.workShift;
    return isNonEmptyString(type) ? type : '';
  }

  // '2026-11-30' → '30.11.2026' — как в остальных экранах приложения.
  function dateText(value) {
    if (!isNonEmptyString(value)) return UNKNOWN_DATE;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    return match ? match[3] + '.' + match[2] + '.' + match[1] : value;
  }

  function objectNameOf(row) {
    const name = row.objectName || row.object;
    return isNonEmptyString(name) ? name : UNKNOWN_OBJECT;
  }

  // «Сетевая ул., День» — ровно та подпись, которая стоит в текстах окон.
  function shiftName(row) {
    if (!isRecord(row)) return UNKNOWN_SHIFT;
    const type = SHIFT_TYPE_LABELS[shiftTypeOf(row)];
    const object = objectNameOf(row);
    return type ? object + ', ' + type : object;
  }

  function ownerNameOf(row) {
    const owner = row.ownerName || row.startedByName || row.foremanName;
    return isNonEmptyString(owner) ? owner : '';
  }

  function memberCountOf(row) {
    if (Number.isSafeInteger(row.memberCount) && row.memberCount >= 0) return row.memberCount;
    if (Array.isArray(row.members)) return row.members.length;
    return null;
  }

  function roleLabel(role) {
    return ROLE_LABELS[role] || 'Участник';
  }

  // Винительный падеж для коротких текстов окна. Это не полноценная
  // морфология, а честное правило для имён, которые встречаются в смене:
  // Иван → Ивана, Анна → Анну, Андрей → Андрея, Мария → Марию. Незнакомое
  // окончание оставляем как есть — лучше «Отклонить заявку Иван», чем
  // выдуманная форма.
  function accusative(name) {
    const value = String(name || '').trim();
    if (!value) return UNKNOWN_PERSON;
    const last = value.slice(-1);
    if (last === 'а') return value.slice(0, -1) + 'у';
    if (last === 'я') return value.slice(0, -1) + 'ю';
    if (last === 'й') return value.slice(0, -1) + 'я';
    if (last === 'ь') return value.slice(0, -1) + 'я';
    if ('оеуыиэю'.includes(last)) return value;
    return value + 'а';
  }

  // Дательный падеж для «Передать смену … Ивану». Те же простые правила,
  // что и у винительного: Иван → Ивану, Анна → Анне, Андрей → Андрею,
  // Мария → Марии. Незнакомое окончание не склоняем.
  function dative(name) {
    const value = String(name || '').trim();
    if (!value) return UNKNOWN_PERSON;
    if (value.length > 2 && value.slice(-2) === 'ия') return value.slice(0, -1) + 'и';
    const last = value.slice(-1);
    if (last === 'а') return value.slice(0, -1) + 'е';
    if (last === 'я') return value.slice(0, -1) + 'е';
    if (last === 'й') return value.slice(0, -1) + 'ю';
    if (last === 'ь') return value.slice(0, -1) + 'ю';
    if ('оеуыиэю'.includes(last)) return value;
    return value + 'у';
  }

  function transferQuestion(shiftRow, displayName) {
    return 'Передать смену «' + shiftName(shiftRow) + '» ' + dative(displayName)
      + '? Он станет хозяином и будет одобрять заявки. Вы останетесь участником.';
  }

  function personName(request) {
    const name = request && (request.displayName || request.name || request.userName);
    return isNonEmptyString(name) ? name : UNKNOWN_PERSON;
  }

  function joinStateOf(row) {
    if (!isRecord(row)) return 'can-request';
    const state = row.joinState || row.myJoinState || row.viewerJoinState;
    if (isNonEmptyString(state) && JOIN_STATES[state] === true) return state;
    // Фолбэк для старого ответа без поля: участник — по признаку участия,
    // остальное — «можно попроситься». Администратора и старшего прораба
    // сервер и так помечает `bypass`.
    if (row.isMember === true || row.member === true) return 'member';
    return 'can-request';
  }

  function buttonFor(row) {
    // Смена в закрытии: сервер уже не принимает заявки (`shift-closing`),
    // поэтому кнопка сразу «Вход закрыт», а не «Присоединиться».
    if (isRecord(row) && (row.closing === true || row.state === 'closing')) {
      return { state: 'blocked', label: 'Вход закрыт', enabled: false, action: null };
    }
    const state = joinStateOf(row);
    const spec = BUTTONS[state] || BUTTONS['can-request'];
    return { state: state, label: spec.label, enabled: spec.enabled, action: spec.action };
  }

  function ownerUidOf(row) {
    return isNonEmptyString(row.ownerUid) ? row.ownerUid
      : (isNonEmptyString(row.startedByUid) ? row.startedByUid : '');
  }

  // Сервер присылает `canDecide`; если поля нет — повторяем те же правила,
  // чтобы кнопки не появились у того, кому сервер всё равно откажет.
  function canDecideRequest(request, viewer) {
    if (!isRecord(request)) return false;
    if (typeof request.canDecide === 'boolean') return request.canDecide;
    const me = isRecord(viewer) ? viewer : {};
    if (me.role === 'admin') return true;
    const targetRole = request.targetRole || request.role;
    if (targetRole === 'viewer') return false;
    if (me.role === 'senior_foreman') return true;
    if (isNonEmptyString(me.uid) && me.uid === request.shiftOwnerUid) return true;
    return request.shiftOwnerUid === me.uid && isNonEmptyString(me.uid);
  }

  function switchQuestion(fromRow, toRow) {
    return 'Вы в смене «' + shiftName(fromRow) + '». Выйти из неё и войти в «'
      + shiftName(toRow) + '»? В этой смене вы больше не работаете, вернуться можно по новой заявке.';
  }

  function approveQuestion(request) {
    return 'Добавить ' + accusative(personName(request)) + ' (' + roleLabel(request.targetRole || request.role)
      + ') в смену «' + shiftName(request.shift || request) + '»? Он сразу увидит Линию и сможет работать.';
  }

  function rejectQuestion(request, scope) {
    if (scope === 'shift') {
      return 'Отклонить заявку ' + accusative(personName(request))
        + ' до конца смены? Больше он попроситься в эту смену не сможет.';
    }
    return 'Отклонить заявку ' + accusative(personName(request)) + '? Он сможет попроситься снова.';
  }

  function withdrawQuestion(row) {
    return 'Отозвать заявку в смену «' + shiftName(row) + '»? Хозяин смены больше не увидит её.';
  }

  // Единое окно подтверждения для всех критических действий лобби и листа
  // смены: без confirm-функции действие не выполняется вовсе.
  function askConfirm(confirmFn, title, message, confirmLabel, cancelLabel, danger) {
    if (typeof confirmFn !== 'function') return Promise.resolve(false);
    return Promise.resolve(confirmFn(title, message, {
      confirmLabel: confirmLabel,
      cancelLabel: cancelLabel,
      variant: danger ? 'danger' : 'primary',
      icon: danger ? '⚠️' : '❓',
      focus: 'cancel',
      enterConfirms: false
    }));
  }

  function createLobby(options) {
    const config = options || {};
    const doc = config.doc || root.document;
    if (!doc || typeof doc.createElement !== 'function') throw new TypeError('lobby-requires-document');
    const mount = config.mount || null;
    const headerMount = config.headerMount || null;
    const transport = config.transport || null;
    const journal = config.journal || null;
    const confirm = typeof config.confirm === 'function' ? config.confirm : null;
    const notify = typeof config.notify === 'function' ? config.notify : function () {};
    const now = typeof config.now === 'function' ? config.now : function () { return Date.now(); };
    const describeError = typeof config.describeError === 'function' ? config.describeError : null;
    const onOpenShift = typeof config.onOpenShift === 'function' ? config.onOpenShift : function () {};
    const onLeaveShift = typeof config.onLeaveShift === 'function' ? config.onLeaveShift : null;
    const onSection = typeof config.onSection === 'function' ? config.onSection : function () {};
    const openOnline = typeof config.onOnline === 'function' ? config.onOnline : function () {};
    const onChanged = typeof config.onChanged === 'function' ? config.onChanged : function () {};
    // Действия блока «Действия» повторяют существующие экраны приложения:
    // права берём из общей матрицы, сами экраны не дублируем.
    const hasPermission = typeof config.hasPermission === 'function'
      ? config.hasPermission : function () { return false; };
    const onStartShift = typeof config.onStartShift === 'function' ? config.onStartShift : function () {};
    const onManageShifts = typeof config.onManageShifts === 'function' ? config.onManageShifts : function () {};
    const onRequests = typeof config.onRequests === 'function' ? config.onRequests : function () {};
    // Права на чат в матрице пока нет. Плитка-обещание видна активным, но
    // если право появится и его не будет — плитки не будет.
    const canChat = typeof config.canChat === 'function' ? config.canChat : function () { return true; };
    const returnMount = config.returnMount || null;
    // Сообщаем наружу, открыт ли приветственный экран: по этому признаку
    // нижнее меню гасит «Линию» и рейсы, пока смена не выбрана.
    const visibilityListener = typeof config.onVisibility === 'function'
      ? config.onVisibility : null;
    const activeShiftIdOf = typeof config.activeShiftId === 'function'
      ? config.activeShiftId : function () { return state.activeShiftId; };

    const state = {
      shifts: [],
      myRequests: [],
      incoming: [],
      // Действующий набор разделов роли с сервера (этап 3). null — сервер ещё
      // не ответил или недоступен: тогда работает резервный список по правам.
      sections: null,
      sectionsRevision: null,
      activeShiftId: null,
      offline: false,
      loading: false,
      error: '',
      visible: false,
      ready: false,
      autoShown: false,
      browsing: false,
      popup: null
    };
    let sequence = 0;

    // Лобби сообщает о себе приложению: колбэком (если задан) и событием —
    // событие нужно, когда экран создан не навигацией (проверки, встраивание),
    // чтобы нижнее меню всё равно погасило «Линию» без смены.
    function notifyVisibility(visible) {
      const flag = visible === true;
      if (visibilityListener) {
        try { visibilityListener(flag); } catch (_) { /* меню обновится само */ }
      }
      if (root && typeof root.dispatchEvent === 'function'
        && typeof root.CustomEvent === 'function') {
        try {
          root.dispatchEvent(new root.CustomEvent('samosval-lobby-visibility', {
            detail: { visible: flag }
          }));
        } catch (_) { /* событие не критично */ }
      }
    }

    function currentUser() {
      const value = typeof config.currentUser === 'function' ? config.currentUser() : config.currentUser;
      return isRecord(value) ? value : {};
    }

    function onlineNow() {
      if (state.offline === true) return false;
      if (typeof config.online === 'function') return config.online() !== false;
      if (typeof root.navigator !== 'undefined' && root.navigator && root.navigator.onLine === false) return false;
      return true;
    }

    // Статус аккаунта приходит с сервера вместе с профилем. Пока он `pending`
    // или `disabled`, лобби показывает только запрет: списки смен, игры и чат
    // такому человеку не нужны и не должны утекать на экран.
    function accountStatus() {
      const me = currentUser();
      return isNonEmptyString(me.status) ? me.status : 'active';
    }

    function accountBlocked() {
      const status = accountStatus();
      return status === 'pending' || status === 'disabled';
    }

    function operationId(kind) {
      sequence += 1;
      const stamp = Number(now()) || 0;
      return 'lobby-' + String(kind || 'op') + '-' + stamp.toString(36) + '-' + sequence.toString(36);
    }

    function el(tag, className, textValue) {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (textValue !== undefined && textValue !== null) node.textContent = String(textValue);
      return node;
    }

    function clear(node) {
      if (!node) return;
      while (node.children && node.children.length) node.removeChild(node.children[0]);
      if (!node.children && 'textContent' in node) node.textContent = '';
    }

    // Поиск узла по классу внутри отрисованного экрана: нужен кнопке «Заявки»,
    // чтобы прокрутить список к блоку заявок.
    function findClass(node, name) {
      if (!node) return null;
      const className = String(node.className || '');
      if (className.split(/\s+/).includes(name)) return node;
      const children = node.children || [];
      for (const child of children) {
        const found = findClass(child, name);
        if (found) return found;
      }
      return null;
    }

    function ask(title, message, confirmLabel, cancelLabel, danger) {
      return askConfirm(confirm, title, message, confirmLabel, cancelLabel, danger);
    }

    function findShift(shiftId) {
      return state.shifts.find(row => shiftIdOf(row) === shiftId) || null;
    }

    function activeShift() {
      const id = activeShiftIdOf();
      return id ? findShift(id) : null;
    }

    function memberShift() {
      return state.shifts.find(row => joinStateOf(row) === 'member') || null;
    }

    function pendingIncoming() {
      return state.incoming.filter(row => !row.status || row.status === 'pending');
    }

    function canSeeIncoming() {
      const me = currentUser();
      if (me.role === 'admin' || me.role === 'senior_foreman') return true;
      if (!isNonEmptyString(me.uid)) return false;
      return state.shifts.some(row => ownerUidOf(row) === me.uid);
    }

    // «Мои смены» — существующее управление сменой. Доступно тому, кто может
    // им пользоваться: хозяин открытой смены, старший прораб и администратор.
    function canManageShifts() {
      const me = currentUser();
      if (me.role === 'admin' || me.role === 'senior_foreman') return true;
      if (!isNonEmptyString(me.uid)) return false;
      return state.shifts.some(row => ownerUidOf(row) === me.uid);
    }

    // Кнопки блока «Действия» — только по существующим правам. Ничего нового
    // не настраиваем: право есть — плитка есть, права нет — плитки нет.
    function actionsForRole() {
      const list = [];
      if (hasPermission('start_shift') === true) {
        list.push({ id: 'start', label: 'Открыть смену', icon: '🚀' });
      }
      if (canManageShifts()) {
        list.push({ id: 'manage', label: 'Мои смены', icon: '🗂' });
      }
      const pending = pendingIncoming().length;
      if (pending > 0 && canSeeIncoming()) {
        list.push({ id: 'requests', label: 'Заявки', icon: '📨', count: pending });
      }
      if (onlineAllowed()) {
        list.push({ id: 'online', label: 'Кто онлайн', icon: '🟢' });
      }
      // Чат ещё в разработке: плитка-обещание, нажимать нечего. Видимость
      // приходит с сервера вместе с остальными разделами (этап 3).
      if (chatAllowed()) {
        list.push({ id: 'chat', label: 'Чат', icon: '💬', note: SOON_LABEL, disabled: true });
      }
      return list;
    }

    function runAction(id) {
      if (id === 'start') return onStartShift();
      if (id === 'manage') return onManageShifts();
      if (id === 'requests') {
        const block = findClass(mount, 'lobby-incoming');
        if (block && typeof block.scrollIntoView === 'function') {
          try { block.scrollIntoView({ block: 'start' }); } catch (_) { /* прокрутка не критична */ }
        }
        return onRequests(pendingIncoming());
      }
      if (id === 'online') return openOnline();
      return { ok: false, code: 'action-unavailable' };
    }

    function hasTab(tab) {
      if (typeof config.hasTab === 'function') return config.hasTab(tab) === true;
      const me = currentUser();
      if (me.role === 'admin') return true;
      if (tab === 'timesheet') return me.role === 'foreman' || me.role === 'senior_foreman';
      if (tab === 'archive' || tab === 'report') return me.role === 'senior_foreman' || me.role === 'foreman';
      return false;
    }

    // Сервер не ответил — резервный список повторяет поведение 1.11.0/1.12.0:
    // разделы по правам роли. Это именно резерв, а не второй источник правды:
    // как только приходит GET /api/v2/lobby/sections, рисуется его набор.
    function fallbackSections() {
      const me = currentUser();
      const list = [];
      if (config.gamesEnabled !== false) list.push({ id: 'games', label: 'Игры', icon: '🎮' });
      if (hasTab('timesheet')) list.push({ id: 'timesheet_history', label: 'Табель прошлых смен', icon: '▦' });
      if (hasTab('archive')) list.push({ id: 'directories', label: 'Справочники', icon: '🗄' });
      if (hasTab('report')) list.push({ id: 'history', label: 'История', icon: '🕘' });
      list.push({ id: 'settings', label: 'Настройки', icon: '⚙️' });
      if (me.role === 'admin') list.push({ id: 'admin', label: 'Админка', icon: '👑' });
      return list;
    }

    // Набор с сервера: порядок и подписи — из каталога, состав — из ответа.
    // Лишние идентификаторы (новая версия сервера) просто не рисуются, пока
    // клиент их не знает.
    function serverSections() {
      if (!Array.isArray(state.sections)) return null;
      const list = [];
      SECTION_CATALOG.forEach(item => {
        if (state.sections.indexOf(item.id) >= 0) {
          list.push({ id: item.id, label: item.label, icon: item.icon });
        }
      });
      return list;
    }

    function sectionsForRole() {
      const fromServer = serverSections();
      return fromServer || fallbackSections();
    }

    // null — сервер набор ещё не присылал: работаем по прежним правилам.
    function sectionAllowed(id) {
      if (!Array.isArray(state.sections)) return null;
      return state.sections.indexOf(id) >= 0;
    }

    function onlineAllowed() {
      const fromServer = sectionAllowed('online');
      return fromServer === null ? true : fromServer;
    }

    function chatAllowed() {
      const fromServer = sectionAllowed('chat');
      return fromServer === null ? canChat() !== false : fromServer;
    }

    // ---------- рисование ----------

    function sectionTitle(text) {
      return el('div', 'lobby-section-title', text);
    }

    function metaLine(row) {
      const parts = [dateText(row.workDate), SHIFT_TYPE_LABELS[shiftTypeOf(row)] || UNKNOWN_TYPE];
      const owner = ownerNameOf(row);
      if (owner) parts.push('хозяин: ' + owner);
      const count = memberCountOf(row);
      if (count !== null) parts.push('участников: ' + count);
      return parts.join(' · ');
    }

    function shiftCard(row) {
      const card = el('div', 'lobby-shift');
      if (row.overdue === true) card.className += ' is-overdue';
      const head = el('div', 'lobby-shift-head');
      head.appendChild(el('div', 'lobby-shift-name', objectNameOf(row)));
      const button = buttonFor(row);
      if (row.closing === true || row.state === 'closing') {
        head.appendChild(el('span', 'lobby-chip lobby-chip-warn', CLOSING_LABEL));
      } else if (button.state === 'member' && shiftIdOf(row) === activeShiftIdOf()) {
        head.appendChild(el('span', 'lobby-chip lobby-chip-active', 'ваша смена'));
      } else if (row.overdue === true) {
        head.appendChild(el('span', 'lobby-chip lobby-chip-warn', 'просрочена'));
      }
      card.appendChild(head);
      card.appendChild(el('div', 'lobby-shift-meta', metaLine(row)));

      const action = el('button', 'lobby-btn lobby-btn-shift' + (button.enabled ? '' : ' is-muted'),
        button.label);
      action.type = 'button';
      action.disabled = !button.enabled;
      action.dataset.action = button.action || 'none';
      action.dataset.shiftId = shiftIdOf(row);
      if (button.enabled) action.addEventListener('click', function () { return onShiftAction(row); });
      // Ждём одобрения — отзыв живёт в этой же карточке. Отдельного блока
      // «Мои заявки» больше нет: две карточки одной смены путали (замечание
      // владельца 01.12.2026: «должно быть одна карточка»).
      if (button.state === 'pending') {
        const withdraw = el('button', 'lobby-btn lobby-btn-ghost lobby-btn-withdraw', 'Отозвать');
        withdraw.type = 'button';
        withdraw.dataset.action = 'withdraw';
        withdraw.dataset.shiftId = shiftIdOf(row);
        withdraw.addEventListener('click', function () {
          const request = state.myRequests.find(item => shiftIdOf(item) === shiftIdOf(row));
          return withdrawRequest(request || row);
        });
        card.appendChild(action);
        card.appendChild(withdraw);
        return card;
      }
      card.appendChild(action);
      return card;
    }

    function requestRow(row) {
      const box = el('div', 'lobby-request');
      const head = el('div', 'lobby-request-head');
      head.appendChild(el('div', 'lobby-request-name', shiftName(row)));
      head.appendChild(el('span', 'lobby-chip', STATUS_LABELS[row.status] || STATUS_LABELS.pending));
      box.appendChild(head);
      if (isNonEmptyString(row.requestedAt)) {
        box.appendChild(el('div', 'lobby-request-meta', 'Заявка от ' + dateText(String(row.requestedAt).slice(0, 10))));
      }
      const withdraw = el('button', 'lobby-btn lobby-btn-ghost', 'Отозвать');
      withdraw.type = 'button';
      withdraw.dataset.action = 'withdraw';
      withdraw.dataset.shiftId = shiftIdOf(row);
      withdraw.addEventListener('click', function () { return withdrawRequest(row); });
      box.appendChild(withdraw);
      return box;
    }

    function incomingRow(row) {
      const box = el('div', 'lobby-request');
      const head = el('div', 'lobby-request-head');
      head.appendChild(el('div', 'lobby-request-name', personName(row)));
      head.appendChild(el('span', 'lobby-chip', roleLabel(row.targetRole || row.role)));
      box.appendChild(head);
      box.appendChild(el('div', 'lobby-request-meta', shiftName(row.shift || findShift(row.shiftId) || row)));

      const decide = canDecideRequest(row, currentUser());
      const actions = el('div', 'lobby-request-actions');
      if (decide) {
        const approve = el('button', 'lobby-btn lobby-btn-ok', 'Одобрить');
        approve.type = 'button';
        approve.dataset.action = 'approve';
        approve.addEventListener('click', function () { return approveRequest(row); });
        actions.appendChild(approve);

        const reject = el('button', 'lobby-btn lobby-btn-ghost', 'Отклонить');
        reject.type = 'button';
        reject.dataset.action = 'reject-now';
        reject.addEventListener('click', function () { return rejectRequest(row, 'now'); });
        actions.appendChild(reject);

        const rejectShift = el('button', 'lobby-btn lobby-btn-danger', 'Отклонить на эту смену');
        rejectShift.type = 'button';
        rejectShift.dataset.action = 'reject-shift';
        rejectShift.addEventListener('click', function () { return rejectRequest(row, 'shift'); });
        actions.appendChild(rejectShift);
      } else {
        actions.appendChild(el('div', 'lobby-request-meta', 'Решает администратор'));
      }
      box.appendChild(actions);
      return box;
    }

    // Кнопка-значок шапки: длинных подписей нет, смысл держат title и
    // aria-label — иначе две кнопки не влезают во вторую строку 393 px
    // (решение владельца 01.12.2026).
    function headerIcon(className, glyph, label, action) {
      const button = el('button', className, glyph);
      button.type = 'button';
      button.title = label;
      button.setAttribute('aria-label', label);
      if (action) button.dataset.action = action;
      return button;
    }

    function renderHeader() {
      // Решение владельца 01.12.2026: «Сменить смену» и «Выйти в лобби»
      // переехали в меню аккаунта, «Кто онлайн» слилось со значком связи.
      // В шапке лобби больше ничего не рисуем — только кружок заявок поверх
      // объединённого значка связи.
      if (headerMount) { clear(headerMount); headerMount.hidden = true; }
      const pending = pendingIncoming();
      // Документ в проверках бывает урезанным: значок связи ищем только если
      // у него есть getElementById.
      const conn = doc && typeof doc.getElementById === 'function' ? doc.getElementById('hdrConnBtn') : null;
      const oldBadge = conn ? conn.querySelector('.lobby-header-badge') : null;
      if (oldBadge && oldBadge.parentNode) oldBadge.parentNode.removeChild(oldBadge);
      if (conn && pending.length) {
        const badge = el('span', 'lobby-header-badge', String(pending.length));
        badge.title = 'Заявки в мои смены';
        badge.setAttribute('aria-label', 'Заявок: ' + pending.length);
        conn.appendChild(badge);
        if (conn.dataset) conn.dataset.pending = String(pending.length);
      } else if (conn && conn.dataset) {
        delete conn.dataset.pending;
      }
      renderReturnButton();
      return headerMount;
    }

    // Возврат в лобби живёт в меню аккаунта: отдельной кнопки в шапке нет.
    // Функция остаётся ради высоты шапки, по которой табель начинает рисоваться
    // под ней (style-05.css, body.lobby-back-open).
    function renderReturnButton() {
      // Кнопки возврата в шапке больше нет (решение владельца 01.12.2026):
      // возврат в лобби — пункт меню аккаунта. Узел всегда скрыт, чтобы старая
      // разметка не всплыла.
      if (returnMount) returnMount.hidden = true;
      const visible = state.visible !== true && !isNonEmptyString(activeShiftIdOf());
      if (doc.body && doc.body.classList) {
        doc.body.classList.toggle('lobby-back-open', visible);
        if (visible && typeof doc.getElementById === 'function') {
          const header = doc.getElementById('mainHeader');
          const height = header && typeof header.offsetHeight === 'number'
            ? header.offsetHeight : 0;
          if (height > 0 && doc.documentElement && doc.documentElement.style) {
            doc.documentElement.style.setProperty('--lobby-back-top', height + 'px');
          }
        }
      }
      return returnMount;
    }

    function showReturn() {
      show();
      render();
      return api;
    }

    function renderDenied() {
      const screen = el('div', 'lobby-screen-inner');
      const denied = el('div', 'lobby-denied');
      denied.setAttribute('role', 'alert');
      denied.appendChild(el('div', 'lobby-denied-text', ACCESS_DENIED_TEXT));
      screen.appendChild(denied);
      if (mount) {
        clear(mount);
        mount.appendChild(screen);
        mount.hidden = state.visible !== true;
      }
      renderHeader();
      return screen;
    }

    function actionTile(spec) {
      const tile = el('button', 'lobby-action' + (spec.disabled ? ' is-disabled' : ''));
      tile.type = 'button';
      tile.dataset.action = 'lobby-' + spec.id;
      if (spec.disabled) {
        tile.disabled = true;
        tile.setAttribute('aria-disabled', 'true');
      }
      const label = el('span', 'lobby-action-label', spec.icon + ' ' + spec.label);
      tile.appendChild(label);
      if (spec.count) tile.appendChild(el('span', 'lobby-action-badge', String(spec.count)));
      if (spec.note) tile.appendChild(el('span', 'lobby-action-note', spec.note));
      if (!spec.disabled) tile.addEventListener('click', function () { return runAction(spec.id); });
      return tile;
    }

    function actionsBlock() {
      const list = actionsForRole();
      if (!list.length) return null;
      const block = el('div', 'lobby-block lobby-actions');
      block.appendChild(sectionTitle('Действия'));
      const grid = el('div', 'lobby-actions-grid');
      list.forEach(spec => grid.appendChild(actionTile(spec)));
      block.appendChild(grid);
      return block;
    }

    function render() {
      // Ждёт подтверждения или отключён — вместо лобби только запрет.
      if (accountBlocked()) return renderDenied();

      const screen = el('div', 'lobby-screen-inner');
      const me = currentUser();

      const hello = el('div', 'lobby-hello');
      // Нажатие на свою карточку в лобби открывает то же меню аккаунта, что и
      // в шапке (решение владельца 01.12.2026).
      hello.setAttribute('role', 'button');
      hello.setAttribute('tabindex', '0');
      hello.title = 'Меню аккаунта';
      hello.dataset.action = 'account-menu';
      const openAccount = function () {
        if (typeof handleUserBadgeClick === 'function') handleUserBadgeClick();
      };
      hello.addEventListener('click', openAccount);
      hello.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openAccount(); }
      });
      const helloText = el('div', 'lobby-hello-text');
      helloText.appendChild(el('div', 'lobby-hello-title',
        'Здравствуйте' + (isNonEmptyString(me.displayName) ? ', ' + me.displayName : '')));
      helloText.appendChild(el('div', 'lobby-hello-role', roleLabel(me.role)));
      hello.appendChild(helloText);
      // Выход из аккаунта: вопрос здесь, действие — handleLogout() приложения.
      // Кнопка компактная (зона нажатия 44 px), текст не выделяется. Нажатие
      // не должно открывать меню аккаунта — гасим всплывание.
      const logoutButton = el('button', 'lobby-btn lobby-btn-ghost lobby-logout', 'Выйти');
      logoutButton.type = 'button';
      logoutButton.dataset.action = 'logout';
      logoutButton.title = LOGOUT_TITLE;
      logoutButton.addEventListener('click', function (event) {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
        return logout();
      });
      hello.appendChild(logoutButton);
      screen.appendChild(hello);

      // 0. Действия по правам: те же экраны, что и раньше, но под рукой.
      const actions = actionsBlock();
      if (actions) screen.appendChild(actions);

      if (!onlineNow()) screen.appendChild(el('div', 'lobby-offline', OFFLINE_NOTE));
      if (state.error) screen.appendChild(el('div', 'lobby-error', state.error));

      // 1. Открытые смены.
      const shifts = el('div', 'lobby-block lobby-shifts');
      shifts.appendChild(sectionTitle('Открытые смены'));
      if (!state.shifts.length) {
        shifts.appendChild(el('div', 'lobby-empty', state.loading ? 'Загружаем смены…' : 'Открытых смен сейчас нет.'));
      } else {
        state.shifts.forEach(row => shifts.appendChild(shiftCard(row)));
      }
      screen.appendChild(shifts);

      // 2. Заявки больше не рисуются отдельным блоком: состояние ожидания и
      // отзыв живут в карточке смены (решение владельца 01.12.2026).

      // 3. Заявки в мои смены — только тем, кто может решать.
      if (canSeeIncoming() && state.incoming.length) {
        const incoming = el('div', 'lobby-block lobby-incoming');
        incoming.appendChild(sectionTitle('Заявки в мои смены'));
        state.incoming.forEach(row => incoming.appendChild(incomingRow(row)));
        screen.appendChild(incoming);
      }

      // 4. Разделы без смены.
      const sections = el('div', 'lobby-block lobby-sections');
      sections.appendChild(sectionTitle('Без смены'));
      const grid = el('div', 'lobby-sections-grid');
      sectionsForRole().forEach(item => {
        const chip = el('button', 'lobby-section-btn', item.icon + ' ' + item.label);
        chip.type = 'button';
        chip.dataset.section = item.id;
        chip.addEventListener('click', function () { return onSection(item.id); });
        grid.appendChild(chip);
      });
      sections.appendChild(grid);
      sections.appendChild(el('div', 'lobby-closed-note', NO_SHIFT_NOTE));
      screen.appendChild(sections);

      if (mount) {
        clear(mount);
        mount.appendChild(screen);
        // Видимость решает applyVisibility(): если человек уже в смене,
        // обновление списка не должно выбрасывать его из рабочего экрана.
        mount.hidden = state.visible !== true;
      }
      renderHeader();
      return screen;
    }

    // ---------- действия ----------

    // Выход из аккаунта. Вопрос — общим окном подтверждения приложения, само
    // действие — существующим handleLogout(): второго понятия выхода нет.
    async function logout() {
      const run = typeof config.onLogout === 'function' ? config.onLogout : null;
      if (!run) {
        notify('Выход недоступен. Обновите страницу и повторите.', true);
        return false;
      }
      const ok = await ask('Выйти из аккаунта', LOGOUT_QUESTION, 'Выйти', 'Отмена', true);
      if (!ok) return false;
      try { run(); } catch (_) { notify('Не удалось выйти. Обновите страницу и повторите.', true); return false; }
      return true;
    }

    function reportFailure(result, fallback) {
      let message = fallback || 'Не получилось. Попробуйте ещё раз.';
      if (describeError) {
        try { message = describeError(result) || message; } catch (_) { /* текст-заглушка */ }
      }
      notify(message, true);
    }

    function changed() {
      try { onChanged(); } catch (_) { /* обновление экрана не критично */ }
      render();
    }

    function markPending(shiftId) {
      const row = findShift(shiftId);
      if (row) row.joinState = 'pending';
      if (!state.myRequests.some(item => shiftIdOf(item) === shiftId)) {
        state.myRequests.push(Object.assign({}, row || {}, {
          shiftId: shiftId, status: 'pending', requestedAt: new Date(Number(now()) || 0).toISOString()
        }));
      }
      changed();
    }

    async function sendCommand(kind, settings) {
      if (!transport || typeof transport.command !== 'function') {
        return { ok: false, code: 'transport-unavailable' };
      }
      return transport.command(Object.assign({
        operationId: operationId(kind),
        protocolVersion: PROTOCOL_VERSION
      }, settings));
    }

    function commandPath(shiftId, suffix) {
      return '/api/v2/shifts/' + encodeURIComponent(shiftId) + '/join-requests' + (suffix || '');
    }

    async function requestJoin(row) {
      const shiftId = shiftIdOf(row);
      if (!shiftId) return { ok: false, code: 'invalid-shift' };
      if (!onlineNow()) {
        if (!journal || typeof journal.enqueue !== 'function') {
          notify('Нет связи: заявку можно отправить только при подключении.', true);
          return { ok: false, code: 'offline' };
        }
        const queued = journal.enqueue({
          shiftId: shiftId,
          operationId: operationId('join'),
          commandType: 'join-request',
          protocolVersion: PROTOCOL_VERSION,
          body: {},
          expectedRevisions: {},
          createdAt: Number(now()) || 1
        });
        if (!queued || queued.ok !== true) {
          notify('Не удалось сохранить заявку. Попробуйте ещё раз.', true);
          return { ok: false, code: 'queue-failed' };
        }
        markPending(shiftId);
        notify(OFFLINE_NOTE, false);
        return { ok: true, queued: true };
      }
      state.loading = true;
      const result = await sendCommand('join', { method: 'POST', path: commandPath(shiftId), shiftId: shiftId, body: {} });
      state.loading = false;
      if (!result || result.ok !== true) {
        reportFailure(result, 'Не удалось отправить заявку.');
        return result || { ok: false };
      }
      markPending(shiftId);
      notify('Заявка отправлена. Ждём решения хозяина смены.', false);
      return result;
    }

    async function withdrawRequest(request) {
      const shiftId = shiftIdOf(request);
      if (!shiftId) return { ok: false, code: 'invalid-shift' };
      if (!onlineNow()) {
        notify('Нет связи: отозвать заявку можно только при подключении.', true);
        return { ok: false, code: 'offline' };
      }
      const ok = await ask('Отозвать заявку', withdrawQuestion(request), 'Отозвать', 'Отмена', true);
      if (!ok) return { ok: false, cancelled: true };
      const result = await sendCommand('withdraw', { method: 'DELETE', path: commandPath(shiftId), shiftId: shiftId, body: {} });
      if (!result || result.ok !== true) {
        reportFailure(result, 'Не удалось отозвать заявку.');
        return result || { ok: false };
      }
      state.myRequests = state.myRequests.filter(item => shiftIdOf(item) !== shiftId);
      const row = findShift(shiftId);
      if (row) row.joinState = 'can-request';
      changed();
      notify('Заявка отозвана.', false);
      return result;
    }

    async function approveRequest(request) {
      const shiftId = request.shiftId || shiftIdOf(request.shift || {});
      if (!shiftId) return { ok: false, code: 'invalid-shift' };
      if (!onlineNow()) {
        notify('Нет связи: одобрить заявку можно только при подключении.', true);
        return { ok: false, code: 'offline' };
      }
      const ok = await ask('Одобрить заявку', approveQuestion(request), 'Добавить', 'Отмена', false);
      if (!ok) return { ok: false, cancelled: true };
      const result = await sendCommand('approve', {
        method: 'POST',
        path: commandPath(shiftId, '/' + encodeURIComponent(request.uid || '') + '/approve'),
        shiftId: shiftId,
        body: {}
      });
      if (!result || result.ok !== true) {
        reportFailure(result, 'Не удалось одобрить заявку.');
        return result || { ok: false };
      }
      state.incoming = state.incoming.filter(item => (item.uid || '') !== (request.uid || ''));
      changed();
      notify('Заявка одобрена.', false);
      return result;
    }

    async function rejectRequest(request, scope) {
      const shiftId = request.shiftId || shiftIdOf(request.shift || {});
      if (!shiftId) return { ok: false, code: 'invalid-shift' };
      if (!onlineNow()) {
        notify('Нет связи: отклонить заявку можно только при подключении.', true);
        return { ok: false, code: 'offline' };
      }
      const wide = scope === 'shift';
      const ok = await ask(
        wide ? 'Отклонить до конца смены' : 'Отклонить заявку',
        rejectQuestion(request, wide ? 'shift' : 'now'),
        wide ? 'Отклонить до конца смены' : 'Отклонить',
        'Отмена',
        true
      );
      if (!ok) return { ok: false, cancelled: true };
      const result = await sendCommand('reject', {
        method: 'POST',
        path: commandPath(shiftId, '/' + encodeURIComponent(request.uid || '') + '/reject'),
        shiftId: shiftId,
        body: { scope: wide ? 'shift' : 'now' }
      });
      if (!result || result.ok !== true) {
        reportFailure(result, 'Не удалось отклонить заявку.');
        return result || { ok: false };
      }
      state.incoming = state.incoming.filter(item => (item.uid || '') !== (request.uid || ''));
      changed();
      notify(wide ? 'Заявка отклонена до конца смены.' : 'Заявка отклонена.', false);
      return result;
    }

    async function leaveActiveShift(shift) {
      if (onLeaveShift) return onLeaveShift(shift);
      const me = currentUser();
      if (!isNonEmptyString(me.uid)) return { ok: false, code: 'no-user' };
      return sendCommand('leave', {
        method: 'DELETE',
        path: '/api/v2/shifts/' + encodeURIComponent(shiftIdOf(shift)) + '/members/' + encodeURIComponent(me.uid),
        shiftId: shiftIdOf(shift),
        body: {}
      });
    }

    // Вход в смену: участник открывает её, старший прораб входит командой
    // участия, остальные отправляют заявку. Администратор работает без записи.
    async function joinShift(row) {
      const button = buttonFor(row);
      if (button.enabled !== true) return { ok: false, code: 'join-unavailable' };
      if (button.action === 'open') {
        onOpenShift(row);
        return { ok: true, opened: true };
      }
      if (button.action === 'bypass') {
        const me = currentUser();
        if (me.role === 'admin') {
          onOpenShift(row);
          return { ok: true, opened: true };
        }
        const shiftId = shiftIdOf(row);
        const result = await sendCommand('join-bypass', {
          method: 'POST',
          path: '/api/v2/shifts/' + encodeURIComponent(shiftId) + '/members',
          shiftId: shiftId,
          body: { uid: me.uid }
        });
        if (!result || result.ok !== true) {
          reportFailure(result, 'Не удалось войти в смену.');
          return result || { ok: false };
        }
        onOpenShift(row);
        return result;
      }
      return requestJoin(row);
    }

    // «Сменить смену»: из открытой смены — только после крупного
    // подтверждения, иначе человек потерял бы текущую смену молча.
    async function switchTo(row) {
      const current = activeShift();
      if (current && shiftIdOf(current) !== shiftIdOf(row)) {
        const ok = await ask('Сменить смену', switchQuestion(current, row), 'Выйти и войти', 'Остаться', true);
        if (!ok) return { ok: false, cancelled: true };
        const left = await leaveActiveShift(current);
        if (!left || left.ok !== true) {
          reportFailure(left, 'Не удалось выйти из текущей смены.');
          return left || { ok: false };
        }
        state.activeShiftId = null;
      }
      return joinShift(row);
    }

    function onShiftAction(row) {
      const button = buttonFor(row);
      if (button.enabled !== true) return Promise.resolve({ ok: false, code: 'join-unavailable' });
      if (activeShift() && shiftIdOf(row) !== activeShiftIdOf()) return switchTo(row);
      return joinShift(row);
    }

    // ---------- данные ----------

    function setShifts(rows) {
      // Каждая строка — своя копия: лобби меняет у неё `joinState` (заявка
      // отправлена, отозвана), и общий объект списка смен не должен из-за
      // этого меняться у того, кто его передал.
      state.shifts = Array.isArray(rows)
        ? rows.filter(isRecord).map(row => Object.assign({}, row))
        : [];
      state.ready = true;
      // Ожидающие заявки видны и без отдельного ответа: сервер отдаёт их в
      // списке состоянием `pending`.
      state.myRequests = state.shifts
        .filter(row => joinStateOf(row) === 'pending')
        .map(row => Object.assign({}, row, { status: 'pending' }));
      applyVisibility();
      renderHeader();
      // Первый список открывает лобби — сразу рисуем его содержимое, иначе
      // человек видел бы пустую панель до следующего события.
      if (state.visible) render();
      return state.shifts;
    }

    function setMyRequests(rows) {
      state.myRequests = Array.isArray(rows) ? rows.filter(isRecord).slice() : [];
      return state.myRequests;
    }

    function setIncoming(rows) {
      const next = Array.isArray(rows) ? rows.filter(isRecord).slice() : [];
      const previous = new Set(state.incoming.map(item => String(item.uid || '') + '/' + String(item.shiftId || '')));
      state.incoming = next;
      renderHeader();
      if (typeof config.onIncoming === 'function') {
        for (const item of next) {
          const key = String(item.uid || '') + '/' + String(item.shiftId || '');
          if (!previous.has(key)) {
            try { config.onIncoming(item); } catch (_) { /* окно не критично для списка */ }
          }
        }
      }
      return state.incoming;
    }

    async function refreshIncoming() {
      if (typeof config.fetchIncoming !== 'function' || !canSeeIncoming()) return state.incoming;
      try {
        const rows = await config.fetchIncoming(state.shifts);
        if (Array.isArray(rows)) setIncoming(rows);
      } catch (_) { /* заявки не критичны для списка смен */ }
      return state.incoming;
    }

    function setActiveShift(shiftId) {
      state.activeShiftId = isNonEmptyString(shiftId) ? shiftId : null;
      // Вошёл в смену — «ушёл в раздел» больше не действует: когда смена
      // закроется, приветственный экран вернётся сам.
      if (state.activeShiftId) state.browsing = false;
      applyVisibility();
      renderHeader();
    }

    // Действующий набор разделов роли (этап 3). Ошибка или старый сервер — не
    // повод ломать экран: остаётся резервный список по правам (state.sections
    // = null). Поэтому здесь нет ни всплывающих ошибок, ни пустого экрана.
    async function refreshSections() {
      if (!transport || typeof transport.readLobbySections !== 'function') {
        state.sections = null;
        return { ok: false, code: 'transport-unavailable' };
      }
      let result;
      try {
        result = await transport.readLobbySections();
      } catch (_) {
        state.sections = null;
        if (state.visible) render();
        return { ok: false, code: 'sections-failed' };
      }
      if (!result || result.ok !== true || !Array.isArray(result.sections)) {
        state.sections = null;
        state.sectionsRevision = null;
        if (state.visible) render();
        return result || { ok: false };
      }
      state.sections = result.sections.slice();
      state.sectionsRevision = Number.isSafeInteger(result.revision) ? result.revision : null;
      if (state.visible) render();
      return result;
    }

    async function refreshShifts() {
      if (!transport || typeof transport.listShifts !== 'function') {
        return { ok: false, code: 'transport-unavailable' };
      }
      state.loading = true;
      state.error = '';
      let result;
      try {
        result = await transport.listShifts({});
      } catch (error) {
        state.loading = false;
        state.error = 'Не удалось загрузить смены. Проверьте связь.';
        // Список не пришёл — но приветственный экран всё равно нужен: иначе
        // человек оставался бы на старом экране «Смена не начата».
        state.ready = true;
        applyVisibility();
        render();
        return { ok: false, code: 'list-failed' };
      }
      state.loading = false;
      if (!result || result.ok !== true) {
        state.error = onlineNow() ? 'Не удалось загрузить смены.' : OFFLINE_NOTE;
        state.ready = true;
        applyVisibility();
        render();
        return result || { ok: false };
      }
      setShifts(result.items || []);
      await refreshIncoming();
      applyVisibility();
      render();
      return result;
    }

    // Смены и разделы грузятся параллельно, но наружу refresh() отдаёт
    // результат только после обоих ответов: тест и вызов «обнови экран»
    // видят уже цельный экран.
    async function refresh() {
      const sectionsTask = refreshSections();
      try {
        return await refreshShifts();
      } finally {
        await sectionsTask;
      }
    }

    // ---------- видимость и жизнь ----------

    function show() {
      state.visible = true;
      state.browsing = false;
      if (mount) mount.hidden = false;
      renderReturnButton();
      notifyVisibility(true);
    }

    // Скрыть по делу: вход в смену, переход в раздел. Отдельно от «ещё не
    // готово» — такой вызов не должен возвращать лобби на следующем опросе.
    function dismiss() {
      state.visible = false;
      if (mount) mount.hidden = true;
      renderReturnButton();
      notifyVisibility(false);
    }

    // Совместимость: прежнее имя скрытия экрана.
    function hide() {
      dismiss();
    }

    // Переход в раздел: человек сам ушёл с приветственного экрана, поэтому
    // фоновый опрос списка не должен возвращать лобби поверх раздела.
    function browseAway() {
      state.browsing = true;
      dismiss();
    }

    // Лобби — приветственный экран, но не «первый любой ценой»: участник
    // открытой смены после обновления страницы остаётся на рабочем экране
    // (решение владельца 01.12.2026). Видимость меняют только явные действия:
    // вход в смену, «Сменить смену», переход в раздел и кнопка «← Лобби».
    // Когда смена закрылась, приветственный экран возвращается сам — как и
    // обещает окно закрытия смены.
    function applyVisibility() {
      if (config.autoShow === false) return;
      // До входа в аккаунт лобби не показываем: поверх ещё не загруженного
      // приложения мелькал бы пустой экран.
      if (!isNonEmptyString(currentUser().uid)) {
        dismiss();
        return;
      }
      // Ожидающий подтверждения или отключённый видит только запрет: список
      // смен для него может не прийти вовсе, поэтому готовности не ждём.
      if (accountBlocked()) {
        if (state.visible !== true) show();
        else render();
        return;
      }
      if (state.ready !== true) {
        dismiss();
        return;
      }
      if (state.visible === true) return;
      if (state.browsing === true) return;
      // Участник открытой смены (в том числе хозяин своей) после обновления
      // страницы возвращается на рабочий экран, а не в приветственный список
      // (решение владельца 01.12.2026). Лобби открывают только явные
      // действия: «Сменить смену» и «← Лобби».
      if (isNonEmptyString(activeShiftIdOf())) return;
      const member = memberShift();
      if (member) {
        state.autoShown = true;
        onOpenShift(member);
        return;
      }
      state.autoShown = true;
      show();
    }

    function popupHost() {
      return config.popupMount || mount || null;
    }

    function closePopup() {
      const node = state.popup;
      state.popup = null;
      if (node && node.parentNode) node.parentNode.removeChild(node);
    }

    // Всплывающее окно хозяину: «Иван просится в смену».
    function notifyRequest(request) {
      if (!isRecord(request) || !canDecideRequest(request, currentUser())) return null;
      const host = popupHost();
      if (!host) return null;
      closePopup();
      const box = el('div', 'lobby-popup');
      box.appendChild(el('div', 'lobby-popup-title', personName(request) + ' просится в смену'));
      box.appendChild(el('div', 'lobby-popup-note',
        shiftName(request.shift || findShift(request.shiftId) || request)));
      const actions = el('div', 'lobby-popup-actions');

      const approve = el('button', 'lobby-btn lobby-btn-ok', 'Одобрить');
      approve.type = 'button';
      approve.dataset.action = 'approve';
      approve.addEventListener('click', function () { closePopup(); return approveRequest(request); });
      actions.appendChild(approve);

      const reject = el('button', 'lobby-btn lobby-btn-ghost', 'Отклонить');
      reject.type = 'button';
      reject.dataset.action = 'reject-now';
      reject.addEventListener('click', function () { closePopup(); return rejectRequest(request, 'now'); });
      actions.appendChild(reject);

      const later = el('button', 'lobby-btn lobby-btn-ghost', 'Позже');
      later.type = 'button';
      later.dataset.action = 'later';
      later.addEventListener('click', closePopup);
      actions.appendChild(later);

      box.appendChild(actions);
      host.appendChild(box);
      state.popup = box;
      return box;
    }

    function onShiftsEvent(event) {
      const detail = event && event.detail;
      if (detail && Array.isArray(detail.items)) {
        setShifts(detail.items);
        applyVisibility();
        if (state.visible) render();
        refreshIncoming().then(function () { if (state.visible) render(); });
      }
    }

    function onOnline() {
      state.offline = false;
      renderHeader();
      if (state.visible) render();
    }

    function onOffline() {
      state.offline = true;
      renderHeader();
      if (state.visible) render();
    }

    let started = false;
    function onReturnClick() {
      // «← Лобби» возвращает ровно туда, откуда ушли: в приветственный экран.
      // Приложение само гасит полноэкранные разделы (табель) через onReturn.
      if (typeof config.onReturn === 'function') {
        try { config.onReturn(); } catch (_) { /* экран закроется сам */ }
      }
      show();
      render();
    }
    function start() {
      if (started) return api;
      started = true;
      // Экран публикует себя приложению: навигация спрашивает действующий
      // лобби, даже если создала его не она (проверки, встраивание).
      if (root && typeof root === 'object') root.__wtLobby = api;
      if (typeof root.addEventListener === 'function') {
        root.addEventListener('samosval-working-test-shifts', onShiftsEvent);
        root.addEventListener('online', onOnline);
        root.addEventListener('offline', onOffline);
      }
      if (returnMount && typeof returnMount.addEventListener === 'function') {
        returnMount.addEventListener('click', onReturnClick);
      }
      renderHeader();
      applyVisibility();
      if (state.visible) render();
      return api;
    }

    function destroy() {
      if (!started) return;
      started = false;
      if (root && root.__wtLobby === api) { try { delete root.__wtLobby; } catch (_) { root.__wtLobby = null; } }
      if (typeof root.removeEventListener === 'function') {
        root.removeEventListener('samosval-working-test-shifts', onShiftsEvent);
        root.removeEventListener('online', onOnline);
        root.removeEventListener('offline', onOffline);
      }
      if (returnMount && typeof returnMount.removeEventListener === 'function') {
        returnMount.removeEventListener('click', onReturnClick);
      }
      closePopup();
      hide();
    }

    const api = {
      start: start,
      destroy: destroy,
      render: render,
      renderHeader: renderHeader,
      refresh: refresh,
      refreshSections: refreshSections,
      setShifts: setShifts,
      setMyRequests: setMyRequests,
      setIncoming: setIncoming,
      refreshIncoming: refreshIncoming,
      setActiveShift: setActiveShift,
      show: show,
      hide: hide,
      dismiss: dismiss,
      browseAway: browseAway,
      // Пока лобби открыто или активной смены нет, Линия и рейсы недоступны:
      // человек ещё не выбрал смену. Решение принимает экран, навигация
      // только спрашивает. Остальные вкладки работают всегда.
      // Настройка главная: раздел, включённый администратором, открывается
      // даже без права в матрице прав (кроме админки). Навигация спрашивает
      // это у экрана, чтобы плитка вела в настоящий раздел, а не в «Нет
      // доступа».
      allowsTab: function (name) {
        const map = { archive: 'directories', report: 'history', admin: 'admin' };
        const section = map[name];
        if (!section || section === 'admin') return false;
        const list = Array.isArray(state.sections) ? state.sections : null;
        return !!list && list.indexOf(section) >= 0;
      },
      blocksTab: function (name) {
        if (name !== 'line') return false;
        if (state.visible === true) return true;
        return !isNonEmptyString(activeShiftIdOf());
      },
      isBlocked: accountBlocked,
      actions: actionsForRole,
      returnButton: renderReturnButton,
      renderReturnButton: renderReturnButton,
      notifyRequest: notifyRequest,
      logout: logout,
      closePopup: closePopup,
      switchTo: switchTo,
      // Меню аккаунта в шапке (05-authentication.js): «Выйти с линии» должно
      // видеть текущую смену и пользоваться тем же путём выхода, что и
      // «Сменить смену», — второго способа не появляется.
      activeShift: activeShift,
      leaveActiveShift: leaveActiveShift,
      // Выйти из смены сервер разрешает хозяину, старшему прорабу и
      // администратору (canCloseShift). Меню аккаунта спрашивает это здесь,
      // чтобы не показывать обычному участнику пункт, который сервер отклонит.
      canLeaveShift: function () {
        const shift = activeShift();
        if (!shift) return false;
        const me = currentUser();
        if (me.role === 'admin' || me.role === 'senior_foreman') return true;
        return isNonEmptyString(me.uid) && ownerUidOf(shift) === me.uid;
      },
      joinShift: joinShift,
      requestJoin: requestJoin,
      withdraw: withdrawRequest,
      approve: approveRequest,
      reject: rejectRequest,
      buttonFor: buttonFor,
      state: function () {
        return {
          shifts: state.shifts.slice(),
          myRequests: state.myRequests.slice(),
          incoming: state.incoming.slice(),
          activeShiftId: activeShiftIdOf(),
          offline: !onlineNow(),
          visible: state.visible,
          browsing: state.browsing,
          sections: Array.isArray(state.sections) ? state.sections.slice() : null
        };
      }
    };
    return api;
  }

  // Передача смены другому участнику: выбор участника делает экран, здесь —
  // крупное окно с точным текстом дизайна и сама команда. Без подтверждения
  // команда не уходит; об успехе сообщаем простым «Смена передана».
  function createOwnerTransfer(options) {
    const config = options || {};
    const management = config.management;
    const confirm = typeof config.confirm === 'function' ? config.confirm : null;
    const notify = typeof config.notify === 'function' ? config.notify : function () {};

    function canOffer(row) {
      if (!management || typeof management.canTransferOwner !== 'function') return false;
      try { return management.canTransferOwner(row) === true; } catch (_) { return false; }
    }

    async function confirmAndTransfer(shiftRow, member) {
      if (!canOffer(shiftRow)) return { ok: false, code: 'not-shift-owner' };
      const shiftId = shiftIdOf(shiftRow);
      if (!shiftId) return { ok: false, code: 'invalid-shift-id' };
      const uid = member && isNonEmptyString(member.uid) ? member.uid : '';
      if (!uid) return { ok: false, code: 'invalid-owner-target' };
      const ok = await askConfirm(
        confirm,
        'Передать смену',
        transferQuestion(shiftRow, member.displayName || member.name || ''),
        'Передать',
        'Отмена',
        false
      );
      if (!ok) return { ok: false, cancelled: true };
      if (typeof management.transferOwner !== 'function') return { ok: false, code: 'transport-unavailable' };
      const result = await management.transferOwner({ shiftId: shiftId, uid: uid });
      if (result && result.ok === true) {
        notify('Смена передана', false);
      } else {
        const message = typeof management.describe === 'function' ? management.describe(result) : '';
        notify(message || 'Не удалось передать смену. Попробуйте ещё раз.', true);
      }
      return result || { ok: false };
    }

    return { canOffer, confirmAndTransfer };
  }

  root.WorkingTestLobby = Object.freeze({
    createLobby: createLobby,
    createOwnerTransfer: createOwnerTransfer,
    buttonFor: buttonFor,
    joinStateOf: joinStateOf,
    canDecideRequest: canDecideRequest,
    shiftName: shiftName,
    roleLabel: roleLabel,
    accusative: accusative,
    dative: dative,
    transferQuestion: transferQuestion,
    switchQuestion: switchQuestion,
    approveQuestion: approveQuestion,
    rejectQuestion: rejectQuestion,
    withdrawQuestion: withdrawQuestion,
    JOIN_STATES: JOIN_STATES,
    BUTTONS: BUTTONS
  });
})(typeof window !== 'undefined' ? window : globalThis);
