// Пункт 9 плана модернизации: пустой журнал ≠ недоступный журнал.
//
// Дефект (аудит 106): offlineJournalRead() возвращал [] и на пустом ключе, и на
// битых байтах, и на исключении localStorage. Следующее действие писало
// «[] + новое действие» поверх повреждённого журнала — все неотправленные
// погрузки исчезали, а интерфейс говорил «Всё на сервере».
//
// Здесь проверяется тот самый файл, который уходит в сборку:
// working-test/source/core/15-shifts.js (блок журнала) и
// working-test/source/core/16-offline-replay.js (постановка в очередь и повтор).
// Хранилище — подмена в памяти, как в storage-quota.test.mjs; сеть, DOM, БД и
// настоящее localStorage не используются.
//
// Запуск: node --test working-test/source/core/journal-read-error.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const shifts = readFileSync(here + '15-shifts.js', 'utf8');
const replay = readFileSync(here + '16-offline-replay.js', 'utf8');
const formatting = readFileSync(here + '03-formatting.js', 'utf8');

const JOURNAL_KEY = 'samosval_working_test_offline_v1_samosval-test_main_workspace_u1';
// В NAS-режиме ключ журнала другой (см. offlineJournalKey в 15-shifts.js):
// samosval_working_test_offline_nas_v1:<scope>. Это тот же общий журнал, поэтому
// защита «не отправлять поверх нечитаемого» обязана работать и здесь.
const NAS_JOURNAL_KEY = 'samosval_working_test_offline_nas_v1:scope1';

// localStorage в памяти с точкой отказа: canSet(key, value) решает, пройдёт ли
// запись. Значения хранятся строками, как в браузере.
function makeStorage(initial = {}, canSet = null) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem(key, value) {
      const text = String(value);
      if (canSet && !canSet(key, text)) {
        const error = new Error("Failed to execute 'setItem' on 'Storage': exceeded the quota.");
        error.name = 'QuotaExceededError';
        error.code = 22;
        throw error;
      }
      map.set(key, text);
    },
    removeItem: key => { map.delete(key); },
    key: index => [...map.keys()][index] ?? null,
    get length() { return map.size; },
    _map: map
  };
}

function op(i, extra = {}) {
  return { id: 'op' + i, truckId: 't1', shiftId: 's1', status: 'pending', createdAt: i, ...extra };
}

// Блок журнала из 15-shifts.js. Начало нарезки — то же, что в storage-quota
// («const offlineJournalKey=»); конец здесь шире: нужны offlinePendingOps,
// offlinePendingForTruck и offlinePendingCount, которые лежат ниже. Сами
// границы существующих тестов не меняются — они по-прежнему режут по
// «function offlinePendingForTruck».
function journalSandbox(storage, extra = {}) {
  const start = shifts.indexOf('const offlineJournalKey=');
  const end = shifts.indexOf('// navigator.onLine is only a browser hint', start);
  assert.ok(end > start, 'конец блока журнала найден');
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
    ...extra
  };
  vm.createContext(sandbox);
  vm.runInContext(shifts.slice(start, end), sandbox, { filename: '15-shifts.js' });
  return sandbox;
}

// Признак «журнал не читается». На старом коде символа нет вовсе — хелпер
// отвечает «защиты нет» (false), поэтому проверка падает по утверждению, а не
// по TypeError из-за отсутствующего имени.
function unreadable(sandbox) {
  return typeof sandbox.offlineJournalUnreadable === 'function'
    ? sandbox.offlineJournalUnreadable() === true
    : false;
}

function readErrorText(sandbox) {
  if (typeof sandbox.offlineJournalReadErrorText === 'function') return String(sandbox.offlineJournalReadErrorText() || '');
  if (typeof sandbox.offlineJournalReadError === 'string') return sandbox.offlineJournalReadError;
  return '';
}

const CORRUPT = ['{', 'null', '{}', '[]x', '{"pending":[]}', '[{"id":"op1"'];

