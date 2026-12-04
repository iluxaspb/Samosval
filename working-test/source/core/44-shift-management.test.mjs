// Управление сменой (44-shift-management.js) — контракт design §5.2, §5.3,
// §5.5, §6, §7.
//
// Модуль без DOM и без сети: транспорт — шпион, который записывает фактические
// аргументы каждого вызова. Каждая проверка сравнивает переданное тело команды
// и порядок фаз, а не «функция вернула ok».
//
// Запуск: node --test working-test/source/core/44-shift-management.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const file = here + '44-shift-management.js';
const source = readFileSync(file, 'utf8');

const sandbox = { console, structuredClone };
const context = vm.createContext(sandbox);
vm.runInContext(source, context, { filename: file });
const managementApi = sandbox.WorkingTestShiftManagement || {};

const ALL_RIGHTS = {
  start_shift: true,
  close_shift: true,
  manage_shift_members: true,
  force_transfer_truck: true,
  edit_line: true
};

const shiftA = { shiftId: 'shift_a', state: 'active', objectId: 'object_1', objectName: 'Невский проспект', workDate: '2026-11-23', shiftType: 'day' };
const shiftB = { shiftId: 'shift_b', state: 'active', objectId: 'object_2', objectName: 'Пулково', workDate: '2026-11-23', shiftType: 'night' };

// Транспорт-шпион: любой вызванный метод попадает в calls вместе с копией
// аргументов. Прокси гарантирует, что неожиданный метод тоже будет замечен.
function spyTransport(handlers = {}) {
  const calls = [];
  const target = {};
  const transport = new Proxy(target, {
    get(object, prop) {
      if (typeof prop !== 'string') return undefined;
      if (!(prop in object)) {
        object[prop] = async input => {
          calls.push({ name: prop, input: input === undefined ? undefined : JSON.parse(JSON.stringify(input)) });
          const handler = handlers[prop];
          return handler ? handler(input, calls.length) : { ok: true, result: {} };
        };
      }
      return object[prop];
    }
  });
  return { calls, transport, names: () => calls.map(call => call.name) };
}

function makeStore({ rows = [shiftA, shiftB], contexts = {} } = {}) {
  return {
    visibleShifts: () => rows.map(row => ({ ...row })),
    context: shiftId => (contexts[shiftId] ? JSON.parse(JSON.stringify(contexts[shiftId])) : null)
  };
}

function setup({ rights = ALL_RIGHTS, rows, contexts, handlers, newOperationId, currentUser } = {}) {
  const spy = spyTransport(handlers);
  let counter = 0;
  const management = managementApi.createShiftManagement({
    transport: spy.transport,
    store: makeStore({ rows, contexts }),
    rights,
    currentUser: currentUser || { uid: 'u_owner', role: 'foreman', displayName: 'Пётр' },
    now: () => 1764000000000,
    newOperationId: newOperationId || (() => 'op_generated_' + (++counter))
  });
  return { ...spy, management };
}

function contextWith(shiftId, { shiftRevision = 7, members = [], logs = [] } = {}) {
  return {
    [shiftId]: {
      shiftId,
      revisions: { shift: shiftRevision },
      snapshot: { shiftId, members, logs, statuses: [] },
      badge: { pending: 0, closing: false, conflict: false }
    }
  };
}

test('модуль публикует полный контракт и не зависит от DOM', () => {
  assert.equal(typeof managementApi.createShiftManagement, 'function', 'глобальный контракт WorkingTestShiftManagement');
  const { management } = setup({});
  for (const name of ['canCreate', 'canManageMembers', 'canClose', 'canForceTransfer', 'createShift', 'addMember', 'removeMember', 'closeShift', 'cancelClose', 'describe']) {
    assert.equal(typeof management[name], 'function', name);
  }
});

test('без права команда не уходит на сервер: forbidden с именем права', async () => {
  const noStart = setup({ rights: { ...ALL_RIGHTS, start_shift: false } });
  const created = await noStart.management.createShift({ objectId: 'object_1', workDate: '2026-11-24', shiftType: 'day' });
  assert.equal(created.ok, false);
  assert.equal(created.code, 'forbidden');
  assert.equal(created.details.right, 'start_shift');
  assert.deepEqual(noStart.calls, [], 'createShift не дошёл до транспорта');

  const noMembers = setup({ rights: { ...ALL_RIGHTS, manage_shift_members: false }, contexts: contextWith('shift_a') });
  const added = await noMembers.management.addMember({ shiftId: 'shift_a', uid: 'uid_2' });
  assert.equal(added.code, 'forbidden');
  assert.equal(added.details.right, 'manage_shift_members');
  const removed = await noMembers.management.removeMember({ shiftId: 'shift_a', uid: 'uid_2' });
  assert.equal(removed.code, 'forbidden');
  assert.equal(removed.details.right, 'manage_shift_members');
  assert.deepEqual(noMembers.calls, []);

  const noClose = setup({ rights: { ...ALL_RIGHTS, close_shift: false }, contexts: contextWith('shift_a') });
  const closed = await noClose.management.closeShift({ shiftId: 'shift_a', materialId: 'sand', volume: 10 });
  assert.equal(closed.code, 'forbidden');
  assert.equal(closed.details.right, 'close_shift');
  assert.deepEqual(noClose.calls, []);

  assert.equal(setup({ rights: {} }).management.canCreate(), false);
  assert.equal(setup({ rights: { force_transfer_truck: true } }).management.canForceTransfer(), true);
});

