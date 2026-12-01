// Вход админа в чужую смену перед первой правкой (решение владельца 01.12.2026).
//
// Проверяем тот самый файл очереди, который уходит в сборку: 16-offline-replay.js
// грузится в vm без DOM и сети, транспорт подменяется. Правило: пока админ не
// вошёл в смену, действие не ставится в очередь, а окно спрашивает «Войти в
// смену?»; после «Войти» то же действие повторяется само.
//
// Запуск: node --test working-test/source/core/16-shift-join-gate.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const source = readFileSync(here + '16-offline-replay.js', 'utf8');

const truck = { id: 't1', brand: 'Volvo', number: 'А123', defaultVol: 20, isGAI: false };

function harness({ needsJoin, joined }) {
  const calls = [];
  let journal = [];
  let joinCalls = 0;
  // Как в жизни: после «Войти» строка смены становится своей, и правило
  // перестаёт требовать вход. Иначе повтор действия спрашивал бы окно снова.
  let member = !needsJoin;
  const node = () => ({ style: {}, textContent: '', value: '', classList: { add() {}, remove() {} } });
  const context = {
    console, URL, Map, Set, Date, Promise, JSON, Math,
    setTimeout, clearTimeout, queueMicrotask, structuredClone,
    MIN_CYCLE_MINUTES: 15,
    WORKSPACE_ID: 'main_workspace',
    currentUid: 'admin_1', currentEmail: 'admin@example.test',
    currentUserRole: 'admin', currentUserStatus: 'active',
    permissionsLoaded: true, initialized: true,
    navigator: { onLine: false },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { addEventListener() {}, baseURI: 'https://app.test/index-working-test.html',
      getElementById: node, querySelector: () => null, querySelectorAll: () => [] },
    state: {
      shift: { id: 's1', objectId: 'o1', objectName: 'Объект' },
      truckStatus: { t1: { arriveStatus: true, lastLoadTimestamp: 0, cycleRevision: 1, ttnRevision: 0, arriveTimestamp: 0 } },
      logs: [], trucks: [truck], users: []
    },
    settings: { cycleMinutes: 15 },
    appConfig: {}, syncState: { errors: {}, everConnected: {}, fromCache: {}, docCount: {}, pendingWrites: {}, lastSuccessAt: 0 },
    offlineReplayRunning: false, offlineServerRetryAt: 0,
    getUserName: () => 'Админ',
    isNasRuntime: () => false,
    offlineV2Api: () => null,
    offlineRemoteStatuses: {}, offlineRemoteLogs: [],
    findTruck: id => (id === 't1' ? truck : null),
    truckLabelHtml: id => id,
    hasPermission: () => true,
    showError: (text) => calls.push(['error', text]),
    showToastEl: (text) => calls.push(['toast', text]),
    signalLineTransition() {}, refreshLineViews() { calls.push(['views']); },
    offlineProjectState() {}, offlineProjectTicker() {}, saveCache() {},
    updateSyncUI() {}, offlineShowQuotaPanel() {}, offlineQuotaError: () => false,
    offlineJournalRead: () => structuredClone(journal),
    offlineJournalWrite: items => { journal = structuredClone(items); },
    offlineShiftPending: () => structuredClone(journal.filter(x => x.status === 'pending')),
    offlineReplayJournal() { calls.push(['replay']); },
    // Правило входа подменяется прямо в тесте: проверяем саму развилку очереди.
    shiftJoinRequired: () => !member,
    ensureShiftJoined: () => {
      joinCalls += 1;
      if (joined) member = true;
      return Promise.resolve(joined);
    }
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(source, context, { filename: '16-offline-replay.js' });
  return { c: context, calls, journal: () => journal, joinCalls: () => joinCalls };
}

const intent = () => ({
  shiftId: 's1',
  status: { arriveStatus: true, lastLoadTimestamp: 0, cycleRevision: 1, ttnRevision: 0, arriveTimestamp: 0 }
});
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

test('админ не вошёл: действие не ставится в очередь, спрашивают вход', async () => {
  const h = harness({ needsJoin: true, joined: false });
  const queued = h.c.offlineQueueAction('load', 't1', intent());
  assert.equal(queued, false, 'без входа действие не выполняется');
  assert.equal(h.journal().length, 0, 'в очередь ничего не попало');
  assert.equal(h.joinCalls(), 1, 'окно входа спросили один раз');
  await tick();
  assert.equal(h.journal().length, 0, 'отказ в окне — очередь осталась пустой');
});

test('админ вошёл в окне: то же действие выполняется само', async () => {
  const h = harness({ needsJoin: true, joined: true });
  const queued = h.c.offlineQueueAction('load', 't1', intent());
  assert.equal(queued, false, 'первый вызов только спрашивает вход');
  await tick();
  const rows = h.journal();
  assert.equal(rows.length, 1, 'после входа погрузка поставлена в очередь');
  assert.equal(rows[0].type, 'load');
  assert.equal(rows[0].status, 'pending');
  assert.equal(h.joinCalls(), 1, 'окно спросили один раз, а не в цикле');
});

test('своя смена: окна входа нет, действие идёт сразу', async () => {
  const h = harness({ needsJoin: false, joined: false });
  const queued = h.c.offlineQueueAction('load', 't1', intent());
  assert.equal(queued, true);
  assert.equal(h.joinCalls(), 0, 'свою смену без окна');
  assert.equal(h.journal().length, 1);
});

test('старый снимок линии не мешает: окно входа всё равно спрашивают', async () => {
  // Дефект 01.12.2026: при двух сменах `state.shift` оставался от прежней, и
  // сверка «смена действия = выбранная смена» отменяла действие ДО правила
  // входа. Админ не видел ни окна, ни ошибки — правка просто не проходила,
  // либо (в других путях) проходила без его участия. Теперь смена берётся из
  // полосы, а правило входа спрашивается первым.
  const h = harness({ needsJoin: true, joined: true });
  h.c.state.shift = { id: 'shift_old', objectId: 'o-old', objectName: 'Прежняя смена' };
  h.c.__wtActiveShiftId = () => 's1';
  const queued = h.c.offlineQueueAction('load', 't1', intent());
  assert.equal(queued, false, 'первый вызов только спрашивает вход');
  assert.equal(h.joinCalls(), 1, 'окно входа показано, а не молчание');
  await tick();
  const rows = h.journal();
  assert.equal(rows.length, 1, 'после входа действие выполнено в выбранной смене');
  assert.equal(rows[0].shiftId, 's1');
});
