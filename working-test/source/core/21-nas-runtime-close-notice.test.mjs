// Закрытие смены: предупреждение о ручных позициях и пропуск переноса без типа.
//
// Проверяется тот самый файл, который уходит в сборку (classic script в vm, без
// DOM и сети). Модуль переноса подменяется: здесь важна не раскладка объёма, а
// сообщение человеку и порядок шагов закрытия.
//
// Запуск: node --test working-test/source/core/21-nas-runtime-close-notice.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const source = readFileSync(here + '21-nas-runtime.js', 'utf8');

const MANUAL_NOTICE = 'Эти позиции ведутся вручную и не сверяются с линией: ';
const UNRESOLVED_NOTICE =
  'Смена открыта без выбранного типа (дневная/ночная). Закрыто без переноса в табель — объёмы остались в архиве.';

// Стенд закрытия: prepare отдаёт архив, finish отмечается, перенос подменён.
function harness({ shift = { id: 's1', workShift: 'day' }, transfer }) {
  const notices = [], calls = [], errors = [];
  const prepared = { shift, archive: { sourceShiftId: 's1', totalTrips: 3, totalVolume: 60 } };
  const context = {
    console, URL, Map, Set, Date, Promise, JSON, Math,
    setTimeout, clearTimeout, queueMicrotask,
    WORKING_TEST_UBUNTU_API_BASE: 'https://samosval-test.iluxa.pro:18443',
    WORKSPACE_ID: 'main_workspace',
    currentUid: 'one', currentEmail: 'one@example.test',
    currentUserRole: 'master', currentUserStatus: 'active',
    permissionsLoaded: true, initialized: true,
    navigator: { onLine: true },
    localStorage: {
      getItem: () => null, setItem() {}, removeItem() {},
    },
    document: {
      baseURI: 'https://app.test/index-working-test.html',
      body: { setAttribute() {}, removeAttribute() {} },
      getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    },
    state: { trucks: [], logs: [], truckStatus: {}, shift: null, archive: [], trash: [], audit: [], users: [], restoredShifts: [] },
    settings: {}, appConfig: {},
    syncState: { errors: {}, everConnected: {}, fromCache: {}, docCount: {}, pendingWrites: {}, lastSuccessAt: 0 },
    markSync() {}, renderAll() {}, refreshLineViews() {}, saveCache() {},
    showToastEl() {}, showError(message) { errors.push(message); },
    appNotice: message => notices.push(message),
    appConfirm: async () => true,
    reportSyncError: (src, error) => errors.push([src, error]),
    updateSyncUI() {}, offlineProjectState() {}, refs: {},
    window: { addEventListener() {}, dispatchEvent() {}, RoadArcade: null },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: '21-nas-runtime.js' });
  // Сеть и модуль переноса подменяются: тест про сообщение, а не про HTTP.
  context.nasBusinessCommand = async (channel, target) => {
    calls.push(target);
    if (target.endsWith(':prepare')) return prepared;
    return {};
  };
  context.nasRefreshLine = async () => {};
  context.nasTabelHost = () => ({});
  context.loadNasMaterialTransfer = async () => ({
    shiftHasProvenKind: () => ['day', 'night'].includes(shift?.workShift),
    transferClosedLine: async () => { calls.push('transfer'); return transfer; },
  });
  context.client = { uid: 'one', scope: 'scope' };
  vm.runInContext('nasRuntimeClient=client;nasRuntimeEpoch=1;', context);
  return { c: context, notices, calls, errors };
}

// Живой синк записал ровно объём архива: перенос возвращает {confirmed:'live',
// manual}. Ручные позиции обязаны дойти до человека списком.
test('совпавший живой объём: ручные позиции показаны предупреждением', async () => {
  const h = harness({ transfer: { confirmed: 'live', manual: ['Щебень'] } });
  await h.c.nasCloseCurrentShift('s1');
  assert.deepEqual(h.notices, [MANUAL_NOTICE + 'Щебень'], 'предупреждение о ручных позициях показано');
  assert.deepEqual(h.calls, ['s1:prepare', 'transfer', 's1:finish'], 'перенос идёт до finish');
});

// Объём разошёлся с архивом: перенос возвращает {replaced,manual}. Список ручных
// позиций из этой формы тоже обязан дойти до человека.
test('разошедшийся объём: ручные позиции из {replaced,manual} тоже показаны', async () => {
  const h = harness({ transfer: { replaced: 1, manual: ['Песок', 'Щебень'] } });
  await h.c.nasCloseCurrentShift('s1');
  assert.deepEqual(h.notices, [MANUAL_NOTICE + 'Песок, Щебень']);
});

// Повтор закрытия ничего не переносит (undefined) — предупреждать не о чем.
test('перенос уже был: лишнего предупреждения нет', async () => {
  const h = harness({ transfer: undefined });
  await h.c.nasCloseCurrentShift('s1');
  assert.deepEqual(h.notices, [], 'без ручных позиций окно не показывается');
  assert.deepEqual(h.calls, ['s1:prepare', 'transfer', 's1:finish']);
});

// Legacy-смена без выбранного типа: материал не переносим, предупреждаем и
// закрываем. Проверяется поведение, а не текст исходника.
test('смена без типа: переноса нет, показано предупреждение, смена закрыта', async () => {
  const h = harness({ shift: { id: 's1' }, transfer: { replaced: 0, manual: [] } });
  await h.c.nasCloseCurrentShift('s1');
  assert.deepEqual(h.notices, [UNRESOLVED_NOTICE]);
  assert.deepEqual(h.calls, ['s1:prepare', 's1:finish'], 'перенос не вызывался, finish прошёл');
});

// Отказ сервера на finish: ни «закрыто», ни предупреждения о ручных позициях —
// закрытие не состоялось, повтор должен остаться возможным.
test('отказ finish: предупреждение о ручных позициях не показывается', async () => {
  const h = harness({ transfer: { confirmed: 'live', manual: ['Щебень'] } });
  h.c.nasBusinessCommand = async (channel, target) => {
    h.calls.push(target);
    if (target.endsWith(':prepare')) return { shift: { id: 's1', workShift: 'day' }, archive: { sourceShiftId: 's1', totalTrips: 3, totalVolume: 60 } };
    throw Object.assign(Error('api-http-409'), { serverCode: 'material-not-confirmed' });
  };
  await assert.rejects(() => h.c.nasCloseCurrentShift('s1'));
  assert.deepEqual(h.notices, [], 'незавершённое закрытие не рапортует о ручных позициях');
});
