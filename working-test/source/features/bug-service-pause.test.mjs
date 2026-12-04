// Пауза службы жалоб на клиенте (Task 4 плана 2026-12-04).
//
// Сервер при паузе отвечает 503 {error:'bug-service-paused'}. Клиент обязан
// отличить это от сетевой ошибки: новую отклонённую жалобу НЕ ставить в
// offline-очередь и не повторять, а показать человеку понятный текст. Уже
// лежащая в телефоне очередь при паузе сохраняется и не штормит запросами —
// она уйдёт после Play, когда приём снова откроется.
//
// Запуск: node --test working-test/source/features/bug-service-pause.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'bug-report.js'), 'utf8');
const QUEUE_KEY = 'samsval.bugReports.queue.v1';

function loadModule(sandbox, code = source) {
  const context = Object.assign({ console }, sandbox);
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(code, context, { filename: 'bug-report.js' });
  return context;
}

// Песочница без DOM: память телефона, сеть и панель ошибок подменены.
// `paused` переключается на ходу — так проверяется «после Play очередь уходит».
function sandbox({ paused = true, queue = [] } = {}) {
  const store = new Map();
  if (queue.length) store.set(QUEUE_KEY, JSON.stringify(queue));
  const requests = [];
  const errors = [];
  const toasts = [];
  const state = { paused };
  const module = loadModule({
    localStorage: {
      getItem: key => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)); },
      removeItem: key => { store.delete(key); }
    },
    navigator: { onLine: true, userAgent: 'test' },
    crypto: {
      getRandomValues: bytes => {
        for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 11 + 3) % 256;
        return bytes;
      }
    },
    canBugReport: () => true,
    nasApiBase: () => 'https://api.test',
    wtAuthUser: () => ({ getIdToken: async () => 'token' }),
    showError: value => { errors.push(String(value)); },
    showToastEl: value => { toasts.push(String(value)); },
    fetch: async (url, init) => {
      requests.push({ url, init });
      if (state.paused) return { ok: false, status: 503, json: async () => ({ error: 'bug-service-paused' }) };
      return { ok: true, status: 200, json: async () => ({ number: requests.length, duplicate: false }) };
    }
  });
  const readQueue = () => {
    const raw = store.get(QUEUE_KEY);
    return raw ? JSON.parse(raw) : [];
  };
  return { module, requests, errors, toasts, store, state, readQueue };
}

const queued = (extra = {}) => ({
  reportId: 'bug_' + 'b'.repeat(32), kind: 'complaint', screen: 'line', screenTitle: 'Линия',
  message: 'жалоба из очереди', expected: '', tech: {}, ...extra
});

test('источник: клиент знает код паузы и не считает его сетевой ошибкой', () => {
  assert.match(source, /bug-service-paused/, 'код паузы назван в клиенте');
  assert.match(source, /if \(code === 'bug-service-paused'\)/, 'reportError различает паузу');
  // Очередь: при паузе проход прекращается, жалоба не удаляется.
  assert.match(source, /if \(error && error\.code === 'bug-service-paused'\) break;/, 'flushQueue не трогает очередь');
});

test('пауза: новая жалоба не уходит в очередь и не повторяется', async () => {
  const box = sandbox({ paused: true });
  await box.module.SamosvalBugReport.sendErrorReport('Прибытие уже изменено другим оператором');
  assert.equal(box.requests.length, 1, 'попытка одна, повторов нет');
  assert.deepEqual(box.readQueue(), [], 'отклонённая жалоба в очередь не попала');
  assert.ok(box.errors.some(text => /приостановлен/i.test(text)), 'человеку сказано про паузу');
});

test('пауза: авто-жалоба получает причину bug-service-paused и не копится в очереди', async () => {
  const box = sandbox({ paused: true });
  const sent = await box.module.SamosvalBugReport.autoReport('js', 'Uncaught TypeError: x is undefined');
  assert.equal(sent.status, 'not_sent');
  assert.equal(sent.reason, 'bug-service-paused');
  assert.deepEqual(box.readQueue(), []);
});

test('Play: авто-жалоба уходит, пока служба работает', async () => {
  const box = sandbox({ paused: false });
  const sent = await box.module.SamosvalBugReport.autoReport('js', 'Uncaught TypeError: y is undefined');
  assert.equal(sent.status, 'sent', 'при Play автоматический сбор работает');
  assert.equal(box.requests.length, 1);
});

test('Stop: одинаковый сбой при паузе не повторяется после каждого вызова', async () => {
  const box = sandbox({ paused: true });
  const text = 'Uncaught TypeError: z is undefined';
  assert.equal((await box.module.SamosvalBugReport.autoReport('js', text)).reason, 'bug-service-paused');
  assert.equal((await box.module.SamosvalBugReport.autoReport('js', text)).status, 'already_sent');
  assert.equal(box.requests.length, 1, 'второй попытки на тот же сбой при Stop нет');
});

test('пауза: ранее сохранённая очередь остаётся и не штормит запросами', async () => {
  const box = sandbox({ paused: true, queue: [queued(), queued({ reportId: 'bug_' + 'c'.repeat(32) })] });
  await box.module.SamosvalBugReport.flushQueue();
  assert.equal(box.requests.length, 1, 'после первого отказа проход прекращён');
  assert.equal(box.readQueue().length, 2, 'обе жалобы сохранены');
  assert.equal(box.errors.length, 0, 'без шквала окон на каждую жалобу');
});

test('после Play очередь уходит целиком, без дублей', async () => {
  const box = sandbox({ paused: true, queue: [queued(), queued({ reportId: 'bug_' + 'd'.repeat(32) })] });
  await box.module.SamosvalBugReport.flushQueue();
  assert.equal(box.readQueue().length, 2, 'до Play очередь на месте');
  box.state.paused = false;
  await box.module.SamosvalBugReport.flushQueue();
  assert.equal(box.readQueue().length, 0, 'после Play очередь отправлена');
  assert.equal(box.requests.length, 3, 'два ожидавших запроса после одного отказа');
});
