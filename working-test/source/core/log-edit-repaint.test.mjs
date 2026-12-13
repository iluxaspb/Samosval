// П.17: обновление UI только по подтверждённому результату правки/удаления рейса.
//
// Файл проверяет именно тот исходник, который уходит в сборку:
// features/fix-log-delete.js. Правило владельца: успешная операция даёт ровно
// одну перерисовку, а отмена, отклонение и ошибка — ни одной. Никаких
// отложенных setTimeout(forceRenderAll, 100/400) быть не должно: раньше они
// давали три лишних полных перерисовки после каждого сохранения, в том числе
// после отмены окна «Войти в смену?».
//
// Запуск: node --test working-test/source/core/log-edit-repaint.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const source = readFileSync(here + '../features/fix-log-delete.js', 'utf8');

// Ручные таймеры: прогоняем 100/400/600 мс и смотрим, не появилось ли лишних
// перерисовок уже после того, как операция завершилась.
function makeTimers() {
  let now = 0;
  let seq = 0;
  const pending = new Map();
  return {
    setTimeout(fn, ms) {
      const id = ++seq;
      pending.set(id, { at: now + (Number(ms) || 0), fn });
      return id;
    },
    clearTimeout(id) { pending.delete(id); },
    advance(ms) {
      const until = now + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of pending) {
          if (t.at <= until && (!next || t.at < next[1].at)) next = [id, t];
        }
        if (!next) break;
        pending.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = until;
    },
    get size() { return pending.size; },
    delays() { return [...pending.values()].map(t => t.at - now); }
  };
}

function makePaper() {
  return {
    innerHTML: '',
    objectName: '',
    querySelector(sel) {
      if (sel === '.paper-object-name') return { textContent: this.objectName };
      return null;
    }
  };
}

// Окружение как в приложении: overlay 📄 Лист открыт, состояние смены есть.
function harness({ withOverlay = true, directionWrap = false, saveMode = 'success' } = {}) {
  const timers = makeTimers();
  const calls = { renderReport: 0, renderLine: 0, renderHeaderStats: 0, renderAnalytics: 0 };
  const overlay = { refreshes: 0 };
  const paper = makePaper();
  const toast = [];
  const errors = [];

  const state = {
    shift: { objectId: 'o1', objectName: 'Объект 1', startDate: '2026-12-13' },
    objects: [{ id: 'o1', name: 'Объект 1' }],
    truckStatus: {},
    logs: [
      { id: 'l1', truckId: 't1', truckName: 'Volvo', volume: 20, timeStr: '10:00', isGAI: false, shiftId: 's1' },
      { id: 'l2', truckId: 't1', truckName: 'Volvo', volume: 15, timeStr: '11:00', isGAI: false, shiftId: 's1' }
    ]
  };

  const overlayEl = withOverlay ? {
    querySelector(sel) { return sel === '.paper-report-container' ? paper : null; }
  } : null;

  const context = {
    console: { log() {}, warn() {}, error() {} },
    Promise, JSON, Math, Date, Object, Array, String, Number, Error,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    state,
    getLogs: () => state.logs,
    getActiveLineIds: () => ['l1', 'l2'],
    buildReportHTML: () => { overlay.refreshes += 1; return '<div>report</div>'; },
    renderReport: () => { calls.renderReport += 1; },
    renderLine: () => { calls.renderLine += 1; },
    renderHeaderStats: () => { calls.renderHeaderStats += 1; },
    renderAnalytics: () => { calls.renderAnalytics += 1; },
    document: { getElementById: (id) => (id === 'report-viewer-overlay' ? overlayEl : null) },
    appConfirm: async () => true,
    requireEdit: () => true,
    showToastEl: (msg) => { toast.push(msg); },
    showError: (msg) => { errors.push(msg); },
    nasReportAction: async () => ({ ok: true })
  };
  context.window = context;

  // Базовая saveLogEdit из core/09-reports.js: на успехе сама зовёт renderReport,
  // на отмене/ошибке — нет. Обёртка не должна добавлять перерисовок.
  const saveCalls = { count: 0 };
  context.saveLogEdit = async function () {
    saveCalls.count += 1;
    if (saveMode === 'success') { context.renderReport(); return undefined; }
    if (saveMode === 'cancelled') { return undefined; }
    if (saveMode === 'failed') { context.showError('report-changed'); return undefined; }
    if (saveMode === 'rejected') { throw new Error('report-changed'); }
    return undefined;
  };
  if (directionWrap) {
    // features/direction-ui.js оборачивает saveLogEdit поверх нашей обёртки.
    const inner = context.saveLogEdit;
    const wrapped = function () {
      return Promise.resolve(inner.apply(this, arguments));
    };
    wrapped.__directionWrapped = true;
    context.saveLogEdit = wrapped;
  }

  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'features/fix-log-delete.js' });

  return { context, timers, calls, overlay, paper, toast, errors, saveCalls };
}