test('создание смены: day/night, дата ГГГГ-ММ-ДД, объект и точный дубликат', async () => {
  const ok = setup({ rows: [shiftA] });
  const created = await ok.management.createShift({ operationId: 'op_create_1', objectId: 'object_2', workDate: '2026-11-24', shiftType: 'night', cycleMinutes: 30 });
  assert.equal(created.ok, true);
  assert.deepEqual(ok.calls.map(call => call.name), ['createShift']);
  assert.deepEqual(ok.calls[0].input, {
    operationId: 'op_create_1', objectId: 'object_2', workDate: '2026-11-24', shiftType: 'night', cycleMinutes: 30
  }, 'в команду ушло ровно §5.2-тело');

  const badType = setup({});
  const wrongType = await badType.management.createShift({ objectId: 'object_2', workDate: '2026-11-24', shiftType: 'morning' });
  assert.equal(wrongType.code, 'invalid-shift-type');
  assert.deepEqual(badType.calls, []);

  const badDate = setup({});
  for (const workDate of ['24.11.2026', '2026-13-01', '2026-11-31', '', '2026-1-4']) {
    const result = await badDate.management.createShift({ objectId: 'object_2', workDate, shiftType: 'day' });
    assert.equal(result.code, 'invalid-work-date', 'дата ' + JSON.stringify(workDate) + ' отклонена до запроса');
  }
  assert.deepEqual(badDate.calls, []);

  const noObject = setup({});
  const missingObject = await noObject.management.createShift({ objectId: '  ', workDate: '2026-11-24', shiftType: 'day' });
  assert.equal(missingObject.code, 'invalid-object-id');
  assert.deepEqual(noObject.calls, []);

  const duplicate = setup({ rows: [shiftA] });
  const same = await duplicate.management.createShift({ objectId: 'object_1', workDate: '2026-11-23', shiftType: 'day' });
  assert.equal(same.code, 'duplicate-shift', 'тот же объект+дата+тип среди видимых — дубликат');
  assert.deepEqual(duplicate.calls, []);

  const otherType = await duplicate.management.createShift({ objectId: 'object_1', workDate: '2026-11-23', shiftType: 'night' });
  assert.equal(otherType.ok, true, 'day и night одного объекта и даты не конфликтуют');

  const closedSameKey = setup({ rows: [{ ...shiftA, state: 'closed' }] });
  const afterClosed = await closedSameKey.management.createShift({ objectId: 'object_1', workDate: '2026-11-23', shiftType: 'day' });
  assert.equal(afterClosed.ok, true, 'закрытая смена того же ключа дубликатом не считается');
});

test('CAS берётся из фактического состояния контекста, undefined в тело не попадает', async () => {
  const contexts = contextWith('shift_a', { shiftRevision: 7, members: [{ uid: 'uid_2', revision: 3 }, { uid: 'uid_9', revision: 1 }] });
  const { management, calls } = setup({
    contexts,
    handlers: {
      prepareClose: () => ({ ok: true, replayed: false, result: { phase: 'prepared', closeToken: 'token_1', shiftRevision: 8, archiveId: 'closed_shift_a', archiveRevision: 1, materialMarkerRevision: null } }),
      finishClose: () => ({ ok: true, replayed: false, result: { phase: 'closed' } })
    }
  });
  const added = await management.addMember({ operationId: 'op_member_1', shiftId: 'shift_a', uid: 'uid_2' });
  assert.equal(added.ok, true);
  assert.deepEqual(calls[0].input, {
    operationId: 'op_member_1', shiftId: 'shift_a', uid: 'uid_2',
    expectedShiftRevision: 7, expectedMembershipRevision: 3
  }, 'ревизии взяты из снимка контекста');
  assert.equal(JSON.stringify(calls[0].input).includes('undefined'), false, 'в теле нет undefined');

  const addedNew = await management.addMember({ operationId: 'op_member_2', shiftId: 'shift_a', uid: 'uid_new' });
  assert.equal(addedNew.ok, true);
  assert.equal(calls[1].input.expectedMembershipRevision, null, 'новая строка участника — CAS «строки ещё нет»');

  const removed = await management.removeMember({ operationId: 'op_member_3', shiftId: 'shift_a', uid: 'uid_9' });
  assert.equal(removed.ok, true);
  assert.deepEqual(calls[2].input, {
    operationId: 'op_member_3', shiftId: 'shift_a', uid: 'uid_9',
    expectedShiftRevision: 7, expectedMembershipRevision: 1
  });

  const prepared = await management.closeShift({ operationId: 'op_close_1', shiftId: 'shift_a', materialId: 'sand', volume: 4 });
  assert.equal(prepared.ok, true);
  assert.equal(calls[3].name, 'prepareClose');
  assert.deepEqual(calls[3].input, { operationId: 'op_close_1-prepare', shiftId: 'shift_a', expectedShiftRevision: 7 });
});

