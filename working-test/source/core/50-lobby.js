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
  const UNKNOWN_OBJECT = 'Объект не указан';
  const UNKNOWN_DATE = 'Дата не указана';
  const UNKNOWN_TYPE = 'Тип смены не указан';
  const UNKNOWN_PERSON = 'Без имени';
  const UNKNOWN_SHIFT = 'Смена не указана';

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
    const activeShiftIdOf = typeof config.activeShiftId === 'function'
      ? config.activeShiftId : function () { return state.activeShiftId; };

    const state = {
      shifts: [],
      myRequests: [],
      incoming: [],
      activeShiftId: null,
      offline: false,
      loading: false,
      error: '',
      visible: false,
      ready: false,
      manualOpen: false,
      popup: null
    };
    let sequence = 0;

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

    function hasTab(tab) {
      if (typeof config.hasTab === 'function') return config.hasTab(tab) === true;
      const me = currentUser();
      if (me.role === 'admin') return true;
      if (tab === 'timesheet') return me.role === 'foreman' || me.role === 'senior_foreman';
      if (tab === 'archive' || tab === 'report') return me.role === 'senior_foreman' || me.role === 'foreman';
      return false;
    }

    function sectionsForRole() {
      const me = currentUser();
      const list = [];
      if (config.gamesEnabled !== false) list.push({ id: 'games', label: 'Игры', icon: '🎮' });
      if (hasTab('timesheet')) list.push({ id: 'timesheet', label: 'Табель прошлых смен', icon: '▦' });
      if (hasTab('archive')) list.push({ id: 'archive', label: 'Справочники', icon: '🗄' });
      if (hasTab('report')) list.push({ id: 'history', label: 'История', icon: '🕘' });
      list.push({ id: 'settings', label: 'Настройки', icon: '⚙️' });
      if (me.role === 'admin') list.push({ id: 'admin', label: 'Админка', icon: '👑' });
      return list;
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
      if (button.state === 'member' && shiftIdOf(row) === activeShiftIdOf()) {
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

    function renderHeader() {
      if (!headerMount) return null;
      clear(headerMount);
      const shift = activeShift();
      const indicator = el('div', 'lobby-header-indicator',
        shift ? objectNameOf(shift) + ' · ' + (SHIFT_TYPE_LABELS[shiftTypeOf(shift)] || UNKNOWN_TYPE)
          : 'Смена не выбрана');
      headerMount.appendChild(indicator);

      const pending = pendingIncoming();
      if (pending.length) {
        const badge = el('button', 'lobby-header-badge', String(pending.length));
        badge.type = 'button';
        badge.title = 'Заявки в мои смены';
        badge.addEventListener('click', function () {
          show();
          render();
        });
        headerMount.appendChild(badge);
      }

      if (shift) {
        const change = el('button', 'lobby-btn lobby-btn-ghost lobby-header-change', 'Сменить смену');
        change.type = 'button';
        change.addEventListener('click', function () {
          show();
          render();
        });
        headerMount.appendChild(change);
      }
      // «Кто онлайн» стоит рядом со «Сменить смену»: экран открывается поверх
      // текущего, поэтому человек не теряет ни смену, ни рабочий экран.
      const online = el('button', 'lobby-btn lobby-btn-ghost lobby-header-online', 'Кто онлайн');
      online.type = 'button';
      online.dataset.action = 'online';
      online.addEventListener('click', function () { return openOnline(); });
      headerMount.appendChild(online);
      headerMount.hidden = false;
      return headerMount;
    }

    function render() {
      const screen = el('div', 'lobby-screen-inner');
      const me = currentUser();

      const hello = el('div', 'lobby-hello');
      hello.appendChild(el('div', 'lobby-hello-title',
        'Здравствуйте' + (isNonEmptyString(me.displayName) ? ', ' + me.displayName : '')));
      hello.appendChild(el('div', 'lobby-hello-role', roleLabel(me.role)));
      screen.appendChild(hello);

      // Вход в экран «Кто сейчас онлайн»: он открывается поверх лобби и
      // закрывается обратно в лобби (design §«Этап 2 → Экран»).
      const onlineEntry = el('button', 'lobby-btn lobby-btn-ghost lobby-online-open', 'Кто онлайн');
      onlineEntry.type = 'button';
      onlineEntry.dataset.action = 'online';
      onlineEntry.addEventListener('click', function () { return openOnline(); });
      screen.appendChild(onlineEntry);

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

      // 2. Мои заявки.
      if (state.myRequests.length) {
        const mine = el('div', 'lobby-block lobby-my-requests');
        mine.appendChild(sectionTitle('Мои заявки'));
        state.myRequests.forEach(row => mine.appendChild(requestRow(row)));
        screen.appendChild(mine);
      }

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
      state.shifts = Array.isArray(rows) ? rows.filter(isRecord).slice() : [];
      state.ready = true;
      // Ожидающие заявки видны и без отдельного ответа: сервер отдаёт их в
      // списке состоянием `pending`.
      state.myRequests = state.shifts
        .filter(row => joinStateOf(row) === 'pending')
        .map(row => Object.assign({}, row, { status: 'pending' }));
      applyVisibility();
      renderHeader();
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
      applyVisibility();
      renderHeader();
    }

    async function refresh() {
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
        render();
        return { ok: false, code: 'list-failed' };
      }
      state.loading = false;
      if (!result || result.ok !== true) {
        state.error = onlineNow() ? 'Не удалось загрузить смены.' : OFFLINE_NOTE;
        render();
        return result || { ok: false };
      }
      setShifts(result.items || []);
      await refreshIncoming();
      applyVisibility();
      render();
      return result;
    }

    // ---------- видимость и жизнь ----------

    function show() {
      state.visible = true;
      state.manualOpen = true;
      if (mount) mount.hidden = false;
    }

    function hide() {
      state.visible = false;
      state.manualOpen = false;
      if (mount) mount.hidden = true;
    }

    // Участник открытой смены сразу работает в ней: лобби остаётся только
    // для случая «смены нет» или явного «Сменить смену».
    function applyVisibility() {
      if (config.autoShow === false) return;
      // До первого ответа сервера и до входа в аккаунт лобби не показываем:
      // иначе поверх ещё не загруженного приложения мелькал бы пустой экран.
      if (!isNonEmptyString(currentUser().uid) || state.ready !== true) {
        hide();
        return;
      }
      // «Сменить смену» открывает лобби вручную: следующий опрос списка не
      // должен закрывать его обратно, пока человек сам не выбрал смену.
      if (state.manualOpen === true) {
        show();
        return;
      }
      const hasActive = Boolean(activeShiftIdOf()) || Boolean(memberShift());
      if (hasActive) hide();
      else show();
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
    function start() {
      if (started) return api;
      started = true;
      if (typeof root.addEventListener === 'function') {
        root.addEventListener('samosval-working-test-shifts', onShiftsEvent);
        root.addEventListener('online', onOnline);
        root.addEventListener('offline', onOffline);
      }
      renderHeader();
      applyVisibility();
      if (state.visible) render();
      return api;
    }

    function destroy() {
      if (!started) return;
      started = false;
      if (typeof root.removeEventListener === 'function') {
        root.removeEventListener('samosval-working-test-shifts', onShiftsEvent);
        root.removeEventListener('online', onOnline);
        root.removeEventListener('offline', onOffline);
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
      setShifts: setShifts,
      setMyRequests: setMyRequests,
      setIncoming: setIncoming,
      refreshIncoming: refreshIncoming,
      setActiveShift: setActiveShift,
      show: show,
      hide: hide,
      notifyRequest: notifyRequest,
      closePopup: closePopup,
      switchTo: switchTo,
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
          visible: state.visible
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
