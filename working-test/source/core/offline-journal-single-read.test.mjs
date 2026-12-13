// Аудит 106, пункт 16: одно чтение офлайн-журнала на обход смены.
//
// Дефект (BASE 103edf47): `markOfflineCards` в `features/offline-feedback.js`
// зовёт `offlinePendingForTruck(id)` на каждую карточку, а тот каждый раз
// заново читает журнал: `offlineJournalRead()` → `localStorage.getItem` +
// `JSON.parse` + `filter`. На 30 карточках это 30 чтений и 30 разборов JSON за
// один тик таймера (раз в секунду) и столько же на каждую мутацию списка.
//
// Здесь проверяется форма решения: один снимок журнала на обход, дальше поиск
// по карте. Долговременного кеша нет — снимок живёт ровно один вызов, поэтому
// после добавления, повтора и снятия ожидания следующий обход видит свежее
// состояние (устаревший кеш не появляется).
//
// Контракт п.9 (`offlineJournalRead` = пусто/ок/ошибка, сентинел нечитаемого,
// `offlineJournalWrite` перечитывает и бросает) здесь НЕ меняется и проверяется
// отдельно: нечитаемый журнал по-прежнему даёт флаг на всех карточках и
// сентинел в счётчике.
//
// Хранилище в памяти, без сети/БД/DOM. Запуск (Node 26):
//   node --test working-test/source/core/offline-journal-single-read.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const shifts = readFileSync(join(here, '15-shifts.js'), 'utf8');
const feedback = readFileSync(join(here, '..', 'features', 'offline-feedback.js'), 'utf8');
const formatting = readFileSync(join(here, '03-formatting.js'), 'utf8');

const JOURNAL_KEY = 'samosval_working_test_offline_v1_samosval-test_main_workspace_u1';
const TRUCKS = 30;
const TRIPS = 20;