test('без загруженного контекста ревизии неизвестны и команда не уходит', async () => {
  const { management, calls } = setup({ contexts: {} });
  for (const result of [
    await management.addMember({ shiftId: 'shift_a', uid: 'uid_2' }),
    await management.removeMember({ shiftId: 'shift_a', uid: 'uid_2' }),
    await management.closeShift({ shiftId: 'shift_a', materialId: 'sand', volume: 1 })
  ]) {
    assert.equal(result.ok, false);
    assert.equal(result.code, 'revision-unknown');
  }
  assert.deepEqual(calls, [], 'ни одна команда не ушла без ревизии');
});

test('конфликт ревизий не переигрывается молча и объясняется человеку', async () => {
  const contexts = contextWith('shift_a', { shiftRevision: 7, members: [{ uid: 'uid_2', revision: 3 }] });
  const { management, calls } = setup({
    contexts,
    handlers: {
      addMember: () => ({ ok: false, error: { code: 'revision-conflict', details: { expectedShiftRevision: 7, shiftRevision: 8 } } })
    }
  });
  const result = await management.addMember({ operationId: 'op_member_1', shiftId: 'shift_a', uid: 'uid_2' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'revision-conflict');
  assert.equal(result.details.shiftRevision, 8, 'безопасные детали сохранены');
  assert.equal(calls.length, 1, 'ровно один вызов транспорта, без автоматического повтора');
  const text = management.describe(result);
  assert.match(text, /изменил|обновите/i, 'describe объясняет причину: ' + text);
});

test('закрытие: три фазы по фактическим значениям receipt', async () => {
  const contexts = contextWith('shift_a', { shiftRevision: 7, logs: [{ id: 'log_1', shiftId: 'shift_a', volume: 99 }] });
  const { management, calls } = setup({
    contexts,
    handlers: {
      prepareClose: () => ({
        ok: true,
        replayed: false,
        result: { phase: 'prepared', closeToken: 'token_1', shiftRevision: 8, archiveId: 'closed_shift_a', archiveRevision: 1, materialMarkerRevision: null, totalTrips: 3, totalVolume: 12 }
      }),
      confirmMaterial: () => ({
        ok: true,
        replayed: false,
        result: { phase: 'material-confirmed', materialId: 'sand', volume: 12, archiveId: 'closed_shift_a', archiveRevision: 1, materialMarkerRevision: 1, shiftRevision: 8 }
      }),
      finishClose: () => ({ ok: true, replayed: false, result: { phase: 'closed' } })
    }
  });
  const result = await management.closeShift({ operationId: 'op_close_1', shiftId: 'shift_a', materialId: 'sand', volume: 12 });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.map(call => call.name), ['prepareClose', 'confirmMaterial', 'finishClose'], 'порядок фаз');
  assert.deepEqual(calls[0].input, { operationId: 'op_close_1-prepare', shiftId: 'shift_a', expectedShiftRevision: 7 });
  assert.deepEqual(calls[1].input, {
    operationId: 'op_close_1-material', shiftId: 'shift_a', closeToken: 'token_1', materialId: 'sand', volume: 12,
    expectedShiftRevision: 8, expectedArchiveRevision: 1, expectedMaterialMarkerRevision: null
  }, 'материал идёт с null-маркером и ожиданиями из receipt');
  assert.deepEqual(calls[2].input, {
    operationId: 'op_close_1-finish', shiftId: 'shift_a', closeToken: 'token_1',
    expectedShiftRevision: 8, expectedArchiveRevision: 1, expectedMaterialMarkerRevision: 1
  }, 'finish получает все три ожидания из receipt');
  assert.equal(result.phases.join(','), 'prepare,material,finish', 'все три фазы пройдены');
});

test('закрытие пустой смены пропускает материал и finish идёт с null-маркером', async () => {
  const contexts = contextWith('shift_a', { shiftRevision: 4, logs: [] });
  const { management, calls } = setup({
    contexts,
    handlers: {
      prepareClose: () => ({
        ok: true,
        replayed: false,
        result: { phase: 'prepared', closeToken: 'token_empty', shiftRevision: 5, archiveId: 'closed_shift_a', archiveRevision: 1, materialMarkerRevision: null }
      }),
      finishClose: () => ({ ok: true, replayed: false, result: { phase: 'closed' } })
    }
  });
  const result = await management.closeShift({ operationId: 'op_close_empty', shiftId: 'shift_a' });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.map(call => call.name), ['prepareClose', 'finishClose'], 'фаза материала пропущена');
  assert.deepEqual(calls[1].input, {
    operationId: 'op_close_empty-finish', shiftId: 'shift_a', closeToken: 'token_empty',
    expectedShiftRevision: 5, expectedArchiveRevision: 1, expectedMaterialMarkerRevision: null
  });
});

