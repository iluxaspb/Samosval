// Монеты за подтверждённое действие линии (замечание владельца 01.12.2026):
// «нажимаю на погрузку, монетки улетают, а не отображаются сразу же в режиме
// онлайн» — число монет и рейтинг менялись только после перезагрузки.
//
// Причина: сервер пишет награду в историю вместе с рейсом, а кошелёк читает её
// из снимка игр (`client.readGames()`). Повтор очереди линии отправлял действие
// и больше игры не перечитывал, поэтому снимок оставался старым до следующего
// старта приложения.
//
// Проверяем тот самый файл, который уходит в сборку: classic script грузится в
// vm без DOM и без сети, транспорт инжектируется.
//
// Запуск: node --test working-test/source/core/21-nas-runtime-coins.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const source = readFileSync(here + '21-nas-runtime.js', 'utf8');

const tick = () => new Promise(resolve => setTimeout(resolve, 5));

async function until(check, label) {
  for (let i = 0; i < 60; i++) {
    if (check()) return;
    await tick();
  }
  assert.fail('не дождались: ' + label);
}

function operation() {
  return {
    id: 'op_load_1', type: 'load', truckId: 'truck', shiftId: 'shift',
    status: 'pending', operationScope: 'scope'
  };
}

function harness({ readGames, submitLine }) {
  const calls = [], errors = [];
  let journal = [];
  const node = () => ({ style: {}, textContent: '', value: '', classList: { add() {}, remove() {} } });
  const context = {
    console, URL, Map, Set, Date, Promise, JSON, Math,
    setTimeout, clearTimeout, queueMicrotask,
    WORKING_TEST_UBUNTU_API_BASE: 'https://samosval-test.iluxa.pro:18443',
    WORKING_TEST_V2_SHIFTS: true,
    WORKSPACE_ID: 'main_workspace',
    currentUid: 'one', currentEmail: 'one@example.test',
    currentUserRole: 'master', currentUserStatus: 'active',
    permissionsLoaded: true, initialized: true,
    navigator: { onLine: true },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: {
      baseURI: 'https://app.test/index-working-test.html',
      body: { setAttribute() {}, removeAttribute() {} },
      getElementById: node, querySelector: () => null, querySelectorAll: () => []
    },
    state: { trucks: [], logs: [], truckStatus: {}, shift: { id: 'shift', objectId: 'o', objectName: 'Объект' }, archive: [], trash: [], audit: [], users: [] },
    settings: {}, appConfig: {},
    syncState: { errors: {}, everConnected: {}, fromCache: {}, docCount: {}, pendingWrites: {}, lastSuccessAt: 0 },
    offlineReplayRunning: false, offlineServerRetryAt: 0,
    markSync: (...args) => calls.push(['sync', ...args]),
    reportSyncError: (src, error) => errors.push([src, error]),
    renderAll() {}, refreshLineViews() { calls.push(['views']); }, saveCache() {},
    showToastEl() {}, showError() {}, appConfirm: async () => true,
    updateSyncUI() { calls.push(['ui']); },
    offlinePendingOps: () => structuredClone(journal.filter(x => x.status === 'pending')),
    offlineJournalRead: () => structuredClone(journal),
    offlineJournalWrite: items => { journal = structuredClone(items); },
    offlineResolve: (id, status, reason) => {
      const row = journal.find(x => x.id === id);
      if (row) { row.status = status; row.result = reason; }
    },
    offlineProjectState() {}, offlineAdoptResult() {},
    offlineTransportRecovered() {},
    offlineTransportFailed: error => errors.push(['transport', error]),
    offlineRejectionPanel: () => calls.push(['rejected']),
    queueLineMaterialsSync: () => calls.push(['materials']),
    refs: {},
    window: { addEventListener() {}, dispatchEvent() {}, RoadArcade: null }
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: '21-nas-runtime.js' });
  // Настоящий queueLineMaterialsSync планирует таймер и динамический импорт
  // модуля табеля: в этом харнесе он не нужен и шумит после теста.
  vm.runInContext('queueLineMaterialsSync=()=>{};', context);
  context.client = { uid: 'one', scope: 'scope', readGames, submitLine, stop() {} };
  vm.runInContext('nasRuntimeClient=client;nasRuntimeEpoch=1;', context);
  return {
    c: context, calls, errors,
    readJournal: () => journal,
    setJournal: value => { journal = structuredClone(value); },
    snapshot: () => vm.runInContext('nasGameSnapshot', context)
  };
}

test('подтверждённая погрузка перечитывает игры: монеты видны без перезагрузки', async () => {
  const records = [];
  let reads = 0;
  const h = harness({
    readGames: async () => {
      reads++;
      return { records: records.slice(), adjustments: [], head: { gameRound: 0, bank: 1000 }, players: {} };
    },
    submitLine: async () => {
      // Сервер записывает награду вместе с рейсом — ровно как в жизни.
      records.push({ id: 'nas_history_1', eventType: 'history', timestamp: Date.now() });
      return { outcome: 'confirmed', status: { cycleRevision: 2, ttnRevision: 0 } };
    }
  });
  h.setJournal([operation()]);
  await h.c.replayNasOfflineJournal();
  await until(() => h.snapshot() !== null, 'снимок игр после действия');
  assert.equal(reads, 1, 'игры перечитаны ровно один раз на пачку действий');
  assert.equal(h.snapshot().records.length, 1, 'в снимке уже есть начисление за погрузку');
  assert.equal(h.readJournal()[0].status, 'confirmed');
  const synced = h.calls.filter(x => x[0] === 'sync' && x[1] === 'nas-games');
  assert.equal(synced.at(-1)[4], 1, 'точка синхронизации видит одну запись истории');
});

test('отклонённое действие не читает игры зря', async () => {
  let reads = 0;
  const h = harness({
    readGames: async () => {
      reads++;
      return { records: [], adjustments: [], head: { gameRound: 0, bank: 1000 }, players: {} };
    },
    submitLine: async () => ({ outcome: 'rejected', reason: 'arrival-changed' })
  });
  h.setJournal([operation()]);
  await h.c.replayNasOfflineJournal();
  await tick();
  assert.equal(reads, 0, 'отказ не меняет кошелёк — лишнего чтения нет');
  assert.equal(h.calls.some(x => x[0] === 'rejected'), true, 'окно отказа показано');
});

test('чтение, начатое до отправки, не оставляет старый кошелёк', async () => {
  const records = [];
  let reads = 0, release;
  const h = harness({
    readGames: () => {
      reads++;
      if (reads === 1) return new Promise(resolve => { release = resolve; });
      return Promise.resolve({ records: records.slice(), adjustments: [], head: { gameRound: 0, bank: 1000 }, players: {} });
    },
    submitLine: async () => {
      records.push({ id: 'nas_history_1', eventType: 'history', timestamp: Date.now() });
      return { outcome: 'confirmed', status: { cycleRevision: 2, ttnRevision: 0 } };
    }
  });
  // Фоновое чтение игр уже идёт, когда приходит подтверждение погрузки.
  const stale = h.c.refreshNasGames();
  h.setJournal([operation()]);
  await h.c.replayNasOfflineJournal();
  release({ records: [], adjustments: [], head: { gameRound: 0, bank: 1000 }, players: {} });
  await stale;
  await until(() => h.snapshot() !== null && h.snapshot().records.length === 1, 'свежий снимок после устаревшего чтения');
  assert.equal(reads, 2, 'после устаревшего чтения игры перечитаны заново');
});