test('T1: битые байты журнала — это ошибка чтения, а не пустой журнал', () => {
  for (const bytes of CORRUPT) {
    const storage = makeStorage({ [JOURNAL_KEY]: bytes });
    const sb = journalSandbox(storage);
    const items = sb.offlineJournalRead();
    assert.ok(Array.isArray(items), bytes + ': чтение не бросает, а сообщает состояние');
    assert.equal(items.length, 0, bytes + ': из повреждённых байтов не выдумываются записи');
    assert.equal(unreadable(sb), true, bytes + ': пустой журнал и недоступный различаются');
    assert.ok(readErrorText(sb).length > 0, bytes + ': есть человеческий текст причины');
    assert.equal(storage.getItem(JOURNAL_KEY), bytes, bytes + ': исходные байты не перезаписаны чтением');
  }
});

test('T1b: отсутствующий ключ и валидный [] — обычный пустой журнал', () => {
  for (const storage of [makeStorage({}), makeStorage({ [JOURNAL_KEY]: '[]' })]) {
    const sb = journalSandbox(storage);
    assert.equal(sb.offlineJournalRead().length, 0, 'пустой журнал читается как пустой список');
    assert.equal(unreadable(sb), false, 'пустой журнал — не ошибка');
    assert.equal(sb.offlinePendingCount(), 0, 'счётчик пустого журнала — 0');
  }
});

test('T2: битый журнал — постановка действия в очередь не перезаписывает байты', () => {
  const storage = makeStorage({ [JOURNAL_KEY]: '{"broken":' });
  const h = replayHarness(storage);
  const queued = h.sandbox.offlineQueueAction('load', 't1', intent());
  assert.equal(queued, false, 'действие не объявлено сохранённым');
  assert.equal(storage.getItem(JOURNAL_KEY), '{"broken":', 'исходные байты остались побайтово');
  assert.ok(h.errors.some(text => /очеред/i.test(text)), 'человеку сказано, что очередь недоступна');
});

test('T3: битый журнал — запись отклоняется понятным текстом, без setItem/quota', () => {
  const storage = makeStorage({ [JOURNAL_KEY]: '{' });
  const sb = journalSandbox(storage);
  assert.throws(() => sb.offlineJournalWrite([op(1)]), error => {
    assert.match(String(error && error.message), /очеред/i, 'текст говорит про очередь');
    assert.doesNotMatch(String(error && error.message), /setItem|quota/i, 'технические термины не в тексте');
    return true;
  });
  assert.equal(storage.getItem(JOURNAL_KEY), '{', 'байты не тронуты');
});

test('T4: битый журнал — счётчик не 0, статус не «Всё на сервере»', () => {
  const storage = makeStorage({ [JOURNAL_KEY]: '{' });
  const sb = syncStatusSandbox(storage);
  assert.ok(sb.offlinePendingCount() >= 1, 'счётчик не выдаёт «очередь пуста»');
  const status = sb.getSyncStatus();
  assert.notEqual(status.state, 'ok', 'индикатор не утверждает «Всё на сервере»');
  assert.match(String(status.text || ''), /очеред/i, 'в статусе названа недоступная очередь');
});

test('T5: одна битая строка в массиве — не повод молча потерять остальные', () => {
  const rows = [op(1, { id: 'op_ok', status: 'pending' }), { id: 'op_bad', shiftId: 's1' }];
  const bytes = JSON.stringify(rows);
  const storage = makeStorage({ [JOURNAL_KEY]: bytes });
  const sb = journalSandbox(storage);
  const items = sb.offlineJournalRead();
  assert.equal(unreadable(sb), true, 'частично невалидный массив — ошибка чтения, а не тихая чистка');
  assert.ok(items.some(row => row && row.id === 'op_ok'), 'корректная pending-запись не выброшена');
  assert.throws(() => sb.offlineJournalWrite(items), /очеред/i, 'поверх оригинала не пишем');
  assert.equal(storage.getItem(JOURNAL_KEY), bytes, 'исходный массив с битой строкой сохранён');
});