test('рейсы из receipt требуют материал, иначе фаза не выдумывает значения', async () => {
  const contexts = contextWith('shift_a', { shiftRevision: 2, logs: [{ id: 'log_1', shiftId: 'shift_a', volume: 6 }] });
  const { management, calls } = setup({
    contexts,
    handlers: {
      prepareClose: () => ({
        ok: true,
        replayed: false,
        result: { phase: 'prepared', closeToken: 'token_1', shiftRevision: 3, archiveId: 'closed_shift_a', archiveRevision: 1, materialMarkerRevision: null }
      })
    }
  });
  const result = await management.closeShift({ operationId: 'op_close_1', shiftId: 'shift_a' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'material-required');
  assert.equal(result.details.totalTrips, 1, 'число рейсов из снимка сервера');
  assert.equal(result.details.totalVolume, 6);
  assert.deepEqual(calls.map(call => call.name), ['prepareClose'], 'finish без материала не вызывается');
  assert.match(management.describe(result), /материал/i);
});

test('ошибка фазы останавливает цепочку и объясняется человеку', async () => {
  for (const [code, expected] of [['pending-operations', /ожида|подтвержд/i], ['detached-trip-open', /незавершённый рейс/i]]) {
    const contexts = contextWith('shift_a', { shiftRevision: 4, logs: [{ id: 'log_1', shiftId: 'shift_a', volume: 3 }] });
    const { management, calls } = setup({
      contexts,
      handlers: { prepareClose: () => ({ ok: false, error: { code, details: {} } }) }
    });
    const result = await management.closeShift({ operationId: 'op_close_1', shiftId: 'shift_a', materialId: 'sand', volume: 3 });
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.deepEqual(calls.map(call => call.name), ['prepareClose'], 'после ошибки prepare цепочка остановлена');
    const text = management.describe(result);
    assert.match(text, expected, 'describe объясняет причину: ' + text);
    if (code === 'detached-trip-open') assert.match(text, /другую смену/i, 'назван перевод рейса в другую смену');
  }
});

test('ошибка фазы материала тоже не доходит до finish', async () => {
  const contexts = contextWith('shift_a', { shiftRevision: 4, logs: [{ id: 'log_1', shiftId: 'shift_a', volume: 3 }] });
  const { management, calls } = setup({
    contexts,
    handlers: {
      prepareClose: () => ({ ok: true, replayed: false, result: { phase: 'prepared', closeToken: 'token_1', shiftRevision: 5, archiveId: 'closed_shift_a', archiveRevision: 1, materialMarkerRevision: null } }),
      confirmMaterial: () => ({ ok: false, error: { code: 'revision-conflict', details: { field: 'closeToken' } } })
    }
  });
  const result = await management.closeShift({ operationId: 'op_close_1', shiftId: 'shift_a', materialId: 'sand', volume: 3 });
  assert.equal(result.code, 'revision-conflict');
  assert.deepEqual(calls.map(call => call.name), ['prepareClose', 'confirmMaterial'], 'finish не вызван');
});

test('повтор closeShift с тем же operationId передаёт те же id операций', async () => {
  const contexts = contextWith('shift_a', { shiftRevision: 4, logs: [{ id: 'log_1', shiftId: 'shift_a', volume: 2 }] });
  const { management, calls } = setup({
    contexts,
    handlers: {
      prepareClose: () => ({ ok: true, replayed: false, result: { phase: 'prepared', closeToken: 'token_1', shiftRevision: 5, archiveId: 'closed_shift_a', archiveRevision: 1, materialMarkerRevision: null } }),
      confirmMaterial: () => ({ ok: true, replayed: false, result: { phase: 'material-confirmed', materialMarkerRevision: 1, shiftRevision: 5, archiveRevision: 1 } }),
      finishClose: () => ({ ok: true, replayed: false, result: { phase: 'closed' } })
    }
  });
  await management.closeShift({ operationId: 'op_close_same', shiftId: 'shift_a', materialId: 'sand', volume: 2 });
  const first = calls.map(call => call.input.operationId);
  await management.closeShift({ operationId: 'op_close_same', shiftId: 'shift_a', materialId: 'sand', volume: 2 });
  const second = calls.slice(3).map(call => call.input.operationId);
  assert.deepEqual(second, first, 'те же производные operationId: идемпотентность на сервере');
  assert.deepEqual(first, ['op_close_same-prepare', 'op_close_same-material', 'op_close_same-finish']);
});

test('describe покрывает стабильные коды v2 и не падает на неизвестном', () => {
  const { management } = setup({});
  const codes = ['shift-closed', 'not-shift-member', 'revision-conflict', 'pending-operations', 'detached-trip-open',
    'duplicate-shift', 'online-required', 'protocol-upgrade-required', 'forbidden', 'invalid-command'];
  for (const code of codes) {
    const text = management.describe({ code });
    assert.equal(typeof text, 'string', code);
    assert.ok(text.length > 8, 'человеческий текст для ' + code + ': ' + text);
    assert.notEqual(text, code, 'текст — не голый код: ' + code);
  }
  assert.match(management.describe('shift-closed'), /закрыт/i);
  assert.match(management.describe({ code: 'not-shift-member' }), /участник/i);
  assert.match(management.describe('online-required'), /сеть|онлайн/i);
  assert.match(management.describe('protocol-upgrade-required'), /обновите|версия/i);
  assert.match(management.describe('duplicate-shift'), /уже/i);
  assert.match(management.describe({ code: 'unknown-future-code' }), /не удалось|ошибк/i, 'неизвестный код даёт общий текст');
  // Без кода вовсе — прежний общий текст (код показывать нечего).
  assert.equal(management.describe(undefined), management.describe({}), 'undefined не роняет describe');
  assert.equal(management.describe({}), management.describe({ ok: false }), 'пустой объект не роняет describe');
  assert.match(management.describe(undefined), /Не удалось выполнить действие/);
});

test('участники: отказ по роли и отказ без права названы по-человечески', () => {
  const { management } = setup({});
  // Серверный member-not-eligible раньше падал в UNKNOWN_MESSAGE. Теперь у
  // него есть собственный текст. С 01.12.2026 участником может быть любая
  // активная роль, поэтому причина — неактивная или удалённая учётная запись,
  // а не список ролей.
  const ineligible = management.describe({ code: 'member-not-eligible' });
  assert.ok(!ineligible.includes('Не удалось выполнить действие'),
    'member-not-eligible не должен выглядеть как неизвестная ошибка: ' + ineligible);
  assert.match(ineligible, /учётную запись|учетную запись/i);
  assert.match(ineligible, /неактивна или удалена/i, 'текст называет настоящую причину: ' + ineligible);
  assert.doesNotMatch(ineligible, /старший прораб|прораб или мастер/i,
    'устаревший список ролей убран: ' + ineligible);
  // Локальный отказ без права manage_shift_members больше не «Обратитесь к
  // администратору»: текст называет право и того, кто добавляет участника.
  const forbidden = management.describe({ code: 'forbidden', details: { right: 'manage_shift_members' } });
  assert.ok(!forbidden.includes('Обратитесь к администратору'),
    'отказ без права не должен отправлять к администратору: ' + forbidden);
  assert.match(forbidden, /участник|добавить/i, 'текст про управление участниками: ' + forbidden);
});

// ---------- передача хозяина смены ----------

test('передать смену может только текущий хозяин и администратор', () => {
  const owned = { ...shiftA, ownerUid: 'u_owner' };
  const owner = setup({ rows: [owned], currentUser: { uid: 'u_owner', role: 'foreman' } });
  assert.equal(owner.management.canTransferOwner(owned), true, 'хозяин видит действие');
  const admin = setup({ rows: [owned], currentUser: { uid: 'u_admin', role: 'admin' } });
  assert.equal(admin.management.canTransferOwner(owned), true, 'администратор видит действие');
  const other = setup({ rows: [owned], currentUser: { uid: 'u_other', role: 'foreman' } });
  assert.equal(other.management.canTransferOwner(owned), false, 'чужой прораб не видит действие');
  const senior = setup({ rows: [owned], currentUser: { uid: 'u_sr', role: 'senior_foreman' } });
  assert.equal(senior.management.canTransferOwner(owned), false, 'старший прораб не хозяин — нельзя');
  const anon = setup({ rows: [owned], currentUser: {} });
  assert.equal(anon.management.canTransferOwner(owned), false, 'без uid действия нет');
});

test('передача смены уходит командой POST /owner с uid участника', async () => {
  const owned = { ...shiftA, ownerUid: 'u_owner' };
  const { management, calls } = setup({
    rows: [owned],
    contexts: contextWith('shift_a', { members: [{ uid: 'u_owner' }, { uid: 'u_2' }] }),
    currentUser: { uid: 'u_owner', role: 'foreman' },
    handlers: {
      transferOwner: () => ({ ok: true, replayed: false, result: { shift: { shiftId: 'shift_a', ownerUid: 'u_2', ownerName: 'Иван', shiftRevision: 8 } } })
    }
  });
  const result = await management.transferOwner({ shiftId: 'shift_a', uid: 'u_2' });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'transferOwner');
  assert.equal(calls[0].input.shiftId, 'shift_a');
  assert.equal(calls[0].input.uid, 'u_2');
  assert.equal(result.ownerUid, 'u_2');
});

