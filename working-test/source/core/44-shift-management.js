// Управление сменой: создание, участники, закрытие (design §5.2, §5.3, §5.5,
// §6, §7).
//
// Модуль без DOM и без сети: транспорт и store инжектируются, поэтому решение
// «команда уходит или нет» проверяется без браузера. Права здесь — UI-гейт
// поверх серверного ACL, а не замена ему: сервер повторно проверяет всё сам.
//
// CAS берётся только из фактического состояния контекста смены. Если ревизия
// неизвестна, команда не уходит вовсе: тело с `undefined` вместо ревизии
// превратилось бы в «без CAS» и позволило бы затереть чужое изменение.
//
// Закрытие — три фазы строго по факту receipt: prepare → material (только если
// в смене есть рейсы) → finish. Значения ожиданий не выдумываются, ошибка
// любой фазы останавливает цепочку, а конфликт не переигрывается молча:
// повтор с новой ревизией сделал бы вид, что чужого изменения не было.
(function (root) {
  'use strict';

  const WORK_DATE = /^\d{4}-\d{2}-\d{2}$/;
  const OPERATION_MAX = 160;
  const VISIBLE_STATES = { active: true, closing: true };
  const SHIFT_TYPES = { day: true, night: true };
  const RIGHTS = {
    create: 'start_shift',
    members: 'manage_shift_members',
    close: 'close_shift',
    forceTransfer: 'force_transfer_truck'
  };
  // Стабильные коды v2 → человеческий текст. Неизвестный код не роняет
  // describe: пользователь получает общий текст, а не пустой экран.
  const MESSAGES = {
    'shift-closed': 'Смена уже закрыта. Откройте актуальную смену — действие в закрытую не записывается.',
    'not-shift-member': 'Вы больше не участник этой смены. Попросите старшего прораба назначить вас заново.',
    'revision-conflict': 'Данные смены изменил другой пользователь. Обновите экран и повторите действие.',
    'shift-changed': 'Смена изменилась, пока шло действие. Обновите экран и повторите действие.',
    'truck-not-on-shift': 'Самосвал уже не на этой смене. Обновите экран и повторите действие.',
    'pending-operations': 'По смене ещё ожидают подтверждения сервера незавершённые операции. Дождитесь их и повторите закрытие.',
    'detached-trip-open': 'В смене есть незавершённый рейс, переведённый в другую смену. Сначала завершите его, потом закрывайте смену.',
    'duplicate-shift': 'Такая смена уже открыта: этот объект, дата и день/ночь уже есть в полосе смен.',
    'online-required': 'Для этой команды нужна сеть: перевод самосвала и завершение переведённого рейса офлайн не выполняются.',
    'protocol-upgrade-required': 'Сервер требует новую версию приложения. Обновите страницу и повторите действие.',
    'forbidden': 'Вам недоступно управление участниками смены: это делает хозяин смены или администратор.',
    'not-shift-owner': 'Передать смену может только её хозяин. Если хозяин другой — попросите его передать смену вам.',
    'owner-not-member': 'Передать смену можно только её участнику. Сначала добавьте человека в смену.',
    'invalid-owner-target': 'Выберите участника, кому передать смену.',
    'member-not-eligible': 'Эту учётную запись нельзя добавить в смену: она неактивна или удалена.',
    // Закрытие смены и заявки в неё: сервер отвечает этими кодами, поэтому у
    // человека должен быть точный русский текст, а не общее «сообщите
    // администратору» (жалоба владельца 01.12.2026).
    'shift-closing': 'Смена сейчас закрывается. Присоединиться к ней нельзя — попросите открыть новую смену или подождите, пока её закроют.',
    'join-blocked': 'В эту смену вход закрыт: заявку отклонили до конца смены.',
    'join-already-member': 'Вы уже участник этой смены.',
    'close-cancel-blocked': 'Отменить закрытие уже нельзя: архив готов. Завершите закрытие кнопкой «Закрыть смену» на линии.',
    'shift-not-closing': 'Смена не закрывается, отменять нечего.',
    'invalid-command': 'Команда заполнена некорректно и не отправлена. Проверьте значения полей.',
    'invalid-shift-type': 'Тип смены должен быть «День» или «Ночь».',
    'invalid-work-date': 'Дата смены должна быть в формате ГГГГ-ММ-ДД и существовать в календаре.',
    'invalid-object-id': 'Выберите объект смены.',
    'invalid-object-name': 'Укажите название нового объекта.',
    'object-create-failed': 'Не удалось создать объект в базе. Проверьте связь и повторите.',
    'invalid-shift-id': 'Не выбрана смена.',
    'invalid-uid': 'Не выбран участник смены.',
    'invalid-operation-id': 'Не удалось подготовить операцию. Повторите действие.',
    'revision-unknown': 'Данные смены ещё не загружены с сервера. Обновите экран и повторите действие.',
    'material-required': 'В смене есть рейсы: укажите материал и объём, чтобы подтвердить материал при закрытии.',
    'invalid-api-response': 'Сервер ответил неожиданно. Обновите экран; если повторится — сообщите администратору.',
    'transport-failed': 'Не удалось связаться с сервером. Проверьте связь и повторите действие.',
    // Связь и вход: эти коды приходят из транспорта (41-v2-transport.js,
    // synology/session-client.mjs), а не из серверного контракта. Без текста
    // человек видел общее «сообщите администратору» и не понимал, что делать
    // (жалоба владельца 01.12.2026 на присоединение к смене).
    'api-timeout': 'Сервер не ответил вовремя. Проверьте связь и повторите.',
    'api-unreachable': 'Нет связи с сервером. Проверьте интернет и повторите.',
    'api-aborted': 'Запрос прерван. Повторите действие.',
    'v2-transport-failure': 'Не удалось получить ответ сервера. Повторите действие.',
    'authentication-required': 'Вход не подтверждён. Войдите заново.',
    'authentication-unavailable': 'Не удалось подтвердить вход: нет связи. Повторите.',
    'unauthenticated': 'Нужно войти заново.',
    // Видимость смены и заявки в неё: сервер отвечает этими кодами на
    // присоединение к смене, поэтому у каждого должен быть свой текст.
    'shift-not-visible': 'Эта смена вам сейчас не видна. Обновите экран.',
    'join-request-not-allowed': 'В эту смену сейчас нельзя попроситься: она закрыта или вход уже решён.',
    'join-request-not-pending': 'Заявка уже рассмотрена. Обновите экран.',
    'join-request-changed': 'Заявку изменили с другого устройства. Обновите экран.',
    'join-request-not-found': 'Заявка не найдена. Обновите экран.',
    'operation-id-reused': 'Действие уже отправлялось. Обновите экран, чтобы увидеть результат.',
    'archive-changed': 'Архив изменился, пока шло действие. Обновите экран.',
    // Маршрутизация и обслуживание: сервер отвечает ими вместо команды.
    'maintenance': 'Сейчас технические работы. Попробуйте позже.',
    'not-found': 'Такого действия на сервере нет. Обновите страницу.',
    'method-not-allowed': 'Сервер не поддерживает это действие. Обновите страницу.',
    'internal': 'Ошибка на сервере. Повторите позже.'
  };
  const UNKNOWN_MESSAGE = 'Не удалось выполнить действие. Обновите экран и повторите; если ошибка повторяется — сообщите администратору.';
  // Шаблоны по HTTP-статусу: транспорт отдаёт код вида `api-http-503`, а не
  // отдельный код на каждый ответ. Перечислять все варианты в MESSAGES
  // бессмысленно, поэтому статус разбирается функцией.
  const HTTP_MESSAGES = {
    401: 'Нужно войти заново.',
    403: 'Вам это недоступно.',
    404: 'Не найдено. Обновите экран.',
    409: 'Данные уже изменились. Обновите экран.',
    429: 'Слишком много запросов. Подождите немного.'
  };
  const HTTP_SERVER_MESSAGE = 'Ошибка на сервере. Повторите позже.';

  // messageFor: стабильный код → русский текст. Неизвестный код не прячется
  // за общим текстом: человек видит сам код, и следующая жалоба сразу точная.
  function messageFor(code) {
    if (!isNonEmptyString(code)) return UNKNOWN_MESSAGE;
    if (Object.prototype.hasOwnProperty.call(MESSAGES, code)) return MESSAGES[code];
    const http = /^api-http-(\d{3})$/.exec(code);
    if (http) {
      const status = Number(http[1]);
      if (Object.prototype.hasOwnProperty.call(HTTP_MESSAGES, status)) return HTTP_MESSAGES[status];
      if (status >= 500 && status <= 599) return HTTP_SERVER_MESSAGE;
    }
    return 'Не удалось выполнить действие (код: ' + code + '). Обновите экран и повторите.';
  }

  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
  }

  function text(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function revisionValue(value) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 0 ? number : null;
  }

  function validWorkDate(value) {
    if (typeof value !== 'string' || !WORK_DATE.test(value)) return false;
    const year = Number(value.slice(0, 4));
    const month = Number(value.slice(5, 7));
    const day = Number(value.slice(8, 10));
    if (month < 1 || month > 12 || day < 1) return false;
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return day <= lastDay;
  }

  function shiftTypeOf(row) {
    const type = row && (row.shiftType || row.type || row.workShift);
    return isNonEmptyString(type) ? type : '';
  }

  function stateOf(row) {
    if (isNonEmptyString(row.state)) return row.state;
    if (row.closing === true) return 'closing';
    if (row.isActive === false) return 'closed';
    return 'active';
  }

  function fail(code, details) {
    return { ok: false, code, details: details || {} };
  }

  function createShiftManagement(options) {
    const config = options || {};
    const transport = config.transport;
    const store = config.store;
    // Права читаются на каждый вызов, а не один раз при создании: хозяин
    // смены получает расширение по факту хозяйства и может потерять его после
    // передачи смены (решение владельца 01.12.2026). Статический снимок держал
    // бы устаревшие права весь сеанс.
    const rightsSource = config.rights;
    const now = typeof config.now === 'function' ? config.now : function () { return Date.now(); };
    if (!transport) throw new TypeError('shift-management-requires-transport');
    if (!store || typeof store.visibleShifts !== 'function') throw new TypeError('shift-management-requires-store');

    let sequence = 0;
    function generatedOperationId() {
      sequence += 1;
      return 'op_' + Number(now()).toString(36) + '_' + sequence.toString(36)
        + '_' + Math.random().toString(36).slice(2, 8);
    }

    function newOperationId() {
      const generated = typeof config.newOperationId === 'function' ? config.newOperationId() : generatedOperationId();
      return isNonEmptyString(generated) ? generated : '';
    }

    function operationFor(value) {
      if (value === undefined || value === null) return newOperationId();
      return isNonEmptyString(value) ? value : '';
    }

    // Производный id фазы: сервер принимает только [A-Za-z0-9_-]{1,160}.
    function phaseId(base, phase) {
      const suffix = '-' + phase;
      const room = OPERATION_MAX - suffix.length;
      return (base.length > room ? base.slice(0, room) : base) + suffix;
    }

    function hasRight(name) {
      const rights = typeof rightsSource === 'function'
        ? (rightsSource() || {})
        : (isRecord(rightsSource) ? rightsSource : {});
      return rights[name] === true;
    }

    function readContext(shiftId) {
      try {
        return typeof store.context === 'function' ? store.context(shiftId) : null;
      } catch (_) {
        return null;
      }
    }

    function shiftRevisionOf(context) {
      if (!isRecord(context) || !isRecord(context.revisions)) return null;
      return revisionValue(context.revisions.shift);
    }

    function membersOf(context) {
      const members = context && context.snapshot && context.snapshot.members;
      return Array.isArray(members) ? members : [];
    }

    function memberOf(context, uid) {
      return membersOf(context).find(member => isRecord(member) && member.uid === uid) || null;
    }

    function visibleRows() {
      let raw = [];
      try {
        raw = store.visibleShifts();
      } catch (_) {
        raw = [];
      }
      return (Array.isArray(raw) ? raw : []).filter(row => isRecord(row) && VISIBLE_STATES[stateOf(row)]);
    }

    // Точный дубликат активной/закрывающейся смены запрещён (§3.1). Закрытая
    // смена того же ключа в visibleShifts не попадает и дубликатом не является.
    function isDuplicate(objectId, workDate, shiftType) {
      return visibleRows().some(row => row.objectId === objectId
        && row.workDate === workDate
        && shiftTypeOf(row) === shiftType);
    }

    function settle(response, extra) {
      if (response && response.ok === true) {
        return Object.assign({
          ok: true,
          code: 'ok',
          operationId: isNonEmptyString(response.operationId) ? response.operationId : (extra && extra.operationId) || null,
          replayed: response.replayed === true,
          result: response.result
        }, extra || {});
      }
      const error = response && isRecord(response.error) ? response.error : {};
      return Object.assign(
        fail(isNonEmptyString(error.code) ? error.code : 'transport-failed', isRecord(error.details) ? error.details : {}),
        extra || {}
      );
    }

    function canCreate() { return hasRight(RIGHTS.create); }
    function canManageMembers() { return hasRight(RIGHTS.members); }

    // Смена, открытая сейчас: по ней решается доступ к закрытию, когда экран
    // не передал конкретный id.
    function activeRow() {
      let id = '';
      try { id = typeof store.activeShiftId === 'function' ? store.activeShiftId() : ''; } catch (_) { id = ''; }
      return id ? rowOfShift(id) : null;
    }

    // Закрытие смены повторяет серверное правило (canCloseShift): хозяин смены,
    // старший прораб и администратор. Право матрицы `close_shift` само по себе
    // закрытия чужой смены не даёт — сервер всё равно откажет, — но прежнее
    // поведение для прораба сохраняем. Жалоба №41 (04.12.2026): без хозяйства в
    // проверке смена мастера висела в «закрывается», и закрыть её было нечем.
    function canClose(input) {
      const actor = currentActor();
      if (actor.role === 'admin' || actor.role === 'senior_foreman') return true;
      const row = input === undefined || input === null ? activeRow() : rowOfShift(input);
      const owner = ownerUidOf(row);
      if (isNonEmptyString(owner) && isNonEmptyString(actor.uid) && owner === actor.uid) return true;
      return hasRight(RIGHTS.close);
    }

    function canForceTransfer() { return hasRight(RIGHTS.forceTransfer); }

    // ---------- передача смены ----------

    // Хозяин смены — переданный ownerUid, а до первой передачи — автор
    // (startedByUid). Сервер считает так же (shift-join-v2.mjs), поэтому
    // клиент не выдумывает своё понятие хозяина.
    function ownerUidOf(row) {
      if (!isRecord(row)) return '';
      if (isNonEmptyString(row.ownerUid)) return row.ownerUid;
      return isNonEmptyString(row.startedByUid) ? row.startedByUid : '';
    }

    function rowOfShift(input) {
      const shiftId = typeof input === 'string'
        ? input
        : (isRecord(input) ? text(input.shiftId) : '');
      if (!shiftId) return null;
      const row = visibleRows().find(item => text(item.shiftId) === shiftId);
      if (row) return row;
      const context = readContext(shiftId);
      const snapshotShift = context && context.snapshot && context.snapshot.shift;
      return isRecord(snapshotShift) ? snapshotShift : null;
    }

    function currentActor() {
      if (typeof config.currentUser === 'function') {
        const value = config.currentUser();
        return isRecord(value) ? value : {};
      }
      return isRecord(config.currentUser) ? config.currentUser : {};
    }

    // Передавать смену может только её текущий хозяин и администратор.
    // Это UI-гейт: сервер проверяет то же правило сам.
    function canTransferOwner(input) {
      const row = isRecord(input) ? input : rowOfShift(input);
      if (!isRecord(row)) return false;
      const actor = currentActor();
      if (actor.role === 'admin') return true;
      if (!isNonEmptyString(actor.uid)) return false;
      const owner = ownerUidOf(row);
      return isNonEmptyString(owner) && owner === actor.uid;
    }

    async function transferOwner(input) {
      const settings = input || {};
      const shiftId = text(settings.shiftId);
      if (!shiftId) return fail('invalid-shift-id', { field: 'shiftId' });
      const row = rowOfShift(shiftId);
      if (!canTransferOwner(row || shiftId)) return fail('not-shift-owner', { shiftId });
      const uid = text(settings.uid);
      if (!uid) return fail('invalid-owner-target', { field: 'uid' });
      if (uid === ownerUidOf(row)) return fail('invalid-owner-target', { field: 'uid' });
      // Участник обязателен: передать смену человеку вне смены нельзя.
      const context = readContext(shiftId);
      const members = membersOf(context);
      if (members.length && !memberOf(context, uid)) return fail('owner-not-member', { shiftId, uid });
      if (!transport || typeof transport.transferOwner !== 'function') return fail('transport-unavailable');
      const operationId = operationFor(settings.operationId);
      if (!operationId) return fail('invalid-operation-id', { field: 'operationId' });
      const response = await transport.transferOwner({ operationId, shiftId, uid });
      const settled = settle(response, { operationId, shiftId });
      if (settled.ok) {
        // Хозяин меняется сразу в видимом списке, не дожидаясь следующего
        // опроса сервера: шапка и карточка смены должны показать нового
        // хозяина тем же действием.
        const updated = isRecord(response && response.result) && isRecord(response.result.shift)
          ? response.result.shift : null;
        if (updated && typeof store.replaceVisibleShifts === 'function') {
          const rows = visibleRows().map(item => text(item.shiftId) === shiftId
            ? Object.assign({}, item, {
              ownerUid: updated.ownerUid,
              ownerName: updated.ownerName,
              shiftRevision: updated.shiftRevision
            })
            : item);
          try { store.replaceVisibleShifts(rows); } catch (_) { /* обновится опросом */ }
        }
        settled.ownerUid = updated ? updated.ownerUid : uid;
        settled.ownerName = updated ? updated.ownerName : null;
      }
      return settled;
    }

    async function createShift(input) {
      const settings = input || {};
      if (!canCreate()) return fail('forbidden', { right: RIGHTS.create });
      const shiftType = settings.shiftType;
      if (!SHIFT_TYPES[shiftType]) return fail('invalid-shift-type', { field: 'shiftType' });
      if (!validWorkDate(settings.workDate)) return fail('invalid-work-date', { field: 'workDate' });
      const objectId = text(settings.objectId);
      if (!objectId) return fail('invalid-object-id', { field: 'objectId' });
      if (isDuplicate(objectId, settings.workDate, shiftType)) {
        return fail('duplicate-shift', { objectId, workDate: settings.workDate, shiftType });
      }
      const operationId = operationFor(settings.operationId);
      if (!operationId) return fail('invalid-operation-id', { field: 'operationId' });
      const payload = { operationId, objectId, workDate: settings.workDate, shiftType };
      const cycleMinutes = Number(settings.cycleMinutes);
      if (Number.isFinite(cycleMinutes) && cycleMinutes > 0) payload.cycleMinutes = cycleMinutes;
      return settle(await transport.createShift(payload), { operationId });
    }

    async function addMember(input) {
      const settings = input || {};
      if (!canManageMembers()) return fail('forbidden', { right: RIGHTS.members });
      const shiftId = text(settings.shiftId);
      if (!shiftId) return fail('invalid-shift-id', { field: 'shiftId' });
      const uid = text(settings.uid);
      if (!uid) return fail('invalid-uid', { field: 'uid' });
      const context = readContext(shiftId);
      const shiftRevision = shiftRevisionOf(context);
      if (shiftRevision === null) return fail('revision-unknown', { shiftId, field: 'shift' });
      const member = memberOf(context, uid);
      let membershipRevision = null;
      if (member) {
        membershipRevision = revisionValue(member.revision);
        // Строка участника есть, но её ревизия неизвестна: CAS без числа
        // означал бы «перезаписать что угодно».
        if (membershipRevision === null) return fail('revision-unknown', { shiftId, uid, field: 'membership' });
      }
      const operationId = operationFor(settings.operationId);
      if (!operationId) return fail('invalid-operation-id', { field: 'operationId' });
      return settle(await transport.addMember({
        operationId,
        shiftId,
        uid,
        expectedShiftRevision: shiftRevision,
        expectedMembershipRevision: membershipRevision
      }), { operationId, shiftId });
    }

    async function removeMember(input) {
      const settings = input || {};
      if (!canManageMembers()) return fail('forbidden', { right: RIGHTS.members });
      const shiftId = text(settings.shiftId);
      if (!shiftId) return fail('invalid-shift-id', { field: 'shiftId' });
      const uid = text(settings.uid);
      if (!uid) return fail('invalid-uid', { field: 'uid' });
      const context = readContext(shiftId);
      const shiftRevision = shiftRevisionOf(context);
      if (shiftRevision === null) return fail('revision-unknown', { shiftId, field: 'shift' });
      const member = memberOf(context, uid);
      const membershipRevision = member ? revisionValue(member.revision) : null;
      if (membershipRevision === null) return fail('revision-unknown', { shiftId, uid, field: 'membership' });
      const operationId = operationFor(settings.operationId);
      if (!operationId) return fail('invalid-operation-id', { field: 'operationId' });
      return settle(await transport.removeMember({
        operationId,
        shiftId,
        uid,
        expectedShiftRevision: shiftRevision,
        expectedMembershipRevision: membershipRevision
      }), { operationId, shiftId });
    }

    // Итоги берутся из receipt prepare; если сервер их там не прислал (§5.5
    // перечисляет только токен и ревизии), единственный честный источник —
    // снимок контекста этой смены, а не локальные счётчики экрана.
    function closeTotals(receipt, context) {
      const receiptTrips = Number(receipt && receipt.totalTrips);
      if (Number.isFinite(receiptTrips) && receiptTrips >= 0) {
        const receiptVolume = Number(receipt.totalVolume);
        return { totalTrips: receiptTrips, totalVolume: Number.isFinite(receiptVolume) ? receiptVolume : 0, source: 'receipt' };
      }
      const logs = context && context.snapshot && Array.isArray(context.snapshot.logs) ? context.snapshot.logs : [];
      const volume = logs.reduce((sum, log) => {
        const value = Number(log && log.volume);
        return Number.isFinite(value) ? sum + value : sum;
      }, 0);
      return { totalTrips: logs.length, totalVolume: volume, source: 'snapshot' };
    }

    async function closeShift(input) {
      const settings = input || {};
      const shiftId = text(settings.shiftId);
      if (!shiftId) return fail('invalid-shift-id', { field: 'shiftId' });
      if (!canClose(shiftId)) return fail('forbidden', { right: RIGHTS.close });
      const context = readContext(shiftId);
      const expectedShiftRevision = shiftRevisionOf(context);
      if (expectedShiftRevision === null) return fail('revision-unknown', { shiftId, field: 'shift' });
      const base = operationFor(settings.operationId);
      if (!base) return fail('invalid-operation-id', { field: 'operationId' });

      const phases = [];
      const prepared = await transport.prepareClose({
        operationId: phaseId(base, 'prepare'),
        shiftId,
        expectedShiftRevision
      });
      phases.push('prepare');
      if (!prepared || prepared.ok !== true) return settle(prepared, { operationId: base, phases });
      const receipt = isRecord(prepared.result) ? prepared.result : {};
      const closeToken = receipt.closeToken;
      if (!isNonEmptyString(closeToken)) {
        return fail('invalid-api-response', { reason: 'close-token-missing', phase: 'prepare' });
      }
      const archiveRevision = revisionValue(receipt.archiveRevision);
      if (archiveRevision === null || archiveRevision < 1) {
        return fail('invalid-api-response', { reason: 'archive-revision-missing', phase: 'prepare' });
      }
      let shiftRevision = revisionValue(receipt.shiftRevision);
      if (shiftRevision === null) {
        return fail('invalid-api-response', { reason: 'shift-revision-missing', phase: 'prepare' });
      }

      const totals = closeTotals(receipt, context);
      let markerRevision = null;
      if (totals.totalTrips > 0) {
        const materialId = text(settings.materialId);
        const volume = Number(settings.volume);
        if (!materialId || !Number.isFinite(volume) || volume < 0) {
          return Object.assign(
            fail('material-required', {
              totalTrips: totals.totalTrips,
              totalVolume: totals.totalVolume,
              archiveRevision,
              closeToken,
              shiftRevision
            }),
            { operationId: base, phases }
          );
        }
        const material = await transport.confirmMaterial({
          operationId: phaseId(base, 'material'),
          shiftId,
          closeToken,
          materialId,
          volume,
          expectedShiftRevision: shiftRevision,
          expectedArchiveRevision: archiveRevision,
          // null — значение CAS «маркера ещё нет», а не отсутствие поля.
          expectedMaterialMarkerRevision: null
        });
        phases.push('material');
        if (!material || material.ok !== true) return settle(material, { operationId: base, phases });
        const materialReceipt = isRecord(material.result) ? material.result : {};
        markerRevision = revisionValue(materialReceipt.materialMarkerRevision);
        if (markerRevision === null || markerRevision < 1) {
          return fail('invalid-api-response', { reason: 'material-marker-revision-missing', phase: 'material' });
        }
        const materialShiftRevision = revisionValue(materialReceipt.shiftRevision);
        if (materialShiftRevision !== null) shiftRevision = materialShiftRevision;
      }

      const finished = await transport.finishClose({
        operationId: phaseId(base, 'finish'),
        shiftId,
        closeToken,
        expectedShiftRevision: shiftRevision,
        expectedArchiveRevision: archiveRevision,
        expectedMaterialMarkerRevision: markerRevision
      });
      phases.push('finish');
      if (!finished || finished.ok !== true) return settle(finished, { operationId: base, phases });
      return {
        ok: true,
        code: 'closed',
        operationId: base,
        phases,
        result: finished.result,
        totals,
        closeToken
      };
    }

    // Отмена закрытия: смена возвращается в рабочее состояние. Права те же,
    // что у закрытия (хозяин, старший прораб, администратор), тело пустое —
    // только operationId, как у остальных команд (§5).
    async function cancelClose(input) {
      const settings = input || {};
      const shiftId = text(settings.shiftId);
      if (!shiftId) return fail('invalid-shift-id', { field: 'shiftId' });
      if (!canClose(shiftId)) return fail('forbidden', { right: RIGHTS.close });
      const operationId = operationFor(settings.operationId);
      if (!operationId) return fail('invalid-operation-id', { field: 'operationId' });
      const response = await transport.cancelClose({ operationId, shiftId });
      return settle(response, { operationId, shiftId });
    }

    function describe(input) {
      // Транспорт возвращает отказ как { ok: false, error: { code } }, а
      // settled-результат management — как { ok: false, code }. Без чтения
      // error.code экран лобби показывал общий текст «сообщите
      // администратору» даже для известных кодов (жалоба владельца
      // 01.12.2026 на бесконечные повторы заявки).
      let code = '';
      if (isNonEmptyString(input)) code = input;
      else if (isRecord(input)) {
        if (isNonEmptyString(input.code)) code = input.code;
        else if (isRecord(input.error) && isNonEmptyString(input.error.code)) code = input.error.code;
      }
      // Отказ заявки/смены виден в журнале админки с серверным кодом — иначе
      // по присланному логу нельзя понять, почему действие не прошло.
      if (code && typeof root.appLog === 'function') {
        try { root.appLog('error', 'shift', 'код ' + code); } catch (_) {}
      }
      return messageFor(code);
    }

    return {
      canCreate,
      canManageMembers,
      canClose,
      canForceTransfer,
      canTransferOwner,
      createShift,
      addMember,
      removeMember,
      transferOwner,
      closeShift,
      cancelClose,
      describe
    };
  }

  const api = { createShiftManagement };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.WorkingTestShiftManagement = api;
})(typeof window !== 'undefined' ? window : globalThis);