const totalRenders = (c) => c.renderReport + c.renderLine + c.renderHeaderStats + c.renderAnalytics;

test('удаление: успех — ровно одна перерисовка, дальше тишина', async () => {
  const h = harness();
  await h.context.deleteLog('l1');
  assert.deepEqual(h.calls, { renderReport: 1, renderLine: 1, renderHeaderStats: 1, renderAnalytics: 1 },
    'успешное удаление обязано дать ровно один проход обновления');
  const before = totalRenders(h.calls);
  h.timers.advance(600);
  assert.equal(totalRenders(h.calls), before, 'после успеха не должно быть отложенных перерисовок');
  assert.equal(h.overlay.refreshes, 1, 'overlay 📄 Лист обновляется один раз');
  assert.equal(h.timers.size, 0, 'после операции не остаётся висящих таймеров');
  assert.equal(h.toast.length, 1);
});

test('удаление: отмена окна входа — ноль перерисовок и ноль тостов', async () => {
  const h = harness();
  h.context.nasReportAction = async () => ({ outcome: 'cancelled' });
  await h.context.deleteLog('l1');
  assert.equal(totalRenders(h.calls), 0, 'отмена не перерисовывает UI');
  h.timers.advance(600);
  assert.equal(totalRenders(h.calls), 0, 'и через 100/400/600 мс перерисовок нет');
  assert.equal(h.overlay.refreshes, 0);
  assert.equal(h.toast.length, 0);
  assert.equal(h.timers.size, 0);
});

test('удаление: ошибка сервера — ноль перерисовок, одна ошибка', async () => {
  const h = harness();
  h.context.nasReportAction = async () => { throw new Error('report-changed'); };
  await h.context.deleteLog('l1');
  assert.equal(totalRenders(h.calls), 0);
  h.timers.advance(600);
  assert.equal(totalRenders(h.calls), 0);
  assert.deepEqual(h.errors, ['report-changed']);
  assert.equal(h.toast.length, 0);
  assert.equal(h.timers.size, 0);
});

test('правка: успех — одна перерисовка из core, обёртка не добавляет', async () => {
  const h = harness();
  await h.context.saveLogEdit();
  assert.equal(h.saveCalls.count, 1, 'обёртка обязана вызвать исходный saveLogEdit');
  assert.equal(totalRenders(h.calls), 1, 'успех правки: ровно один refresh');
  assert.equal(h.overlay.refreshes, 1, 'overlay обновлён один раз');
  h.timers.advance(600);
  assert.equal(totalRenders(h.calls), 1, 'никаких повторных render через 100/400/600 мс');
  assert.equal(h.overlay.refreshes, 1, 'и overlay не перерисовывается повторно');
  assert.equal(h.timers.size, 0);
});

test('правка: отмена окна входа — ноль перерисовок', async () => {
  const h = harness({ saveMode: 'cancelled' });
  await h.context.saveLogEdit();
  assert.equal(totalRenders(h.calls), 0);
  h.timers.advance(600);
  assert.equal(totalRenders(h.calls), 0);
  assert.equal(h.overlay.refreshes, 0);
  assert.equal(h.timers.size, 0);
});

test('правка: отклонение и ошибка — ноль перерисовок', async () => {
  for (const saveMode of ['failed', 'rejected']) {
    const h = harness({ saveMode });
    let thrown = null;
    try { await h.context.saveLogEdit(); } catch (e) { thrown = e; }
    assert.equal(totalRenders(h.calls), 0, `${saveMode}: UI не перерисовывается`);
    h.timers.advance(600);
    assert.equal(totalRenders(h.calls), 0, `${saveMode}: и отложенных перерисовок нет`);
    assert.equal(h.overlay.refreshes, 0);
    assert.equal(h.timers.size, 0);
    if (saveMode === 'rejected') {
      assert.ok(thrown, 'ошибка исходного saveLogEdit должна дойти до вызывающего');
    }
  }
});

test('overlay закрыт — успех не трогает 📄 Лист, но перерисовывает журнал', async () => {
  const h = harness({ withOverlay: false });
  await h.context.deleteLog('l1');
  assert.equal(h.overlay.refreshes, 0);
  assert.equal(h.calls.renderReport, 1);
  assert.equal(h.calls.renderLine, 1);
  h.timers.advance(600);
  assert.equal(totalRenders(h.calls), 4, 'один проход обновления и ни одной лишней перерисовки');
});

test('совместимость с обёрткой direction-ui: результат и вызов проходят насквозь', async () => {
  const h = harness({ directionWrap: true });
  await h.context.saveLogEdit();
  assert.equal(h.saveCalls.count, 1);
  assert.equal(totalRenders(h.calls), 1);
  assert.equal(typeof h.context.saveLogEdit, 'function');
  assert.equal(h.timers.size, 0);
  h.timers.advance(600);
  assert.equal(totalRenders(h.calls), 1);
});