test('передача смены: чужому, самому себе и человеку вне смены команда не уходит', async () => {
  const owned = { ...shiftA, ownerUid: 'u_owner' };
  const stranger = setup({ rows: [owned], currentUser: { uid: 'u_other', role: 'foreman' } });
  const denied = await stranger.management.transferOwner({ shiftId: 'shift_a', uid: 'u_2' });
  assert.equal(denied.code, 'not-shift-owner');
  assert.equal(stranger.calls.length, 0);

  const owner = setup({ rows: [owned], currentUser: { uid: 'u_owner', role: 'foreman' } });
  const self = await owner.management.transferOwner({ shiftId: 'shift_a', uid: 'u_owner' });
  assert.equal(self.code, 'invalid-owner-target');
  assert.equal(owner.calls.length, 0);

  const outsider = setup({
    rows: [owned],
    contexts: contextWith('shift_a', { members: [{ uid: 'u_owner' }] }),
    currentUser: { uid: 'u_owner', role: 'foreman' }
  });
  const outside = await outsider.management.transferOwner({ shiftId: 'shift_a', uid: 'u_9' });
  assert.equal(outside.code, 'owner-not-member');
  assert.equal(outsider.calls.length, 0);
});

test('отмена закрытия уходит командой с operationId и без ревизий', async () => {
  const ok = setup({ rows: [Object.assign({}, shiftA, { state: 'closing', closing: true })] });
  const result = await ok.management.cancelClose({ operationId: 'op_cancel_1', shiftId: 'shift_a' });
  assert.equal(result.ok, true);
  assert.deepEqual(ok.calls.map(call => call.name), ['cancelClose']);
  assert.deepEqual(ok.calls[0].input, { operationId: 'op_cancel_1', shiftId: 'shift_a' },
    'тело отмены — только operationId и смена');

  // Без operationId команда не уходит вовсе: сервер не примет её без ключа.
  const generated = await setup({}).management.cancelClose({ shiftId: 'shift_a' });
  assert.equal(generated.ok, true);
  const noRight = setup({ rights: Object.assign({}, ALL_RIGHTS, { close_shift: false }) });
  const denied = await noRight.management.cancelClose({ shiftId: 'shift_a' });
  assert.equal(denied.code, 'forbidden');
  assert.equal(denied.details.right, 'close_shift');
  assert.deepEqual(noRight.calls, [], 'без права команда не дошла до транспорта');

  const noShift = setup({});
  assert.equal((await noShift.management.cancelClose({})).code, 'invalid-shift-id');
  assert.deepEqual(noShift.calls, []);
});