test('T6: повтор одной записи идёт одним и тем же operationId (ключ идемпотентности)', () => {
  const storage = makeStorage({});
  const h = replayHarness(storage);
  const row = h.enqueueLoad();
  const bytes = storage.getItem(JOURNAL_KEY);
  const first = h.sandbox.offlineReplayCommand(h.journal()[0]);
  const second = h.sandbox.offlineReplayCommand(h.journal()[0]);
  assert.ok(first && second, 'команда собирается из сохранённого конверта');
  assert.equal(first.id, second.id, 'повтор не создаёт второй идентификатор операции');
  assert.equal(first.id, row.commandEnvelope.operationId, 'идентификатор берётся из сохранённого конверта');
  assert.equal(storage.getItem(JOURNAL_KEY), bytes, 'сборка команды не пишет в журнал');
});

test('T7: исключение getItem — ошибка чтения, без попытки записи', () => {
  const storage = makeStorage({ [JOURNAL_KEY]: '[]' });
  let writes = 0;
  const original = storage.setItem;
  storage.setItem = (key, value) => { writes += 1; original(key, value); };
  storage.getItem = () => { const error = new Error('SecurityError'); error.name = 'SecurityError'; throw error; };
  const sb = journalSandbox(storage);
  assert.equal(sb.offlineJournalRead().length, 0, 'исключение не выходит наружу');
  assert.equal(unreadable(sb), true, 'недоступное хранилище отличается от пустого журнала');
  assert.equal(writes, 0, 'при ошибке чтения запись не выполняется');
});

test('T8: миграция при старте не перезаписывает нечитаемый ключ', () => {
  const bytes = '{"broken":';
  const storage = makeStorage({ [JOURNAL_KEY]: bytes, 'unrelated-key': 'untouched' });
  journalSandbox(storage); // миграция выполняется при загрузке модуля
  assert.equal(storage.getItem(JOURNAL_KEY), bytes, 'байты повреждённого журнала сохранены');
  assert.equal(storage.getItem('unrelated-key'), 'untouched', 'посторонние ключи не тронуты');
});

test('T9: сервер подтвердил, локальная запись упала — запись остаётся pending, повтор без дублей', async () => {
  const h = replayHarness(makeStorage({}));
  h.enqueueLoad();                 // офлайн: фонового повтора нет
  h.failNextResultWrite();         // ровно одна запись результата упадёт
  h.goOnline();
  await h.sandbox.offlineReplayJournal();          // попытка 1: сервер принял, запись упала
  await new Promise(resolve => setTimeout(resolve, 40));
  const afterFirst = h.journal();
  assert.ok(afterFirst.length > 0, 'запись не исчезла из журнала');
  assert.ok(afterFirst.every(row => row.status !== 'rejected'), 'сбой локальной записи не объявлен отказом сервера');
  assert.ok(afterFirst.some(row => row.status === 'pending' || row.status === 'confirmed'), 'намерение не потеряно');
  // После сбоя записи назначается пауза (см. T13) — иначе повтор крутился бы без
  // остановки. Здесь «время прошло»: пауза снята, повтор должен пройти.
  assert.ok(Number(h.sandbox.offlineServerRetryAt || 0) > 0, 'назначена пауза до следующего повтора');
  h.sandbox.offlineServerRetryAt = 0;

  await h.sandbox.offlineReplayJournal();          // попытка 2: запись проходит
  await new Promise(resolve => setTimeout(resolve, 40));
  const rows = h.journal();
  assert.ok(rows.every(row => row.status !== 'rejected'), 'после восстановления записи отказа нет');
  const submitted = h.submitted();
  assert.ok(submitted.length >= 2, 'после восстановления записи повтор выполнен');
  assert.equal(new Set(submitted).size, 1, 'повтор шёл одним и тем же operationId — второго рейса не будет');
});

