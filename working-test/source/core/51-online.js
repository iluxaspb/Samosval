// Экран «Кто сейчас онлайн»: группы по открытым сменам и люди вне смены
// (design §«Этап 2. Экран "Кто сейчас онлайн"», решение владельца 30.11.2026).
//
// Клиент ничего не решает сам: кто онлайн, кого видно и в какой смене человек
// работает — это приходит с сервера (GET /api/v2/presence/overview). Экран
// только раскладывает ответ по группам, считает онлайновых для подписи группы,
// общее число людей для значка связи (уникальные люди, а не строки смен)
// и рисует строки «Иван · Прораб · онлайн» / «Пётр · Мастер · был в 12:40».
// Наблюдателя и права видимости фильтрует сервер — здесь таких правил нет.
//
// Обновление: при открытии, при возврате приложения в активное состояние и
// раз в 45 секунд, пока экран открыт. Отдельно, пока приложение открыто,
// отправляется heartbeat (POST /api/v2/presence/heartbeat): по нему сервер
// понимает, что человек ещё в приложении. Без сети оба запроса молча
// пропускаются — без ошибок в консоли; экран показывает «Не удалось обновить
// список» и кнопку «Повторить».
//
// Экран компактный: плотные строки, только переменные темы (--bg/--card/
// --text/--muted/--border/--primary/--success/--danger), поэтому он читается
// и на светлой, и на тёмной теме. Цвет точки не единственный признак: рядом
// всегда стоит текст «онлайн» или «был в 12:40».
//
// Файл — classic script (IIFE → globalThis). DOM, сеть, время и таймеры
// инжектируются, поэтому правила раскладки проверяются фейковым DOM без
// браузера и без сети.
(function (root) {
  'use strict';

  const REFRESH_MS = 45000;
  const HEARTBEAT_MS = 45000;
  const PRESENCE_FORMAT = 'samosval-presence-overview';
  const PRESENCE_VERSION = 1;
  const SHIFT_KIND_LABELS = { day: 'День', night: 'Ночь' };
  const ROLE_LABELS = {
    admin: 'Администратор',
    senior_foreman: 'Старший прораб',
    foreman: 'Прораб',
    master: 'Мастер',
    lopater: 'Лопатер',
    viewer: 'Наблюдатель'
  };
  const ERROR_TEXT = 'Не удалось обновить список';
  const RETRY_LABEL = 'Повторить';
  const LOADING_TEXT = 'Обновляем список…';
  const EMPTY_TEXT = 'Сейчас никого нет в сети.';
  const OUTSIDE_TITLE = 'Вне смены';
  const UNKNOWN_OBJECT = 'Объект не указан';
  const UNKNOWN_PERSON = 'Без имени';
  const UNKNOWN_ROLE = 'Участник';
  const NEVER_SEEN = 'не заходил';
  // Люди в смене (решение владельца 01.12.2026): хозяин добавляет и убирает
  // участников и передаёт смену прямо в этом листе. Тексты короткие и без
  // кодов сервера: человек читает, что произошло и что делать дальше.
  const RIGHT_SAVE_ERROR = 'Не удалось сохранить права';
  const PEOPLE_LOAD_ERROR = 'Не удалось загрузить список людей';
  const PEOPLE_ADD_ERROR = 'Не удалось добавить человека в смену';
  const PEOPLE_REMOVE_ERROR = 'Не удалось убрать человека из смены';
  const PEOPLE_TRANSFER_ERROR = 'Не удалось передать смену';
  const ADD_MEMBER_LABEL = '+ Добавить человека';
  const HIDE_ADD_LABEL = 'Скрыть добавление';

  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
  }

  function pad2(value) {
    return (value < 10 ? '0' : '') + String(value);
  }

  // '2026-12-01' → '01.12' — в заголовке группы год не нужен.
  function dateShort(value) {
    if (!isNonEmptyString(value)) return '';
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    return match ? match[3] + '.' + match[2] : value;
  }

  function dateOf(date) {
    return pad2(date.getDate()) + '.' + pad2(date.getMonth() + 1);
  }

  function sameDay(left, right) {
    return left.getFullYear() === right.getFullYear()
      && left.getMonth() === right.getMonth()
      && left.getDate() === right.getDate();
  }

  // «был в 12:40» — время последнего обновления на сервере. Если это было не
  // сегодня, добавляем дату: «был 30.11 в 12:40». Не заходил ни разу —
  // «не заходил».
  function lastSeenText(lastSeenAt, nowMs) {
    const ms = Number(lastSeenAt);
    if (!Number.isFinite(ms) || ms <= 0) return NEVER_SEEN;
    const at = new Date(ms);
    if (Number.isNaN(at.getTime())) return NEVER_SEEN;
    const current = new Date(Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Number(nowMs) : Date.now());
    const time = pad2(at.getHours()) + ':' + pad2(at.getMinutes());
    return sameDay(at, current) ? 'был в ' + time : 'был ' + dateOf(at) + ' в ' + time;
  }

  // Подпись человека: текст обязателен, цвет точки — только дополнение.
  function presenceText(member, nowMs) {
    if (isRecord(member) && member.online === true) return 'онлайн';
    return lastSeenText(isRecord(member) ? member.lastSeenAt : null, nowMs);
  }

  function roleLabel(role) {
    return ROLE_LABELS[role] || UNKNOWN_ROLE;
  }

  function personName(member) {
    const name = isRecord(member) ? (member.name || member.displayName) : '';
    return isNonEmptyString(name) ? name : UNKNOWN_PERSON;
  }

  // «Сетевая ул. · День · 01.12» — тот же порядок, что в дизайне.
  function shiftTitle(shift) {
    if (!isRecord(shift)) return '';
    const parts = [];
    parts.push(isNonEmptyString(shift.objectName) ? shift.objectName : UNKNOWN_OBJECT);
    const kind = SHIFT_KIND_LABELS[shift.shiftKind];
    if (kind) parts.push(kind);
    const date = dateShort(shift.workDate);
    if (date) parts.push(date);
    return parts.join(' · ');
  }

  function membersOf(row) {
    return isRecord(row) && Array.isArray(row.members) ? row.members.filter(isRecord) : [];
  }

  // Счётчик онлайна: берём серверное число, а если его нет — считаем по
  // флагам участников. Никого не скрываем и не досчитываем «своих».
  function onlineCountOf(row, members) {
    if (isRecord(row) && Number.isSafeInteger(row.online) && row.online >= 0) return row.online;
    const list = Array.isArray(members) ? members : membersOf(row);
    return list.filter(member => member.online === true).length;
  }

  // Общее число людей онлайн для значка связи. Считаем ЛЮДЕЙ, а не строки
  // смен: один человек в двух сменах — это один человек (жалоба №5,
  // 02.12.2026). Внутри группы счёт остаётся посменным (`onlineCountOf`),
  // потому что там вопрос «сколько людей в этой смене». Человек без uid
  // считается отдельно: без идентификатора двух людей не отличить друг от
  // друга, а слить их в одного было бы новой неправдой.
  function uniqueOnlineCount(groups) {
    const seen = new Set();
    let anonymous = 0;
    (Array.isArray(groups) ? groups : []).forEach(group => {
      if (!isRecord(group) || !Array.isArray(group.people)) return;
      group.people.forEach(person => {
        if (!isRecord(person) || person.online !== true) return;
        if (!isNonEmptyString(person.uid)) {
          anonymous += 1;
          return;
        }
        seen.add(person.uid);
      });
    });
    return seen.size + anonymous;
  }

  // Ответ сервера в понятную модель. Пустой список — это честный ответ
  // «никого нет», а не ошибка; ошибка — только когда ответ не разобрать.
  function normalizeOverview(data) {
    if (!isRecord(data)) return null;
    if (data.format !== undefined && data.format !== PRESENCE_FORMAT) return null;
    if (data.version !== undefined && data.version !== PRESENCE_VERSION) return null;
    if (!Array.isArray(data.shifts) || !Array.isArray(data.outside)) return null;
    const readAt = Number(data.readAt);
    return {
      shifts: data.shifts.filter(isRecord),
      outside: data.outside.filter(isRecord),
      readAt: Number.isFinite(readAt) && readAt > 0 ? readAt : null
    };
  }

  function peopleOf(row, nowMs) {
    return membersOf(row).map(member => ({
      uid: isNonEmptyString(member.uid) ? member.uid : '',
      name: personName(member),
      role: roleLabel(member.role),
      online: member.online === true,
      text: presenceText(member, nowMs)
    }));
  }

  // Группы идут в порядке ответа сервера: он уже поставил смены с онлайном
  // вперёд, а внутри — онлайн сверху и затем по имени. Клиент порядок не
  // переставляет и людей не скрывает. «Вне смены» — всегда внизу.
  function buildGroups(overview, nowMs) {
    if (!isRecord(overview)) return [];
    const groups = [];
    for (const shift of Array.isArray(overview.shifts) ? overview.shifts : []) {
      if (!isRecord(shift)) continue;
      const people = peopleOf(shift, nowMs);
      groups.push({
        key: 'shift:' + (isNonEmptyString(shift.shiftId) ? shift.shiftId : String(groups.length)),
        kind: 'shift',
        title: shiftTitle(shift),
        online: onlineCountOf(shift, membersOf(shift)),
        // Хозяин смены и её id нужны управлению сменными правами (решение
        // владельца 01.12.2026): карточка прав открывается только в своей смене.
        shiftId: isNonEmptyString(shift.shiftId) ? shift.shiftId : '',
        ownerUid: isNonEmptyString(shift.ownerUid) ? shift.ownerUid : '',
        ownerName: isNonEmptyString(shift.ownerName) ? shift.ownerName : '',
        people: people
      });
    }
    const outside = (Array.isArray(overview.outside) ? overview.outside : []).filter(isRecord);
    if (outside.length) {
      const people = outside.map(member => ({
        uid: isNonEmptyString(member.uid) ? member.uid : '',
        name: personName(member),
        role: roleLabel(member.role),
        online: member.online === true,
        text: presenceText(member, nowMs)
      }));
      groups.push({
        key: 'outside',
        kind: 'outside',
        title: OUTSIDE_TITLE,
        online: onlineCountOf(null, outside),
        people: people
      });
    }
    return groups;
  }

  function createOnlineScreen(options) {
    const config = options || {};
    const doc = config.doc || root.document;
    if (!doc || typeof doc.createElement !== 'function') throw new TypeError('online-requires-document');
    const mount = config.mount || null;
    const transport = config.transport || null;
    const now = typeof config.now === 'function' ? config.now : function () { return Date.now(); };
    const setIntervalFn = typeof config.setInterval === 'function'
      ? config.setInterval : (typeof root.setInterval === 'function' ? root.setInterval.bind(root) : null);
    const clearIntervalFn = typeof config.clearInterval === 'function'
      ? config.clearInterval : (typeof root.clearInterval === 'function' ? root.clearInterval.bind(root) : null);
    const visibilityTarget = config.visibilityTarget || root;
    const onClose = typeof config.onClose === 'function' ? config.onClose : function () {};
    // Заявки в мои смены показываются прямо здесь, сверху листа (решение
    // владельца 01.12.2026): красная цифра на значке связи вела в лист, где
    // заявок не было, и одобрить их было нечем. Список и решение приходят
    // снаружи — этот экран ничего не решает сам.
    const readRequests = typeof config.requests === 'function' ? config.requests : function () { return []; };
    const decideRequest = typeof config.onDecide === 'function' ? config.onDecide : null;
    const refreshMs = Number.isSafeInteger(config.refreshMs) && config.refreshMs >= 1000 ? config.refreshMs : REFRESH_MS;
    // Сменные права (решение владельца 01.12.2026): хозяин смены раздаёт их
    // участникам прямо здесь. Экран ничего не решает: список доступных прав и
    // выданное приходит с сервера, сохранение уходит его же командой.
    const me = typeof config.me === 'function' ? config.me : function () { return null; };
    const saveRights = typeof config.onSaveRights === 'function' ? config.onSaveRights : null;
    // Люди в смене (решение владельца 01.12.2026): хозяин своей смены и
    // администратор добавляют и убирают участников и передают смену прямо
    // здесь. Экран ничего не решает сам: подтверждения и команды живут
    // снаружи, а список кандидатов приходит из справочника людей.
    const addMember = typeof config.onAddMember === 'function' ? config.onAddMember : null;
    const removeMember = typeof config.onRemoveMember === 'function' ? config.onRemoveMember : null;
    const transferOwner = typeof config.onTransferOwner === 'function' ? config.onTransferOwner : null;
    const readCandidates = typeof config.candidates === 'function' ? config.candidates : null;

    const state = {
      open: false,
      loading: false,
      error: '',
      overview: null,
      groups: [],
      readAt: null,
      timer: null,
      visibility: null,
      // Фоновый опрос для значка связи: живёт всё время, пока приложение на
      // экране, и не зависит от открытого листа.
      watchTimer: null,
      watchVisibility: null,
      // Ожидающие заявки и ключ той, по которой сейчас идёт решение: во время
      // запроса её кнопки гаснут, чтобы не отправить команду дважды.
      requests: [],
      deciding: '',
      // Сменные права: какие действия вообще бывают в смене, кто их выдал и
      // какая карточка человека сейчас раскрыта.
      rightsActions: [],
      rights: {},
      rightsOwner: {},
      rightsShift: '',
      rightsOpen: '',
      rightsBusy: '',
      // Переключатель «хозяин может отбирать права» (по умолчанию да).
      // Если админ его снял, выключать права нельзя — сервер откажет.
      rightsCanRevoke: true,
      // Добавление человека: какой список открыт, кого уже загрузили и что
      // сейчас выполняется (кнопки гаснут, чтобы не отправить дважды).
      addOpen: '',
      candidates: null,
      candidatesShift: '',
      candidatesLoading: false,
      peopleBusy: '',
      peopleError: '',
      peopleErrorShift: ''
    };

    function onlineNow() {
      if (typeof config.online === 'function') return config.online() !== false;
      if (typeof root.navigator !== 'undefined' && root.navigator && root.navigator.onLine === false) return false;
      return true;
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

    function stampText() {
      if (!state.readAt) return '';
      const at = new Date(state.readAt);
      if (Number.isNaN(at.getTime())) return '';
      return 'Обновлено в ' + pad2(at.getHours()) + ':' + pad2(at.getMinutes());
    }

    function personRow(person) {
      const row = el('div', 'online-person' + (person.online ? ' is-online' : ''));
      const dot = el('span', 'online-dot' + (person.online ? ' is-online' : ''));
      dot.setAttribute('aria-hidden', 'true');
      row.appendChild(dot);
      row.appendChild(el('span', 'online-person-name', person.name));
      row.appendChild(el('span', 'online-person-role', person.role));
      row.appendChild(el('span', 'online-person-when', person.text));
      return row;
    }

    // Кто хозяин этой смены или администратор: только они управляют людьми и
    // сменными правами. Роль берём из сеанса, хозяйство — из ответа сервера.
    function isOwnerOrAdmin(group) {
      if (!group || group.kind !== 'shift' || !group.shiftId) return false;
      const user = me();
      if (!user || !isNonEmptyString(user.uid)) return false;
      if (user.role === 'admin') return true;
      return !!group.ownerUid && group.ownerUid === user.uid;
    }

    function canManageGroup(group) {
      return !!saveRights && isOwnerOrAdmin(group);
    }

    // Состав смены: те же права, что у карточки прав. Три вещи хозяин делает
    // только сам — добавляет, убирает людей и передаёт смену; сервер проверяет
    // то же правило и откажет, если экран ошибётся.
    function canManagePeople(group) {
      return !!addMember && !!removeMember && !!transferOwner && isOwnerOrAdmin(group);
    }

    const RIGHT_LABELS = {
      action_arrive: 'Приехал',
      action_load: 'Погрузка',
      action_ttn: 'ТТН',
      action_no_return: 'Без возврата',
      line_timer_reset: 'Сброс таймера',
      edit_line: 'Правка линии',
      close_shift: 'Закрыть смену',
      start_shift: 'Открыть смену',
      undo_action: 'Отмена действия',
      edit_logs: 'Правка рейсов',
      manage_trucks: 'Техника',
      manage_objects: 'Объекты',
      view_gai_report: 'Листочки ГАИ',
      view_card_stats: 'Статистика карточки',
      view_truck_phone: 'Телефоны самосвалов',
      timesheet_edit: 'Табель: правка',
      history_view: 'История'
    };
    function rightLabel(action) {
      return RIGHT_LABELS[action] || String(action).replace(/^action_/, '').replace(/_/g, ' ');
    }

    // Карточка прав участника: раскрывается прямо под его строкой, без нового
    // окна. Каждое действие — переключатель: включено — выдано хозяином,
    // выключено — как у роли.
    function rightsCard(group, person) {
      const key = group.shiftId + '/' + person.uid;
      const card = el('div', 'online-rights');
      const granted = (state.rights[key] && state.rights[key].granted) || [];
      const denied = (state.rights[key] && state.rights[key].denied) || [];
      const note = el('div', 'online-rights-note',
        state.rightsCanRevoke
          ? 'Права в этой смене. Выключенное — как у роли, включённое — выдано хозяином.'
          : 'Права в этой смене. Отбирать права запрещено настройкой — можно только выдавать.');
      card.appendChild(note);
      const list = el('div', 'online-rights-list');
      (state.rightsActions.length ? state.rightsActions : Object.keys(RIGHT_LABELS)).forEach(action => {
        const on = granted.includes(action);
        const off = denied.includes(action);
        const chip = el('button', 'online-right online-right-' + (on ? 'on' : off ? 'off' : 'role'), rightLabel(action));
        chip.type = 'button';
        chip.dataset.action = 'toggle-right';
        chip.dataset.right = action;
        chip.setAttribute('aria-pressed', on ? 'true' : 'false');
        if (state.rightsBusy === key + '/' + action) chip.disabled = true;
        chip.addEventListener('click', function () {
          // Запрет отбора: включённое право снять нельзя, выключенное — можно
          // выдать. Так кнопка не делает вид, что сработала.
          if (on && !state.rightsCanRevoke) return;
          void toggleRight(group, person, action, !on);
        });
        list.appendChild(chip);
      });
      card.appendChild(list);
      const reset = el('button', 'online-btn online-btn-reset', 'Как у роли');
      reset.type = 'button';
      reset.dataset.action = 'reset-rights';
      reset.addEventListener('click', function () { void saveMemberRights(group, person, { grant: [], deny: [] }); });
      card.appendChild(reset);
      const stamp = state.rightsOwner[key];
      if (stamp) card.appendChild(el('div', 'online-rights-stamp', stamp));
      return card;
    }

    function rightsStamp(entry) {
      if (!entry || !entry.updatedAt) return '';
      const at = new Date(entry.updatedAt);
      if (Number.isNaN(at.getTime())) return '';
      const who = entry.updatedByName || entry.updatedByUid || '';
      return 'Выдал: ' + (who || 'хозяин смены') + ' · ' +
        pad2(at.getDate()) + '.' + pad2(at.getMonth() + 1) + ' ' +
        pad2(at.getHours()) + ':' + pad2(at.getMinutes());
    }

    async function toggleRight(group, person, action, wanted) {
      const key = group.shiftId + '/' + person.uid;
      const current = state.rights[key] || { granted: [], denied: [] };
      const granted = current.granted.filter(item => item !== action);
      const denied = current.denied.filter(item => item !== action);
      if (wanted) granted.push(action); else denied.push(action);
      await saveMemberRights(group, person, { grant: granted, deny: denied }, key + '/' + action);
    }

    async function saveMemberRights(group, person, sets, busyKey) {
      if (!saveRights) return;
      const key = group.shiftId + '/' + person.uid;
      state.rightsBusy = busyKey || key;
      render();
      let result = null;
      try {
        result = await saveRights(group.shiftId, person.uid, sets);
      } catch (_) { result = null; }
      state.rightsBusy = '';
      if (!result || result.ok !== true) {
        state.error = RIGHT_SAVE_ERROR;
        render();
        return;
      }
      state.rights[key] = {
        granted: (result.member && result.member.granted) || [],
        denied: (result.member && result.member.denied) || []
      };
      state.rightsOwner[key] = rightsStamp({
        updatedAt: Date.now(),
        updatedByName: (me() && me().name) || ''
      });
      render();
    }

    // ---------- люди в смене: добавить, убрать, передать смену ----------
    //
    // Всё, что меняет состав смены, решается снаружи (подтверждение + команда
    // v2). Экран только показывает кнопки и результат: ошибку — строкой под
    // списком, успех — обновлением листа.

    function candidateList(group) {
      const list = Array.isArray(state.candidates) ? state.candidates : [];
      const taken = new Set((group.people || []).map(person => person.uid).filter(Boolean));
      return list.filter(person => person && isNonEmptyString(person.uid)
        && !taken.has(person.uid)
        // Наблюдатель входит по заявке, администратору членство не нужно — это
        // правила сервера, здесь только не предлагаем их зря.
        && person.role !== 'admin' && person.role !== 'viewer');
    }

    async function loadCandidates(group) {
      if (!readCandidates) return;
      if (state.candidatesShift === group.shiftId && Array.isArray(state.candidates)) return;
      state.candidatesLoading = true;
      state.candidatesShift = group.shiftId;
      state.peopleError = '';
      state.peopleErrorShift = '';
      render();
      let list = null;
      try { list = await readCandidates(); } catch (_) { list = null; }
      state.candidatesLoading = false;
      if (!Array.isArray(list)) {
        state.candidates = null;
        state.candidatesShift = '';
        state.peopleError = PEOPLE_LOAD_ERROR;
        state.peopleErrorShift = group.shiftId;
        render();
        return;
      }
      state.candidates = list;
      render();
    }

    function peopleErrorText(result, fallback) {
      const message = result && typeof result.message === 'string' ? result.message.trim() : '';
      return message || fallback;
    }

    async function addPerson(group, uid) {
      if (!addMember || !isNonEmptyString(uid)) return;
      state.peopleBusy = group.shiftId + '/add';
      state.peopleError = '';
      state.peopleErrorShift = '';
      render();
      let result = null;
      try { result = await addMember(group.shiftId, uid); } catch (_) { result = null; }
      state.peopleBusy = '';
      if (!result || result.ok !== true) {
        state.peopleError = peopleErrorText(result, PEOPLE_ADD_ERROR);
        state.peopleErrorShift = group.shiftId;
        render();
        return;
      }
      state.addOpen = '';
      state.candidates = null;
      state.candidatesShift = '';
      await refresh();
    }

    async function removePerson(group, person) {
      if (!removeMember) return;
      state.peopleBusy = group.shiftId + '/remove/' + person.uid;
      state.peopleError = '';
      state.peopleErrorShift = '';
      render();
      let result = null;
      try { result = await removeMember(group.shiftId, person.uid, person); } catch (_) { result = null; }
      state.peopleBusy = '';
      // «Отмена» в окне подтверждения — это не ошибка: человек передумал,
      // список остаётся как был, красной строки не появляется.
      if (result && result.cancelled === true) { render(); return; }
      if (!result || result.ok !== true) {
        state.peopleError = peopleErrorText(result, PEOPLE_REMOVE_ERROR);
        state.peopleErrorShift = group.shiftId;
        render();
        return;
      }
      state.rightsOpen = '';
      await refresh();
    }

    async function transferTo(group, person) {
      if (!transferOwner) return;
      state.peopleBusy = group.shiftId + '/transfer/' + person.uid;
      state.peopleError = '';
      state.peopleErrorShift = '';
      render();
      let result = null;
      try { result = await transferOwner(group.shiftId, person.uid, person); } catch (_) { result = null; }
      state.peopleBusy = '';
      if (result && result.cancelled === true) { render(); return; }
      if (!result || result.ok !== true) {
        state.peopleError = peopleErrorText(result, PEOPLE_TRANSFER_ERROR);
        state.peopleErrorShift = group.shiftId;
        render();
        return;
      }
      state.rightsOpen = '';
      await refresh();
    }

    // Панель добавления: выбор человека из справочника и одна кнопка.
    // Наблюдателей и администраторов в списке нет: наблюдатель входит по
    // заявке, администратору смена не нужна — это правила сервера.
    function addPanel(group) {
      const box = el('div', 'online-people-add');
      if (state.candidatesLoading) {
        box.appendChild(el('div', 'online-note', 'Загружаем список людей…'));
        return box;
      }
      const free = candidateList(group);
      if (!free.length) {
        box.appendChild(el('div', 'online-note', 'Добавлять некого: все подходящие люди уже в смене.'));
        return box;
      }
      const select = el('select', 'online-select');
      select.dataset.role = 'add-member-select';
      const placeholder = el('option', '', 'Выберите человека…');
      placeholder.value = '';
      select.appendChild(placeholder);
      free.forEach(person => {
        const option = el('option', '', person.name + (person.role ? ' · ' + roleLabel(person.role) : ''));
        option.value = person.uid;
        select.appendChild(option);
      });
      const confirm = el('button', 'online-btn online-btn-add-confirm', 'Добавить в смену');
      confirm.type = 'button';
      confirm.dataset.action = 'add-member-confirm';
      confirm.disabled = state.peopleBusy === group.shiftId + '/add';
      confirm.addEventListener('click', function () {
        if (!select.value) {
          state.peopleError = 'Выберите человека из списка.';
          state.peopleErrorShift = group.shiftId;
          render();
          return;
        }
        void addPerson(group, select.value);
      });
      box.appendChild(select);
      box.appendChild(confirm);
      return box;
    }

    // Кнопки под карточкой человека. Себе и хозяину смену не передают и
    // хозяина из смены не убирают: смена осталась бы без хозяина.
    function peopleActions(group, person) {
      const box = el('div', 'online-rights-people');
      if (person.uid === group.ownerUid) return null;
      const user = me();
      if (transferOwner && !(user && person.uid === user.uid)) {
        const transfer = el('button', 'online-btn online-btn-transfer', 'Передать смену');
        transfer.type = 'button';
        transfer.dataset.action = 'transfer-owner';
        transfer.disabled = state.peopleBusy === group.shiftId + '/transfer/' + person.uid;
        transfer.addEventListener('click', function () { void transferTo(group, person); });
        box.appendChild(transfer);
      }
      if (removeMember) {
        const remove = el('button', 'online-btn online-btn-danger', 'Убрать из смены');
        remove.type = 'button';
        remove.dataset.action = 'remove-member';
        remove.disabled = state.peopleBusy === group.shiftId + '/remove/' + person.uid;
        remove.addEventListener('click', function () { void removePerson(group, person); });
        box.appendChild(remove);
      }
      return box.children.length ? box : null;
    }

    function groupBlock(group) {
      const box = el('div', 'online-group');
      const head = el('div', 'online-group-head');
      head.appendChild(el('div', 'online-group-title', group.title));
      head.appendChild(el('span', 'online-chip', group.online + ' онлайн'));
      box.appendChild(head);
      const manageRights = canManageGroup(group);
      const managePeople = canManagePeople(group);
      const manage = manageRights || managePeople;
      if (manage && group.ownerUid) {
        const user = me();
        const badge = el('div', 'online-owner', group.ownerUid === (user && user.uid)
          ? 'Хозяин смены · Вы' : 'Хозяин смены: ' + (group.ownerName || '—'));
        box.appendChild(badge);
      }
      if (managePeople) {
        const open = state.addOpen === group.shiftId;
        const add = el('button', 'online-btn online-btn-add', open ? HIDE_ADD_LABEL : ADD_MEMBER_LABEL);
        add.type = 'button';
        add.dataset.action = 'toggle-add';
        add.addEventListener('click', function () {
          state.addOpen = open ? '' : group.shiftId;
          state.peopleError = '';
          state.peopleErrorShift = '';
          render();
          if (!open) void loadCandidates(group);
        });
        box.appendChild(add);
        if (open) box.appendChild(addPanel(group));
      }
      if (managePeople && state.peopleError && state.peopleErrorShift === group.shiftId) {
        box.appendChild(el('div', 'online-error-text', state.peopleError));
      }
      if (!group.people.length) {
        box.appendChild(el('div', 'online-group-empty', 'В этой смене никого нет.'));
      } else {
        group.people.forEach(person => {
          const row = personRow(person);
          if (manage && person.uid) {
            const key = group.shiftId + '/' + person.uid;
            const open = state.rightsOpen === key;
            row.classList.add('is-manageable');
            row.dataset.action = 'open-rights';
            row.setAttribute('role', 'button');
            row.setAttribute('aria-expanded', open ? 'true' : 'false');
            row.addEventListener('click', function () {
              state.rightsOpen = open ? '' : key;
              render();
            });
            box.appendChild(row);
            if (open) {
              if (manageRights) box.appendChild(rightsCard(group, person));
              const actions = managePeople ? peopleActions(group, person) : null;
              if (actions) box.appendChild(actions);
            }
            return;
          }
          box.appendChild(row);
        });
      }
      return box;
    }

    // ---------- заявки в мои смены ----------

    // Один человек на одну смену — одна строка: ключ тот же, что у лобби.
    function requestKey(row) {
      return String(row && row.uid || '') + '/' + String(row && row.shiftId || '');
    }

    function requestPerson(row) {
      if (isNonEmptyString(row && row.displayName)) return row.displayName;
      if (isNonEmptyString(row && row.name)) return row.name;
      return UNKNOWN_PERSON;
    }

    function requestShift(row) {
      const shift = isRecord(row && row.shift) ? row.shift : null;
      if (shift && isNonEmptyString(shift.objectName)) return shift.objectName;
      if (isNonEmptyString(row && row.objectName)) return row.objectName;
      return '';
    }

    function requestRole(row) {
      const role = row && (row.targetRole || row.role);
      return isNonEmptyString(role) ? roleLabel(role) : UNKNOWN_ROLE;
    }

    // Список заявок читается при каждой отрисовке: лобби — единственный
    // владелец этого списка, экран ничего не запоминает между обновлениями.
    function readPending() {
      let rows = [];
      try { rows = readRequests(); } catch (_) { rows = []; }
      if (!Array.isArray(rows)) return [];
      return rows.filter(row => isRecord(row) && (!row.status || row.status === 'pending'));
    }

    function requestRow(row) {
      const key = requestKey(row);
      const box = el('div', 'online-request');
      box.dataset.requestKey = key;
      const head = el('div', 'online-request-head');
      head.appendChild(el('div', 'online-request-name', requestPerson(row)));
      head.appendChild(el('span', 'online-chip', requestRole(row)));
      box.appendChild(head);
      const shiftName = requestShift(row);
      if (shiftName) box.appendChild(el('div', 'online-request-meta', shiftName));
      if (!decideRequest || row.canDecide === false) {
        box.appendChild(el('div', 'online-request-meta', 'Решает администратор'));
        return box;
      }
      const busy = state.deciding === key;
      const actions = el('div', 'online-request-actions');
      const approve = el('button', 'online-req-btn is-ok', 'Одобрить');
      approve.type = 'button';
      approve.dataset.action = 'approve';
      approve.dataset.requestKey = key;
      approve.disabled = busy;
      approve.addEventListener('click', function () { return decide(row, 'approve'); });
      const reject = el('button', 'online-req-btn', 'Отклонить');
      reject.type = 'button';
      reject.dataset.action = 'reject-now';
      reject.dataset.requestKey = key;
      reject.disabled = busy;
      reject.addEventListener('click', function () { return decide(row, 'reject-now'); });
      const rejectShift = el('button', 'online-req-btn is-danger', 'Отклонить на эту смену');
      rejectShift.type = 'button';
      rejectShift.dataset.action = 'reject-shift';
      rejectShift.dataset.requestKey = key;
      rejectShift.disabled = busy;
      rejectShift.addEventListener('click', function () { return decide(row, 'reject-shift'); });
      actions.appendChild(approve);
      actions.appendChild(reject);
      actions.appendChild(rejectShift);
      box.appendChild(actions);
      return box;
    }

    function requestsBlock(rows) {
      const block = el('div', 'online-requests');
      const head = el('div', 'online-requests-head');
      head.appendChild(el('div', 'online-requests-title', 'Заявки в мои смены'));
      head.appendChild(el('span', 'online-chip is-warn', String(rows.length)));
      block.appendChild(head);
      rows.forEach(row => block.appendChild(requestRow(row)));
      return block;
    }

    // Решение по заявке: подтверждение и сама команда — в лобби, здесь только
    // вызов и мгновенное обновление списка. Пока идёт запрос, кнопки этой
    // строки погашены.
    async function decide(row, decision) {
      if (!decideRequest) return null;
      const key = requestKey(row);
      if (state.deciding) return null;
      state.deciding = key;
      state.requests = readPending();
      render();
      let result = null;
      try { result = await decideRequest(row, decision); } catch (_) { result = null; }
      state.deciding = '';
      state.requests = readPending();
      render();
      return result;
    }

    function render() {
      if (!mount) return null;
      clear(mount);
      const panel = el('div', 'online-panel');
      const sheet = el('div', 'online-sheet');

      const head = el('div', 'online-head');
      head.appendChild(el('div', 'online-title', 'Кто сейчас онлайн'));
      const tools = el('div', 'online-head-tools');
      // Маленькая «Диагностика» рядом с крестиком: подробности соединения
      // нужны редко, но под рукой (решение владельца 01.12.2026). Прежнее
      // нажатие на строку состояния шапки убрано.
      const diag = el('button', 'online-diag', 'Диагностика');
      diag.type = 'button';
      diag.title = 'Диагностика соединения';
      diag.dataset.action = 'diagnostics';
      diag.addEventListener('click', function () {
        if (typeof config.onDiagnostics !== 'function') return;
        try { config.onDiagnostics(); } catch (_) { /* окно не критично */ }
      });
      tools.appendChild(diag);
      const close = el('button', 'online-close', '✕');
      close.type = 'button';
      close.setAttribute('aria-label', 'Закрыть');
      close.dataset.action = 'close';
      close.addEventListener('click', function () { closeScreen(); });
      tools.appendChild(close);
      head.appendChild(tools);
      sheet.appendChild(head);

      const body = el('div', 'online-body');
      // Заявки — первыми: владелец пришёл сюда по красной цифре и должен
      // увидеть, кого добавлять, раньше списка людей (решение 01.12.2026).
      state.requests = readPending();
      if (state.requests.length) body.appendChild(requestsBlock(state.requests));
      if (state.error) {
        const error = el('div', 'online-error');
        error.appendChild(el('div', 'online-error-text', state.error));
        const retry = el('button', 'online-btn online-btn-retry', RETRY_LABEL);
        retry.type = 'button';
        retry.dataset.action = 'retry';
        retry.addEventListener('click', function () { return refresh(); });
        error.appendChild(retry);
        body.appendChild(error);
      }
      if (state.loading && !state.groups.length) {
        body.appendChild(el('div', 'online-note', LOADING_TEXT));
      } else if (state.groups.length) {
        state.groups.forEach(group => body.appendChild(groupBlock(group)));
      } else if (!state.error) {
        body.appendChild(el('div', 'online-note', EMPTY_TEXT));
      }
      const stamp = stampText();
      if (stamp) body.appendChild(el('div', 'online-stamp', stamp));
      sheet.appendChild(body);

      panel.appendChild(sheet);
      mount.appendChild(panel);
      mount.hidden = state.open !== true;
      return panel;
    }

    function applyOverview(data) {
      const overview = normalizeOverview(data);
      if (!overview) return false;
      state.overview = overview;
      state.groups = buildGroups(overview, now());
      state.readAt = overview.readAt || Number(now()) || null;
      state.error = '';
      // Наружу — только общее число людей онлайн: его показывает значок связи
      // в шапке (решение владельца 01.12.2026). Считаем уникальных людей, а не
      // сумму по сменам: один человек в двух сменах не превращается в двоих
      // (жалоба №5, 02.12.2026).
      publishCount(uniqueOnlineCount(state.groups));
      return true;
    }

    async function refresh() {
      if (!transport || typeof transport.readPresenceOverview !== 'function') {
        state.error = ERROR_TEXT;
        render();
        return { ok: false, code: 'transport-unavailable' };
      }
      state.loading = true;
      render();
      let result = null;
      try {
        result = await transport.readPresenceOverview();
      } catch (_) {
        result = null;
      }
      state.loading = false;
      const data = result && result.ok === true ? result.overview : null;
      if (!applyOverview(data)) {
        state.error = ERROR_TEXT;
        render();
        return { ok: false, code: 'overview-failed' };
      }
      await loadRights();
      render();
      return { ok: true, groups: state.groups.slice() };
    }

    // Права в смене читаем только там, где ими можно управлять: лишний запрос
    // на каждую чужую смену не нужен.
    async function loadRights() {
      if (!transport || typeof transport.readShiftMemberRights !== 'function') return;
      const groups = state.groups.filter(canManageGroup);
      for (const group of groups) {
        if (state.rightsShift === group.shiftId) continue;
        let result = null;
        try { result = await transport.readShiftMemberRights({ shiftId: group.shiftId }); } catch (_) { result = null; }
        if (!result || result.ok !== true) continue;
        state.rightsShift = group.shiftId;
        state.rightsActions = Array.isArray(result.actions) ? result.actions.slice() : [];
        state.rightsCanRevoke = result.canRevoke !== false;
        (Array.isArray(result.members) ? result.members : []).forEach(entry => {
          if (!entry || !isNonEmptyString(entry.uid)) return;
          const key = group.shiftId + '/' + entry.uid;
          state.rights[key] = {
            granted: Array.isArray(entry.granted) ? entry.granted.slice() : [],
            denied: Array.isArray(entry.denied) ? entry.denied.slice() : []
          };
          state.rightsOwner[key] = rightsStamp(entry);
        });
      }
    }

    function onVisibility() {
      if (!state.open) return;
      const visibility = typeof doc.visibilityState === 'string' ? doc.visibilityState : 'visible';
      if (visibility === 'visible') void refresh();
    }

    function startTimers() {
      if (state.timer === null && setIntervalFn) {
        state.timer = setIntervalFn(function () {
          if (state.open) void refresh();
        }, refreshMs);
      }
      if (!state.visibility && visibilityTarget && typeof visibilityTarget.addEventListener === 'function') {
        state.visibility = onVisibility;
        visibilityTarget.addEventListener('visibilitychange', state.visibility);
      }
    }

    function stopTimers() {
      if (state.timer !== null && clearIntervalFn) {
        clearIntervalFn(state.timer);
        state.timer = null;
      }
      if (state.visibility && visibilityTarget && typeof visibilityTarget.removeEventListener === 'function') {
        visibilityTarget.removeEventListener('visibilitychange', state.visibility);
        state.visibility = null;
      }
    }

    // ---------- живой счёт для значка связи ----------

    // Число людей онлайн должно быть верным всегда, а не только после нажатия
    // на значок (замечание владельца 01.12.2026: «пока не нажмёшь — не
    // показывает, что кто-то онлайн»). Раньше счёт считался только при
    // отрисовке открытого листа, поэтому значок в шапке до первого нажатия
    // стоял с прошлым числом. Теперь в фоне идёт отдельный лёгкий опрос:
    // он ничего не рисует, только обновляет счёт.
    function screenOnline() {
      if (typeof config.online === 'function') return config.online() !== false;
      if (typeof root.navigator !== 'undefined' && root.navigator && root.navigator.onLine === false) return false;
      return true;
    }

    function docVisible() {
      const visibility = typeof doc.visibilityState === 'string' ? doc.visibilityState : 'visible';
      return visibility === 'visible';
    }

    function countOf(overview) {
      return uniqueOnlineCount(buildGroups(overview, now()));
    }

    function publishCount(total) {
      if (typeof config.onCount !== 'function') return;
      try { config.onCount(total); } catch (_) { /* значок не критичен */ }
    }

    // Один фоновый запрос. Открытый лист обновляет счёт сам (applyOverview),
    // поэтому в это время фон молчит: двух запросов на одно и то же не бывает.
    async function refreshCount() {
      if (state.open) return { ok: false, code: 'sheet-open' };
      if (!transport || typeof transport.readPresenceOverview !== 'function') {
        return { ok: false, code: 'transport-unavailable' };
      }
      if (!screenOnline()) return { ok: false, code: 'offline' };
      if (!docVisible()) return { ok: false, code: 'hidden' };
      let result = null;
      try { result = await transport.readPresenceOverview(); } catch (_) { result = null; }
      const overview = result && result.ok === true ? normalizeOverview(result.overview) : null;
      if (!overview) return { ok: false, code: 'overview-failed' };
      const total = countOf(overview);
      publishCount(total);
      return { ok: true, total: total };
    }

    function onWatchVisibility() {
      if (docVisible()) void refreshCount();
    }

    function startWatch() {
      if (state.watchTimer !== null) return api;
      void refreshCount();
      if (setIntervalFn) {
        state.watchTimer = setIntervalFn(function () { void refreshCount(); }, refreshMs);
      }
      if (visibilityTarget && typeof visibilityTarget.addEventListener === 'function') {
        state.watchVisibility = onWatchVisibility;
        visibilityTarget.addEventListener('visibilitychange', state.watchVisibility);
      }
      return api;
    }

    function stopWatch() {
      if (state.watchTimer !== null && clearIntervalFn) {
        clearIntervalFn(state.watchTimer);
        state.watchTimer = null;
      }
      if (state.watchVisibility && visibilityTarget && typeof visibilityTarget.removeEventListener === 'function') {
        visibilityTarget.removeEventListener('visibilitychange', state.watchVisibility);
      }
      state.watchVisibility = null;
      return api;
    }

    // Открытие — поверх текущего экрана: лобби и шапка остаются под листом,
    // закрытие возвращает ровно туда, откуда открыли.
    function open() {
      if (state.open) {
        void refresh();
        return api;
      }
      state.open = true;
      if (mount) mount.hidden = false;
      render();
      startTimers();
      void refresh();
      return api;
    }

    function closeScreen() {
      if (!state.open) return api;
      state.open = false;
      stopTimers();
      if (mount) mount.hidden = true;
      try { onClose(); } catch (_) { /* возврат не критичен для списка */ }
      return api;
    }

    const api = {
      open: open,
      close: closeScreen,
      toggle: function () { return state.open ? closeScreen() : open(); },
      refresh: refresh,
      render: render,
      isOpen: function () { return state.open === true; },
      setOverview: function (data) {
        const ok = applyOverview(data);
        render();
        return ok;
      },
      setError: function (text) {
        state.error = isNonEmptyString(text) ? text : ERROR_TEXT;
        render();
        return api;
      },
      // Список заявок изменился снаружи (пришла новая, её одобрили в лобби):
      // перерисовываем открытый лист сразу, а не ждём опроса.
      refreshRequests: function () {
        state.requests = readPending();
        if (state.open) render();
        return state.requests.slice();
      },
      // Фоновый счёт для значка: включается при готовом мосте и живёт всё
      // время работы приложения, а не только на открытом листе.
      startWatch: startWatch,
      stopWatch: stopWatch,
      refreshCount: refreshCount,
      destroy: function () {
        closeScreen();
        stopWatch();
        clear(mount);
      },
      state: function () {
        return {
          open: state.open,
          loading: state.loading,
          error: state.error,
          groups: state.groups.slice(),
          readAt: state.readAt,
          requests: state.requests.slice(),
          deciding: state.deciding,
          addOpen: state.addOpen,
          peopleBusy: state.peopleBusy,
          peopleError: state.peopleError,
          peopleErrorShift: state.peopleErrorShift
        };
      }
    };
    return api;
  }

  // Heartbeat: пока приложение открыто, раз в 45 секунд отмечаемся на сервере.
  // Это не команда данных — operationId не нужен, обычный POST с сессией.
  // Без сети, без сессии или при ошибке сервера молчим: консоль не засоряем.
  function createPresenceBeacon(options) {
    const config = options || {};
    const transport = config.transport || null;
    const intervalMs = Number.isSafeInteger(config.intervalMs) && config.intervalMs >= 1000
      ? config.intervalMs : HEARTBEAT_MS;
    const setIntervalFn = typeof config.setInterval === 'function'
      ? config.setInterval : (typeof root.setInterval === 'function' ? root.setInterval.bind(root) : null);
    const clearIntervalFn = typeof config.clearInterval === 'function'
      ? config.clearInterval : (typeof root.clearInterval === 'function' ? root.clearInterval.bind(root) : null);
    const visibilityTarget = config.visibilityTarget || root;

    let timer = null;
    let visibility = null;
    let started = false;

    function onlineNow() {
      if (typeof config.online === 'function') return config.online() !== false;
      if (typeof root.navigator !== 'undefined' && root.navigator && root.navigator.onLine === false) return false;
      return true;
    }

    function beat() {
      if (!transport || typeof transport.presenceHeartbeat !== 'function') {
        return Promise.resolve({ ok: false, code: 'transport-unavailable' });
      }
      if (!onlineNow()) return Promise.resolve({ ok: false, code: 'offline' });
      try {
        return Promise.resolve(transport.presenceHeartbeat()).then(
          function (result) { return result || { ok: false }; },
          function () { return { ok: false, code: 'heartbeat-failed' }; }
        );
      } catch (_) {
        return Promise.resolve({ ok: false, code: 'heartbeat-failed' });
      }
    }

    function onVisibility() {
      const visibilityState = typeof root.document === 'undefined' || !root.document
        ? 'visible' : (root.document.visibilityState || 'visible');
      if (visibilityState === 'visible') void beat();
    }

    function start() {
      if (started) return api;
      started = true;
      void beat();
      if (setIntervalFn) timer = setIntervalFn(function () { void beat(); }, intervalMs);
      if (visibilityTarget && typeof visibilityTarget.addEventListener === 'function') {
        visibility = onVisibility;
        visibilityTarget.addEventListener('visibilitychange', visibility);
      }
      return api;
    }

    function stop() {
      if (!started) return api;
      started = false;
      if (timer !== null && clearIntervalFn) clearIntervalFn(timer);
      timer = null;
      if (visibility && visibilityTarget && typeof visibilityTarget.removeEventListener === 'function') {
        visibilityTarget.removeEventListener('visibilitychange', visibility);
      }
      visibility = null;
      return api;
    }

    const api = { start: start, stop: stop, beat: beat, isStarted: function () { return started; } };
    return api;
  }

  root.WorkingTestOnline = Object.freeze({
    createOnlineScreen: createOnlineScreen,
    createPresenceBeacon: createPresenceBeacon,
    normalizeOverview: normalizeOverview,
    buildGroups: buildGroups,
    shiftTitle: shiftTitle,
    presenceText: presenceText,
    lastSeenText: lastSeenText,
    dateShort: dateShort,
    roleLabel: roleLabel,
    onlineCountOf: onlineCountOf,
    uniqueOnlineCount: uniqueOnlineCount,
    REFRESH_MS: REFRESH_MS,
    HEARTBEAT_MS: HEARTBEAT_MS,
    PRESENCE_FORMAT: PRESENCE_FORMAT,
    ERROR_TEXT: ERROR_TEXT,
    EMPTY_TEXT: EMPTY_TEXT,
    OUTSIDE_TITLE: OUTSIDE_TITLE
  });
})(typeof window !== 'undefined' ? window : globalThis);