// localStorage в памяти со счётчиком чтений ключа журнала. Счётчик считает
// именно `getItem` журнала: остальные ключи (кеш сессии, настройки) не в счёт.
function makeStorage(initial = {}, options = {}) {
  const map = new Map(Object.entries(initial));
  const counts = { journal: 0, other: 0 };
  return {
    counts,
    reset() { counts.journal = 0; counts.other = 0; },
    getItem(k) {
      if (k === JOURNAL_KEY) counts.journal++; else counts.other++;
      if (options.throwOnJournal && k === JOURNAL_KEY) throw new Error('storage недоступно');
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    key(i) { return Array.from(map.keys())[i] ?? null; },
    get length() { return map.size; },
    raw(k) { return map.has(k) ? map.get(k) : null; },
  };
}

function op(i, extra = {}) {
  return { id: 'op' + i, truckId: 't' + i, shiftId: 's1', status: 'pending', type: 'load', volume: 12, createdAt: i, ...extra };
}

function journal(items) {
  return { [JOURNAL_KEY]: JSON.stringify(items) };
}

// Срез 15-shifts.js от ключа журнала до конца счётчика (та же граница, что в
// journal-read-error.test.mjs). Срез обязан оставаться исполняемым и
// самодостаточным: storage-quota.test.mjs режет его ещё уже.
function journalSandbox(storage, extra = {}) {
  const start = shifts.indexOf('const offlineJournalKey=');
  const end = shifts.indexOf('// navigator.onLine is only a browser hint', start);
  assert.ok(start >= 0 && end > start, 'блок журнала найден в 15-shifts.js');
  const sandbox = {
    localStorage: storage,
    isNasRuntime: () => false,
    state: { shift: { id: 's1' } },
    currentUid: 'u1',
    firebaseConfig: { projectId: 'samosval-test' },
    WORKSPACE_ID: 'main_workspace',
    updateSyncUI() {},
    console: { log() {}, warn() {}, error() {} },
    ...extra,
  };
  vm.createContext(sandbox);
  vm.runInContext(shifts.slice(start, end), sandbox, { filename: '15-shifts.js' });
  return sandbox;
}

// Один обход карточек так, как его делает `markOfflineCards`: снимок журнала —
// один раз на обход, дальше отметка для каждой карточки. На старом коде
// снимка нет (`offlinePendingSnapshot` отсутствует), поэтому каждая карточка
// читает журнал сама — ровно то, что измеряет RED.
function pass(sb, ids) {
  // На старом коде снимка нет: подставляем пустой объект-заглушку, чтобы
  // провал был утверждением («снимка нет»), а не TypeError из-за null.
  const snap = typeof sb.offlinePendingSnapshot === 'function'
    ? sb.offlinePendingSnapshot()
    : { missing: true };
  const flags = {};
  for (const id of ids) flags[id] = sb.offlinePendingForTruck(id, snap);
  return { flags, snap };
}

function truckIds(n = TRUCKS) {
  return Array.from({ length: n }, (_, i) => 't' + (i + 1));
}

// ===== J1/J2: одно чтение журнала на обход =====

test('T1: обход 30 карточек читает журнал один раз (BASE — 30)', () => {
  const items = Array.from({ length: 20 }, (_, i) => op(i + 1));
  const storage = makeStorage(journal(items));
  const sb = journalSandbox(storage);
  storage.reset();
  const r = pass(sb, truckIds());
  assert.equal(storage.counts.journal, 1,
    'обход 30 карточек прочитал журнал ' + storage.counts.journal + ' раз вместо одного');
  assert.equal(r.snap && r.snap.unreadable, false, 'читаемый журнал не помечен как нечитаемый');
  // Отметки — на конкретных машинах: 20 записей ожидания, остальные 10 чисты.
  for (let i = 1; i <= TRUCKS; i++) {
    assert.equal(r.flags['t' + i], i <= 20, 'флаг машины t' + i + ' не совпал с журналом');
  }
});

test('T2: повтор обхода — снова одно чтение и те же отметки', () => {
  const storage = makeStorage(journal(Array.from({ length: 20 }, (_, i) => op(i + 1))));
  const sb = journalSandbox(storage);
  const first = pass(sb, truckIds());
  storage.reset();
  const second = pass(sb, truckIds());
  assert.equal(storage.counts.journal, 1, 'повторный обход прочитал журнал ' + storage.counts.journal + ' раз');
  assert.deepEqual(second.flags, first.flags, 'повтор обхода изменил отметки');
});

test('T3: одна машина из 30 — одно чтение и флаг только у неё', () => {
  const storage = makeStorage(journal([op(7)]));
  const sb = journalSandbox(storage);
  storage.reset();
  const r = pass(sb, truckIds());
  assert.equal(storage.counts.journal, 1, 'обход прочитал журнал ' + storage.counts.journal + ' раз');
  const flagged = Object.keys(r.flags).filter(id => r.flags[id]);
  assert.deepEqual(flagged, ['t7'], 'ожидание отмечено не на той машине: ' + JSON.stringify(flagged));
});

// ===== J4–J6: добавление, повтор, снятие ожидания =====

test('T4: добавление записи видно следующему обходу без устаревшего кеша', () => {
  const storage = makeStorage(journal([]));
  const sb = journalSandbox(storage);
  assert.equal(pass(sb, truckIds()).flags.t9, false, 'пустой журнал не должен отмечать машину');
  // Новое действие попало в журнал (offlineQueueAction пишет через offlineJournalWrite).
  sb.offlineJournalWrite([op(9, { id: 'new9', truckId: 't9' })]);
  storage.reset();
  const after = pass(sb, truckIds());
  assert.equal(storage.counts.journal, 1, 'обход после добавления прочитал журнал ' + storage.counts.journal + ' раз');
  assert.equal(after.flags.t9, true, 'добавленная запись не видна следующему обходу — устаревший кеш');
});

test('T5: снятие ожидания снимает отметку на следующем обходе', () => {
  const storage = makeStorage(journal([op(4)]));
  const sb = journalSandbox(storage);
  assert.equal(pass(sb, truckIds()).flags.t4, true, 'ожидание t4 должно быть отмечено');
  // Запись ушла из журнала (подтверждена и доставлена) — журнал переписан.
  sb.offlineJournalWrite([]);
  storage.reset();
  const after = pass(sb, truckIds());
  assert.equal(storage.counts.journal, 1, 'обход после снятия ожидания прочитал журнал ' + storage.counts.journal + ' раз');
  assert.equal(after.flags.t4, false, 'снятое ожидание всё ещё отмечено — устаревший кеш');
});

test('T6: неудачный повтор оставляет отметку, успешный — снимает', () => {
  const storage = makeStorage(journal([op(5)]));
  const sb = journalSandbox(storage);
  // Неудачный повтор: запись осталась pending (сервер не подтвердил).
  sb.offlineJournalWrite([op(5)]);
  storage.reset();
  assert.equal(pass(sb, truckIds()).flags.t5, true, 'неудачный повтор потерял отметку ожидания');
  // Успешный повтор: сервер подтвердил, запись помечена confirmed.
  sb.offlineJournalWrite([op(5, { status: 'confirmed' })]);
  storage.reset();
  const after = pass(sb, truckIds());
  assert.equal(storage.counts.journal, 1, 'обход после успешного повтора прочитал журнал ' + storage.counts.journal + ' раз');
  assert.equal(after.flags.t5, false, 'подтверждённая запись продолжает отмечаться');
});

// ===== Пустой журнал и нечитаемый журнал (контракт п.9) =====

test('T7: пустой журнал — ноль отметок, одно чтение, не ошибка', () => {
  for (const initial of [{}, journal([])]) {
    const storage = makeStorage(initial);
    const sb = journalSandbox(storage);
    storage.reset();
    const r = pass(sb, truckIds());
    assert.equal(storage.counts.journal, 1, 'пустой журнал прочитан ' + storage.counts.journal + ' раз');
    assert.equal(r.snap.unreadable, false, 'пустой журнал — не ошибка чтения');
    assert.equal(Object.values(r.flags).filter(Boolean).length, 0, 'пустой журнал дал отметки');
    assert.equal(sb.offlinePendingCount(), 0, 'счётчик пустого журнала не 0');
  }
});

test('T8: нечитаемый журнал — одно чтение, отметки на всех, байты целы, сентинел', () => {
  const bytes = '{"pending":[]}';
  const storage = makeStorage({ [JOURNAL_KEY]: bytes });
  const sb = journalSandbox(storage);
  storage.reset();
  const r = pass(sb, truckIds());
  assert.equal(storage.counts.journal, 1, 'нечитаемый журнал прочитан ' + storage.counts.journal + ' раз');
  assert.equal(r.snap.unreadable, true, 'нечитаемый журнал не помечен ошибкой');
  assert.equal(Object.values(r.flags).filter(Boolean).length, TRUCKS,
    'нечитаемый журнал должен блокировать все машины, а не молчать');
  assert.equal(storage.raw(JOURNAL_KEY), bytes, 'исходные байты журнала перезаписаны');
  assert.ok(sb.offlinePendingCount() >= 1, 'счётчик нечитаемого журнала не даёт сентинел');
});

test('T9: частично битый массив — уцелевшая запись не теряется, обход блокирован', () => {
  const storage = makeStorage({ [JOURNAL_KEY]: JSON.stringify([op(3), { id: 'broken' }]) });
  const sb = journalSandbox(storage);
  storage.reset();
  const r = pass(sb, truckIds());
  assert.equal(storage.counts.journal, 1, 'битый журнал прочитан ' + storage.counts.journal + ' раз');
  assert.equal(r.snap.unreadable, true, 'частично битый массив не помечен ошибкой');
  assert.equal(r.flags.t3, true, 'уцелевшая запись t3 потеряна');
  assert.ok(sb.offlinePendingOps().some(x => x.id === 'op3'), 'уцелевшая запись не видна в очереди');
});

test('T10: исключение хранилища — ошибка, а не «журнал пуст»', () => {
  const storage = makeStorage({}, { throwOnJournal: true });
  const sb = journalSandbox(storage);
  storage.reset();
  const r = pass(sb, truckIds());
  assert.equal(storage.counts.journal, 1, 'сбойное хранилище опрошено ' + storage.counts.journal + ' раз');
  assert.equal(r.snap.unreadable, true, 'исключение хранилища не помечено ошибкой');
  assert.equal(Object.values(r.flags).filter(Boolean).length, TRUCKS, 'сбой чтения не заблокировал машины');
});

// ===== Границы: чужая смена, нет смены, одиночный вызов =====

test('T11: запись чужой смены не даёт отметку', () => {
  const storage = makeStorage(journal([op(2, { shiftId: 'other' }), op(3)]));
  const sb = journalSandbox(storage);
  storage.reset();
  const r = pass(sb, truckIds());
  assert.equal(storage.counts.journal, 1, 'обход прочитал журнал ' + storage.counts.journal + ' раз');
  assert.equal(r.flags.t2, false, 'запись чужой смены отметила машину');
  assert.equal(r.flags.t3, true, 'запись своей смены не отметила машину');
});

test('T12: без активной смены отметок нет, чтение одно', () => {
  const storage = makeStorage(journal([op(1)]));
  const sb = journalSandbox(storage, { state: { shift: null } });
  storage.reset();
  const r = pass(sb, truckIds());
  assert.equal(storage.counts.journal, 1, 'обход без смены прочитал журнал ' + storage.counts.journal + ' раз');
  assert.equal(Object.values(r.flags).filter(Boolean).length, 0, 'без смены появились отметки');
});

test('T13: одиночный вызов по-прежнему читает журнал сам (контракт для шлюзов)', () => {
  const storage = makeStorage(journal([op(1)]));
  const sb = journalSandbox(storage);
  pass(sb, truckIds()); // прогреваем «снимок»
  storage.reset();
  assert.equal(sb.offlinePendingForTruck('t1'), true, 'одиночный вызов потерял ожидание');
  assert.equal(storage.counts.journal, 1, 'одиночный вызов не прочитал журнал (зависит от чужого снимка)');
});

// ===== J8: getLogs по-прежнему подмешивает локальную погрузку =====

test('T14: getLogs подмешивает неподтверждённую локальную погрузку', () => {
  const storage = makeStorage(journal([op(2, { id: 'pendingTrip', truckId: 't2', type: 'load', volume: 15 })]));
  const sb = journalSandbox(storage);
  const start = formatting.indexOf('function getLogs()');
  const end = formatting.indexOf('function sessionCacheKey()', start);
  assert.ok(start >= 0 && end > start, 'getLogs найден в 03-formatting.js');
  const env = {
    state: {
      shift: { id: 's1' },
      logs: [{ id: 'l1', shiftId: 's1', truckId: 't1', volume: 12, timestamp: 1 }],
      trucks: [{ id: 't2', brand: 'Камаз', number: 'м112ор178' }],
    },
    offlinePendingOps: sb.offlinePendingOps,
    truckName: id => (id === 't2' ? 'Камаз м112ор178' : 'Машина'),
    console,
  };
  vm.createContext(env);
  vm.runInContext(formatting.slice(start, end), env, { filename: '03-formatting.js' });
  const logs = env.getLogs();
  assert.equal(logs.length, 2, 'getLogs не подмешал локальную погрузку: ' + logs.length);
  const pending = logs.find(l => l.offlineOperationId === 'pendingTrip');
  assert.ok(pending, 'в отчётах нет неподтверждённой погрузки');
  assert.equal(pending.id, 'pending_pendingTrip', 'локальная погрузка получила чужой id');
  assert.equal(pending.volume, 15, 'объём локальной погрузки потерян');
  assert.equal(pending.truckId, 't2', 'локальная погрузка привязана не к той машине');
});

// ===== Форма решения в features/offline-feedback.js =====

test('T15: обход карточек берёт ОДИН снимок журнала и передаёт его в отметки', () => {
  const start = feedback.indexOf('function markOfflineCards()');
  assert.ok(start >= 0, 'markOfflineCards найден в offline-feedback.js');
  const end = feedback.indexOf('new MutationObserver', start);
  assert.ok(end > start, 'конец markOfflineCards найден');
  const body = feedback.slice(start, end);
  assert.match(body, /offlinePendingSnapshot\s*\(\s*\)/,
    'обход не берёт снимок журнала (offlinePendingSnapshot)');
  assert.equal((body.match(/offlinePendingSnapshot\s*\(\s*\)/g) || []).length, 1,
    'обход берёт снимок журнала больше одного раза');
  assert.match(body, /offlinePendingForTruck\s*\(\s*card\.dataset\.truckId\s*,\s*snapshot\s*\)/,
    'снимок не передаётся в offlinePendingForTruck — каждая карточка снова читает журнал');
});

test('T16: в обходе карточек нет вызова offlinePendingForTruck без снимка', () => {
  const start = feedback.indexOf('function markOfflineCards()');
  const end = feedback.indexOf('new MutationObserver', start);
  const body = feedback.slice(start, end);
  const calls = body.match(/offlinePendingForTruck\s*\([^)]*\)/g) || [];
  assert.ok(calls.length >= 1, 'в обходе нет отметок offlinePendingForTruck');
  for (const call of calls) {
    assert.match(call, /,\s*snapshot\s*\)$/, 'вызов без снимка: ' + call);
  }
});