test('T10: аварийная чистка квоты не удаляет нечитаемый журнал молча', () => {
  const FOREIGN = 'samosval_working_test_offline_nas_v1:other_scope';
  const bytes = '{"pending":[]}';
  const storage = makeStorage({ [FOREIGN]: bytes });
  const sb = journalSandbox(storage);
  sb.offlineStorageFreeRoom();
  assert.equal(storage.getItem(FOREIGN), bytes, 'нечитаемый журнал другого аккаунта сохранён для восстановления');
});

test('T10b: чистка квоты не переписывает частично битый массив журнала', () => {
  const FOREIGN = 'samosval_working_test_offline_nas_v1:partial';
  // Валидная pending-запись + битая строка без truckId: массив читается лишь
  // частично, значит это ошибка чтения и трогать его нельзя.
  const bytes = JSON.stringify([
    { id: 'op_ok', shiftId: 's1', truckId: 't1', status: 'pending' },
    { id: 'op_bad', shiftId: 's1' }
  ]);
  const storage = makeStorage({ [FOREIGN]: bytes });
  const sb = journalSandbox(storage);
  sb.offlineStorageFreeRoom();
  assert.equal(storage.getItem(FOREIGN), bytes, 'частично битый журнал не «починен» и не потерян');
});

// ─── окружение: журнал + 16-offline-replay.js ───────────────────────────────
// Модель восстановления (контракт п.9). Приложение НЕ чинит журнал само: пока
// байты не читаются, запись, повтор и шлюзы закрыты, а исходные байты лежат на
// устройстве без изменений. Флаг `offlineJournalReadError` не «залипает» — он
// пересчитывается на каждом чтении, поэтому восстановление не требует
// перезапуска: как только байты снова стали валидным массивом, следующее
// чтение снимает флаг, счётчик показывает реальные записи, а повтор отправляет
// их ровно один раз, тем же `operationId`.
//
// Кто восстанавливает: администратор (не интерфейс приложения). Он забирает
// исходную строку из localStorage по ключу журнала, сохраняет её копию и
// возвращает валидный JSON — без битой строки, сохранив все корректные записи.
// Приложение намеренно не предлагает «починить» кнопкой: это была бы тихая
// чистка, запрещённая brief.
test('T11: восстановление — починенные байты снимают флаг, pending уходит один раз', async () => {
  // Валидная pending-запись с сохранённым конвертом v2 + битая строка рядом.
  const good = {
    id: 'op_good', type: 'load', truckId: 't1', shiftId: 's1', status: 'pending', createdAt: 5000,
    actor: 'Админ', email: 'u1@example.test', truckName: 'Volvo А123', volume: 20, isGAI: false,
    expectedRevision: 1, expectedTtnRevision: 0, arrivalTimestamp: 1000, lastLoadTimestamp: 0,
    logId: 'load_t1_s1_cycle_1_1000',
    commandEnvelope: { operationId: 'op_good', commandType: 'load', shiftId: 's1' },
    commandHash: 'h'.repeat(64)
  };
  const bytes = JSON.stringify([good, { id: 'op_bad', shiftId: 's1' }]);
  const storage = makeStorage({ [JOURNAL_KEY]: bytes });
  const h = replayHarness(storage);

  // 1. До восстановления: запись видна, но не пишется и не отправляется.
  const read = h.sandbox.offlineJournalRead();
  assert.equal(unreadable(h.sandbox), true, 'частично битый журнал — ошибка чтения');
  assert.ok(read.some(row => row.id === 'op_good'), 'корректная pending-запись видна, а не потеряна');
  assert.ok(h.sandbox.offlinePendingCount() >= 1, 'счётчик не выдаёт «очередь пуста»');
  h.goOnline();
  await h.sandbox.offlineReplayJournal();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(h.submitted().length, 0, 'на нечитаемом журнале повтор ничего не отправляет');
  assert.equal(storage.getItem(JOURNAL_KEY), bytes, 'до восстановления исходные байты целы побайтово');

  // 2. Восстановление делает администратор: сохраняет копию исходной строки и
  //    возвращает валидный массив без битой строки. Здесь это имитируется
  //    прямой записью в хранилище — приложение такой операции не имеет.
  const rawBackup = storage.getItem(JOURNAL_KEY);
  assert.equal(rawBackup, bytes, 'копия для восстановления снята с целых байтов');
  storage.setItem(JOURNAL_KEY, JSON.stringify([good]));

  // 3. После восстановления: флаг снят без перезапуска, запись уходит один раз.
  assert.equal(h.sandbox.offlineJournalRead().length, 1, 'журнал снова читается');
  assert.equal(unreadable(h.sandbox), false, 'флаг ошибки снят самим чтением');
  assert.equal(h.sandbox.offlinePendingCount(), 1, 'счётчик показывает реальную запись');
  await h.sandbox.offlineReplayJournal();
  await new Promise(resolve => setTimeout(resolve, 40));
  const sent = h.submitted().slice();
  assert.equal(sent.length, 1, 'после восстановления запись отправлена ровно один раз');
  assert.equal(sent[0], 'op_good', 'ушёл сохранённый operationId');

  // 4. Повтор после успеха не создаёт второй рейс (идемпотентность).
  await h.sandbox.offlineReplayJournal();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(h.submitted().filter(id => id === 'op_good').length, 1, 'второго рейса нет');
});