test('отмена закрытия объясняет отказ сервера по-человечески', async () => {
  const busy = setup({
    handlers: { cancelClose: () => ({ ok: false, error: { code: 'close-cancel-blocked' } }) }
  });
  const result = await busy.management.cancelClose({ shiftId: 'shift_a' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'close-cancel-blocked');
  assert.match(busy.management.describe(result), /архив готов/);

  const notClosing = setup({
    handlers: { cancelClose: () => ({ ok: false, error: { code: 'shift-not-closing' } }) }
  });
  const again = await notClosing.management.cancelClose({ shiftId: 'shift_a' });
  assert.match(notClosing.management.describe(again), /отменять нечего/);
});

test('коды закрытия и заявок объяснены точным текстом, а не общим «сообщите администратору»', () => {
  const { management } = setup({});
  const expected = {
    'shift-closing': 'Смена сейчас закрывается. Присоединиться к ней нельзя — попросите открыть новую смену или подождите, пока её закроют.',
    'join-blocked': 'В эту смену вход закрыт: заявку отклонили до конца смены.',
    'join-already-member': 'Вы уже участник этой смены.',
    'close-cancel-blocked': 'Отменить закрытие уже нельзя: архив готов. Завершите закрытие кнопкой «Закрыть смену» на линии.',
    'shift-not-closing': 'Смена не закрывается, отменять нечего.',
    'member-not-eligible': 'Эту учётную запись нельзя добавить в смену: она неактивна или удалена.'
  };
  for (const code of Object.keys(expected)) {
    assert.equal(management.describe({ code }), expected[code], code);
    assert.notEqual(management.describe(code), management.describe('unknown-future-code'),
      'код ' + code + ' не проваливается в общий текст');
  }
  assert.doesNotMatch(management.describe('member-not-eligible'), /старший прораб|прораб или мастер/,
    'старое правило про роли убрано');
});

test('describe читает код и из ответа транспорта (error.code), а не только из settled', () => {
  const { management } = setup({});
  // Так отказ приходит из 41-v2-transport.js: код лежит в error.code.
  const transportResult = { ok: false, error: { code: 'shift-closing', details: {} } };
  assert.match(management.describe(transportResult), /Смена сейчас закрывается/,
    'лобби получает точный текст, а не общий');
  assert.match(management.describe({ ok: false, error: { code: 'join-already-member' } }), /уже участник/);
  assert.match(management.describe({ ok: false, code: 'join-blocked' }), /вход закрыт/i,
    'settled-результат тоже читается');
});

// ---------- коды связи, входа и заявок (жалоба владельца 01.12.2026) ----------
//
// Лопатёр жал «Присоединиться», а получал общее «сообщите администратору»:
// сервер и транспорт отдают много разных кодов, а русского текста для них не
// было. Здесь каждый такой код закреплён своим текстом.

test('describe: коды связи, входа и заявок дают свой текст, а не общий', () => {
  const { management } = setup({});
  const expected = {
    'api-timeout': 'Сервер не ответил вовремя. Проверьте связь и повторите.',
    'api-unreachable': 'Нет связи с сервером. Проверьте интернет и повторите.',
    'api-aborted': 'Запрос прерван. Повторите действие.',
    'v2-transport-failure': 'Не удалось получить ответ сервера. Повторите действие.',
    'authentication-required': 'Вход не подтверждён. Войдите заново.',
    'authentication-unavailable': 'Не удалось подтвердить вход: нет связи. Повторите.',
    'shift-not-visible': 'Эта смена вам сейчас не видна. Обновите экран.',
    'join-request-not-allowed': 'В эту смену сейчас нельзя попроситься: она закрыта или вход уже решён.',
    'join-request-not-pending': 'Заявка уже рассмотрена. Обновите экран.',
    'join-request-changed': 'Заявку изменили с другого устройства. Обновите экран.',
    'join-request-not-found': 'Заявка не найдена. Обновите экран.',
    'operation-id-reused': 'Действие уже отправлялось. Обновите экран, чтобы увидеть результат.',
    'maintenance': 'Сейчас технические работы. Попробуйте позже.',
    'not-found': 'Такого действия на сервере нет. Обновите страницу.',
    'method-not-allowed': 'Сервер не поддерживает это действие. Обновите страницу.',
    'archive-changed': 'Архив изменился, пока шло действие. Обновите экран.'
  };
  for (const code of Object.keys(expected)) {
    assert.equal(management.describe({ code }), expected[code], code);
    assert.equal(management.describe(code), expected[code], 'строка-код тоже читается: ' + code);
  }
  const texts = new Set(Object.values(expected));
  assert.equal(texts.size, Object.keys(expected).length, 'у каждого кода свой текст, без склеек');
});

test('describe: HTTP-статусы разбираются шаблоном', () => {
  const { management } = setup({});
  assert.equal(management.describe('api-http-401'), 'Нужно войти заново.');
  assert.equal(management.describe('api-http-403'), 'Вам это недоступно.');
  assert.equal(management.describe('api-http-404'), 'Не найдено. Обновите экран.');
  assert.equal(management.describe('api-http-409'), 'Данные уже изменились. Обновите экран.');
  assert.equal(management.describe('api-http-429'), 'Слишком много запросов. Подождите немного.');
  assert.equal(management.describe('api-http-500'), 'Ошибка на сервере. Повторите позже.');
  assert.equal(management.describe('api-http-503'), 'Ошибка на сервере. Повторите позже.',
    '503 — тоже ошибка сервера');
  assert.equal(management.describe('api-http-502'), management.describe('api-http-599'),
    'любой 5xx даёт один и тот же текст');
});

test('describe: неизвестный код показывается человеку, а не прячется', () => {
  const { management } = setup({});
  const text = management.describe({ code: 'weird-code' });
  assert.match(text, /weird-code/, 'код виден в тексте: ' + text);
  assert.match(text, /Обновите экран и повторите/);
  assert.notEqual(text, management.describe(undefined), 'неизвестный код не выдаётся за отсутствие кода');
  // Без кода вовсе — прежний общий текст.
  assert.equal(management.describe(undefined),
    'Не удалось выполнить действие. Обновите экран и повторите; если ошибка повторяется — сообщите администратору.');
});

test('describe: error.code и code дают одинаковый текст', () => {
  const { management } = setup({});
  const fromError = management.describe({ ok: false, error: { code: 'api-timeout' } });
  const fromSettled = management.describe({ ok: false, code: 'api-timeout' });
  assert.equal(fromError, fromSettled);
  assert.equal(fromError, 'Сервер не ответил вовремя. Проверьте связь и повторите.');
});

test('describe: ни один известный код не отправляет к администратору', () => {
  const { management } = setup({});
  // `invalid-api-response` сознательно оставлен прежним: это настоящий
  // неожиданный ответ сервера, и там совет «сообщите администратору» уместен.
  const codes = [
    'shift-closed', 'not-shift-member', 'revision-conflict', 'shift-changed', 'truck-not-on-shift',
    'pending-operations', 'detached-trip-open', 'duplicate-shift', 'online-required',
    'protocol-upgrade-required', 'forbidden', 'not-shift-owner', 'owner-not-member',
    'invalid-owner-target', 'member-not-eligible', 'shift-closing', 'join-blocked',
    'join-already-member', 'close-cancel-blocked', 'shift-not-closing', 'invalid-command',
    'invalid-shift-type', 'invalid-work-date', 'invalid-object-id', 'invalid-object-name',
    'object-create-failed', 'invalid-shift-id', 'invalid-uid', 'invalid-operation-id',
    'revision-unknown', 'material-required', 'transport-failed',
    'api-timeout', 'api-unreachable', 'api-aborted', 'v2-transport-failure',
    'authentication-required', 'authentication-unavailable', 'unauthenticated',
    'shift-not-visible', 'join-request-not-allowed', 'join-request-not-pending',
    'join-request-changed', 'join-request-not-found', 'operation-id-reused',
    'archive-changed', 'maintenance', 'not-found', 'method-not-allowed', 'internal',
    'api-http-401', 'api-http-403', 'api-http-404', 'api-http-409', 'api-http-429',
    'api-http-500', 'api-http-503', 'api-http-599'
  ];
  for (const code of codes) {
    const text = management.describe(code);
    assert.doesNotMatch(text, /сообщите администратору/i, 'код ' + code + ' ведёт к администратору: ' + text);
    assert.doesNotMatch(text, /^Не удалось выполнить действие \(код:/, 'код ' + code + ' остался неизвестным');
  }
});

test('права читаются на каждый вызов: передал смену — потерял управление', async () => {
  // Решение владельца 01.12.2026: хозяин получает расширение по факту
  // хозяйства. Статический снимок прав держал бы его весь сеанс, поэтому
  // менеджер принимает функцию и спрашивает права в момент команды.
  const spy = spyTransport();
  let rights = { ...ALL_RIGHTS };
  const management = managementApi.createShiftManagement({
    transport: spy.transport,
    store: makeStore({ contexts: contextWith('shift_a', { members: [{ uid: 'uid_2', revision: 3 }] }) }),
    rights: () => rights,
    currentUser: { uid: 'u_owner', role: 'foreman' },
    now: () => 1764000000000,
    newOperationId: () => 'op_owner_1'
  });
  assert.equal(management.canManageMembers(), true);
  const added = await management.addMember({ shiftId: 'shift_a', uid: 'uid_2' });
  assert.equal(added.ok, true);
  assert.deepEqual(spy.calls.map(call => call.name), ['addMember']);

  // Хозяйство передали: хозяин стал обычным участником, права — как у роли.
  rights = { ...ALL_RIGHTS, manage_shift_members: false };
  assert.equal(management.canManageMembers(), false);
  const denied = await management.addMember({ shiftId: 'shift_a', uid: 'uid_2' });
  assert.equal(denied.code, 'forbidden');
  assert.deepEqual(spy.calls.map(call => call.name), ['addMember'], 'вторая команда на сервер не ушла');
});

// Жалоба №41 (04.12.2026): смена мастера висела в «закрывается», и закрыть её
// было нечем. Сервер разрешает закрытие хозяину смены (canCloseShift), а клиент
// смотрел только на право матрицы close_shift, которого у мастера нет. Теперь
// клиент повторяет серверное правило: хозяин закрывает свою смену без права.
test('№41: хозяин-мастер закрывает свою смену без права close_shift', async () => {
  const owned = { ...shiftA, startedByUid: 'debug_master' };
  const { management, calls } = setup({
    rows: [owned],
    rights: { ...ALL_RIGHTS, close_shift: false },
    currentUser: { uid: 'debug_master', role: 'master' },
    contexts: contextWith('shift_a'),
    handlers: {
      prepareClose: () => ({ ok: true, result: { phase: 'prepared', closeToken: 'token_1', shiftRevision: 8, archiveId: 'closed_shift_a', archiveRevision: 1 } }),
      finishClose: () => ({ ok: true, result: { phase: 'closed' } })
    }
  });
  assert.equal(management.canClose('shift_a'), true, 'хозяин видит закрытие');
  const closed = await management.closeShift({ shiftId: 'shift_a', operationId: 'op_owner_close' });
  assert.equal(closed.ok, true, 'смена закрылась: ' + JSON.stringify(closed));
  assert.deepEqual(calls.map(call => call.name), ['prepareClose', 'finishClose']);
});

test('№41: хозяин-мастер завершает и отменяет зависшее закрытие', async () => {
  const closing = { ...shiftA, state: 'closing', startedByUid: 'debug_master' };
  const { management, calls } = setup({
    rows: [closing],
    rights: { ...ALL_RIGHTS, close_shift: false },
    currentUser: { uid: 'debug_master', role: 'master' },
    contexts: contextWith('shift_a')
  });
  assert.equal(management.canClose('shift_a'), true, 'кнопки закрытия доступны хозяину');
  const cancelled = await management.cancelClose({ shiftId: 'shift_a', operationId: 'op_owner_cancel' });
  assert.equal(cancelled.ok, true, 'закрытие отменилось: ' + JSON.stringify(cancelled));
  assert.deepEqual(calls.map(call => call.name), ['cancelClose']);
});

test('№41: чужой человек без права смену не закрывает', async () => {
  const owned = { ...shiftA, startedByUid: 'debug_master' };
  const { management, calls } = setup({
    rows: [owned],
    rights: { ...ALL_RIGHTS, close_shift: false },
    currentUser: { uid: 'u_stranger', role: 'master' },
    contexts: contextWith('shift_a')
  });
  assert.equal(management.canClose('shift_a'), false, 'чужой смены не касается');
  const denied = await management.closeShift({ shiftId: 'shift_a' });
  assert.equal(denied.code, 'forbidden');
  assert.deepEqual(calls, [], 'команда на сервер не ушла');
});

test('№41: администратор и старший прораб закрывают любую смену', () => {
  const owned = { ...shiftA, startedByUid: 'debug_master' };
  for (const role of ['admin', 'senior_foreman']) {
    const { management } = setup({
      rows: [owned],
      rights: { ...ALL_RIGHTS, close_shift: false },
      currentUser: { uid: 'u_other', role },
      contexts: contextWith('shift_a')
    });
    assert.equal(management.canClose('shift_a'), true, role + ' закрывает смену');
  }
});