test('T12: NAS-повтор не стартует на нечитаемом журнале и не пишет байты', async () => {
  // NAS-режим: свой повтор replayNasOfflineJournal. Раньше проверка «журнал
  // нечитаем» стояла ПОСЛЕ раннего возврата в NAS-ветку, поэтому NAS-повтор
  // шёл поверх нечитаемого журнала. Здесь это видно по счётчику вызовов.
  for (const bytes of ['{"broken":', '[{"id":"op_bad"']) {
    const storage = makeStorage({ [NAS_JOURNAL_KEY]: bytes });
    const h = replayHarness(storage, { nas: true });
    h.goOnline();
    await h.sandbox.offlineReplayJournal();
    await new Promise(resolve => setTimeout(resolve, 20));
    // Первое утверждение — сам дефект: на старом коде NAS-повтор уже вызван,
    // потому что проверка «журнал нечитаем» стояла после раннего возврата.
    assert.equal(h.nasReplays(), 0, bytes + ': NAS-повтор не запускался');
    assert.equal(unreadable(h.sandbox), true, bytes + ': журнал помечен нечитаемым');
    assert.equal(h.submitted().length, 0, bytes + ': ни одна команда не отправлена');
    assert.equal(storage.getItem(NAS_JOURNAL_KEY), bytes, bytes + ': байты журнала не перезаписаны');
  }
});

test('T12b: частично битый NAS-журнал — уцелевшая pending тоже не отправляется', async () => {
  const good = {
    id: 'op_good', type: 'load', truckId: 't1', shiftId: 's1', status: 'pending', createdAt: 5000,
    actor: 'Админ', email: 'u1@example.test', truckName: 'Volvo А123', volume: 20, isGAI: false,
    expectedRevision: 1, expectedTtnRevision: 0, arrivalTimestamp: 1000, lastLoadTimestamp: 0,
    commandEnvelope: { operationId: 'op_good', commandType: 'load', shiftId: 's1' },
    commandHash: 'h'.repeat(64)
  };
  const bytes = JSON.stringify([good, { id: 'op_bad', shiftId: 's1' }]);
  const storage = makeStorage({ [NAS_JOURNAL_KEY]: bytes });
  const h = replayHarness(storage, { nas: true });
  h.goOnline();
  await h.sandbox.offlineReplayJournal();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(h.nasReplays(), 0, 'NAS-повтор не отправляет поверх частично битого журнала');
  assert.equal(unreadable(h.sandbox), true, 'частично битый NAS-журнал — ошибка чтения');
  assert.ok(h.sandbox.offlinePendingOps().some(op => op.id === 'op_good'), 'валидная запись видна, а не потеряна');
  assert.equal(storage.getItem(NAS_JOURNAL_KEY), bytes, 'исходные байты целы — есть что восстанавливать');
});

test('T12c: читаемый NAS-журнал — обычный повтор не подавляется', async () => {
  const storage = makeStorage({ [NAS_JOURNAL_KEY]: '[]' });
  const h = replayHarness(storage, { nas: true });
  h.goOnline();
  assert.equal(unreadable(h.sandbox), false, 'пустой журнал — не ошибка');
  await h.sandbox.offlineReplayJournal();
  assert.equal(h.nasReplays(), 1, 'при читаемом журнале NAS-повтор вызывается как раньше');
});

test('T13: устойчивый сбой локальной записи не крутит повтор без паузы', async () => {
  // Сервер подтвердил действие, но сохранить результат на устройстве не
  // удаётся раз за разом (память переполнена не квотой, а, например, запретом
  // хранилища). Раньше ветка serverDecided делала showError+break, а finally
  // видел online+pending и сразу ставил queueMicrotask(offlineReplayJournal):
  // транзакция повторялась без паузы, бесконечно.
  const h = replayHarness(makeStorage({}));
  h.enqueueLoad();
  h.failResultWritesForever();
  h.stopAfterSubmissions(8);   // предохранитель только для старого кода
  h.goOnline();
  await h.sandbox.offlineReplayJournal();
  await new Promise(resolve => setTimeout(resolve, 150));

  const sent = h.submitted();
  assert.ok(sent.length <= 1, 'после сбоя записи повтор ждёт паузу, а не повторяет транзакцию сразу (попыток: ' + sent.length + ')');
  assert.ok(Number(h.sandbox.offlineServerRetryAt || 0) > 0, 'назначена пауза до следующего повтора');

  // Пауза истекла — повтор идёт тем же operationId, второго рейса нет.
  h.sandbox.offlineServerRetryAt = 0;
  h.goOnline();
  await h.sandbox.offlineReplayJournal();
  await new Promise(resolve => setTimeout(resolve, 80));
  const later = h.submitted();
  assert.ok(later.length >= 2, 'после паузы повтор выполняется');
  assert.equal(new Set(later).size, 1, 'повтор тем же operationId — второго рейса нет');
});

function intent() {
  return {
    shiftId: 's1',
    status: { shiftId: 's1', onLine: true, cycleRevision: 1, ttnRevision: 0, arriveStatus: '10:00', arriveTimestamp: 1000, lastLoadTimestamp: 0 }
  };
}

function replayHarness(storage, options = {}) {
  const nas = !!options.nas;
  const journalKey = nas ? NAS_JOURNAL_KEY : JOURNAL_KEY;
  const errors = [];
  const submitted = [];
  const serverLogs = new Map();
  // Счётчик вызовов NAS-повтора: в этой песочнице replayNasOfflineJournal живёт
  // в 21-nas-runtime.js и не загружается, поэтому подменяется шпионом.
  let nasReplays = 0;
  const truck = { id: 't1', brand: 'Volvo', number: 'А123', defaultVol: 20, isGAI: false };
  const node = () => ({ style: {}, textContent: '', value: '', classList: { add() {}, remove() {} } });
  const status = () => ({ id: 't1', shiftId: 's1', onLine: true, cycleRevision: 1, ttnRevision: 0, arriveStatus: '10:00', arriveTimestamp: 1000, lastLoadTimestamp: 0 });
  // Связь управляется тестом: постановка в очередь идёт «офлайн», чтобы не
  // запускать фоновый повтор в непредсказуемый момент. Повтор вызывается явно
  // после goOnline() — иначе тест ловил бы гонку, а не поведение продукта.
  let online = false;
  const sandbox = {
    localStorage: storage,
    isNasRuntime: () => nas,
    // В NAS-режиме ключ журнала собирается из области хранилища.
    nasStorageScope: () => 'scope1',
    replayNasOfflineJournal: () => { nasReplays += 1; },
    state: {
      shift: { id: 's1', objectId: 'o1', objectName: 'Объект' },
      truckStatus: { t1: status() },
      logs: [], trucks: [truck], users: [], notifications: []
    },
    currentUid: 'u1', currentEmail: 'u1@example.test', currentUserRole: 'admin', currentUserStatus: 'active',
    permissionsLoaded: true, initialized: true, profileServerConfirmed: true, permissionsServerConfirmed: true,
    authSessionGeneration: 0,
    settings: { cycleMinutes: 15 }, MIN_CYCLE_MINUTES: 15,
    WORKSPACE_ID: 'main_workspace', firebaseConfig: { projectId: 'samosval-test' },
    appConfig: {}, appConfigRef: {},
    syncState: { errors: {}, everConnected: {}, fromCache: {}, docCount: {}, pendingWrites: {}, lastSuccessAt: 0 },
    navigator: { onLine: false },
    document: { addEventListener() {}, baseURI: 'https://app.test/index-working-test.html', getElementById: node, querySelector: () => null, querySelectorAll: () => [] },
    getUserName: () => 'Админ',
    findTruck: id => (id === 't1' ? truck : null),
    truckLabelHtml: id => id,
    hasPermission: () => true,
    showError: text => errors.push(String(text)),
    showToastEl() {}, showErrorPanel() {},
    escapeHtml: value => String(value),
    signalLineTransition() {}, refreshLineViews() {}, saveCache() {},
    offlineProjectTicker() {}, offlineShowQuotaPanel() {},
    linkHintOffline: () => !online,
    // Эти три объявлены в 15-shifts.js ниже границы нарезки (после
    // offlinePendingForTruck), поэтому в песочнице задаются как свойства.
    offlineServerRetryAt: 0, offlineServerRetryDelay: 0, offlineServerUnreachable: false,
    // Объявлен в 15-shifts.js выше нарезки журнала: без него offlineAdoptResult
    // падал бы ReferenceError, и сбой харнесса выглядел бы как сбой записи.
    confirmedLoadIds: new Set(),
    // Настоящие readLineState/refs/БД не нужны: транзакция подменена, но
    // журнал рейсов запоминает вставленные записи, как сервер.
    readLineState: async () => status(),
    refs: {
      logs: { doc: id => ({ id }) },
      truckStatus: { doc: id => ({ id }) },
      notifications: { doc: id => ({ id }) },
      audit: { doc: id => ({ id }) }
    },
    db: {
      async runTransaction(handler) {
        const tx = {
          async get(ref) {
            if (ref && ref.id && serverLogs.has(ref.id)) return { exists: true, data: () => serverLogs.get(ref.id) };
            return { exists: false };
          },
          set(ref, value) { if (ref && ref.id) serverLogs.set(ref.id, value); },
          update() {}
        };
        return handler(tx);
      }
    },
    WorkingTestOfflineV2: {
      commandHash: () => 'h'.repeat(64),
      buildCommandEnvelope: source => ({
        ok: true,
        commandHash: 'h'.repeat(64),
        envelope: {
          uid: 'u1', workspaceId: 'main_workspace', shiftId: source.shiftId, protocolVersion: 2,
          operationId: source.id, commandType: source.type,
          body: { truckId: source.truckId, type: source.type },
          expectedRevisions: { cycle: Number(source.expectedRevision || 0), ttn: Number(source.expectedTtnRevision || 0) },
          createdAt: source.createdAt
        }
      })
    },
    updateSyncUI() {}, console: { log() {}, warn() {}, error() {} },
    queueMicrotask, setTimeout, clearTimeout
  };
  sandbox.window = sandbox;
  const start = shifts.indexOf('const offlineJournalKey=');
  const end = shifts.indexOf('// navigator.onLine is only a browser hint', start);
  vm.createContext(sandbox);
  vm.runInContext(shifts.slice(start, end), sandbox, { filename: '15-shifts.js' });
  vm.runInContext(replay, sandbox, { filename: '16-offline-replay.js' });

  // Какой operationId ушёл на сервер: перехватываем сборку команды, а не
  // результат записи — так видно каждый повтор, даже если локальная запись упала.
  const realCommand = sandbox.offlineReplayCommand;
  sandbox.offlineReplayCommand = source => {
    const built = realCommand(source);
    if (built) {
      submitted.push(built.id);
      // Предохранитель: срабатывает только если повтор уже крутится.
      if (stopAfter && submitted.length >= stopAfter) online = false;
    }
    return built;
  };

  // Точка отказа: следующий запрос записи результата (значение содержит
  // savedResult) упадёт один раз — как переполненная память ровно в этот
  // момент. Всё остальное пишется.
  let failResultWrite = false;
  // Устойчивый сбой: каждая запись результата падает, сколько бы раз её ни
  // повторяли (проверка «не крутится бесконечно»).
  let failResultForever = false;
  // Предохранитель для старого кода: после N отправок считаем, что связи нет,
  // иначе бесконечный цикл не дал бы тесту завершиться.
  let stopAfter = 0;
  const realSetItem = storage.setItem.bind(storage);
  storage.setItem = (key, value) => {
    if ((failResultWrite || failResultForever) && key === journalKey && String(value).includes('"savedResult"')) {
      failResultWrite = false;
      // Именно НЕ квота: переполнение памяти продукт штатно лечит повторной
      // записью после чистки (это проверяют storage-quota-тесты). Здесь нужен
      // другой сбой записи, чтобы увидеть ветку «сервер принял, сохранить не
      // удалось».
      const error = new Error('Не удалось записать данные на устройство');
      error.name = 'SecurityError';
      throw error;
    }
    realSetItem(key, value);
  };

  const journal = () => {
    try { return JSON.parse(storage.getItem(journalKey) || '[]'); } catch (_) { return []; }
  };
  return {
    sandbox, errors, journal, journalKey,
    nasReplays: () => nasReplays,
    submitted: () => submitted.slice(),
    failNextResultWrite() { failResultWrite = true; },
    failResultWritesForever() { failResultForever = true; },
    stopAfterSubmissions(n) { stopAfter = n; },
    goOnline() { online = true; },
    enqueueLoad() {
      const before = journal().length;
      const queued = sandbox.offlineQueueAction('load', 't1', intent());
      assert.equal(queued, true, 'погрузка поставлена в очередь');
      const rows = journal();
      assert.equal(rows.length, before + 1, 'в журнале появилась одна запись');
      return rows[rows.length - 1];
    }
  };
}

// ─── окружение: журнал + getSyncStatus из 03-formatting.js ──────────────────
function syncStatusSandbox(storage) {
  const start = formatting.indexOf('function getSyncStatus');
  const end = formatting.indexOf('function headerNoticeText', start);
  assert.ok(start >= 0 && end > start, 'getSyncStatus найден в 03-formatting.js');
  const sandbox = journalSandbox(storage, {
    offlineServerUnreachable: false,
    offlineStatusSince: 0,
    OFFLINE_UI_GRACE_MS: 3000,
    linkHintOffline: () => false,
    syncState: { errors: {}, everConnected: {}, fromCache: {}, docCount: {}, pendingWrites: {}, lastSuccessAt: 0 },
    currentUserRole: 'admin',
    initialized: true,
    permissionsLoaded: true,
    pendingOps: 0,
    offlineUnreviewedFailures: () => []
  });
  vm.runInContext(formatting.slice(start, end), sandbox, { filename: '03-formatting.js#getSyncStatus' });
  return sandbox;
}
