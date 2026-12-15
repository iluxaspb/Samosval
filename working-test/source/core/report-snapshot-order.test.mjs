// №42/#17: Сводка обновляется результатом операции, а не только по возврату
// на вкладку. Проверяется видимое содержимое журнала после применённого
// снимка в обоих порядках («команда раньше снимка» и «снимок раньше команды»)
// для удаления и правки рейса, повтор того же снимка, неприменённый и чужой
// снимок, сохранение других и ожидающих рейсов.
//
// Запуск: node --test working-test/source/core/report-snapshot-order.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const read = (rel) => readFileSync(here + rel, 'utf8');

function slice(src, from, to, label) {
  const a = src.indexOf(from);
  assert.ok(a >= 0, 'нет маркера начала: ' + label);
  const b = src.indexOf(to, a + from.length);
  assert.ok(b >= 0, 'нет маркера конца: ' + label);
  return src.slice(a, b + to.length);
}

const getLogsSrc = slice(read('../core/03-formatting.js'),
  '  function getLogs() {',
  '    return logs.sort((a,b)=>(b.timestamp||0)-(a.timestamp||0));\n  }', 'getLogs');
const reportsSrc = read('../core/09-reports.js');
const projectionSrc = slice(read('../core/40-shift-contexts.js'),
  '    function projectActiveContextToLegacyState(legacyState) {',
  '      return legacyState;\n    }', 'projectActiveContextToLegacyState');
const listenerSrc = slice(read('../core/19-navigation.js'),
  "  window.addEventListener('samosval-working-test-shift-snapshot', function (event) {",
  '  });\n\n  // Пункт 19, круг 2 ревью:', 'shift-snapshot listener');
const forceSrc = slice(read('../features/fix-log-delete.js'),
  '  function forceRenderAll() {',
  '  }\n\n  // ===== Переопределяем deleteLog', 'forceRenderAll');
const deleteSrc = slice(read('../features/fix-log-delete.js'),
  '  window.deleteLog = async function(id) {',
  '  };\n\n  // ===== Правка рейса (edit) =====', 'deleteLog');

const makeProjection = new Function('contexts', 'activeShiftId', 'copy', 'legacyShiftView',
  projectionSrc + '\nreturn projectActiveContextToLegacyState;');

const SHIFT = { id: 's1', shiftId: 's1', objectId: 'o1', objectName: 'Объект', startDate: '2026-12-16' };
const trip = (over) => Object.assign({
  id: 'L1', shiftId: 's1', truckId: 't1', truckName: 'Самосвал А123ВС77', volume: 12,
  timestamp: 1765900000000, timeStr: '09:15', isGAI: false, createdBy: 'Иван',
  createdByEmail: 'ivan@example.invalid', comment: ''
}, over || {});
function makeEnv({ snapshotLogs = [], foreignLogs = [], pending = [], restored = [] } = {}) {
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) {
      const classes = new Set();
      elements.set(id, {
        id, style: {}, innerHTML: '', textContent: '', value: '', hidden: false,
        classList: {
          add: (c) => classes.add(c), remove: (c) => classes.delete(c),
          contains: (c) => classes.has(c),
          toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); }
        },
        querySelector() { return null; }, querySelectorAll() { return []; }
      });
    }
    return elements.get(id);
  };
  // Сводка открыта: вкладка «Лист» активна, как в момент удаления/правки.
  const reportTab = el('tab-report');
  reportTab.classList.add('active');
  const counts = { journal: 0, header: 0, line: 0, toast: [], errors: [], focus: [] };
  let resolveCommand = null;
  let activeShiftId = 's1';
  const state = {
    shift: { ...SHIFT },
    trucks: [{ id: 't1', brand: 'Самосвал', number: 'А123ВС77', defaultVol: 12 }],
    truckStatus: { t1: { id: 't1', onLine: true } },
    logs: [trip()], restoredShifts: restored,
    archive: [], trash: [], audit: [], lineAudit: [], objects: [{ id: 'o1', name: 'Объект' }]
  };
  const contexts = {
    s1: { shiftId: 's1', shift: { ...SHIFT }, snapshot: { logs: snapshotLogs, statuses: [{ id: 't1', onLine: true }] } },
    s2: { shiftId: 's2', shift: { ...SHIFT, id: 's2', shiftId: 's2' }, snapshot: { logs: foreignLogs, statuses: [] } }
  };
  // Проекция строится на каждый вызов: активная смена меняется (setActive), а
  // в исходнике projectActiveContextToLegacyState читает её переменную.
  const project = (legacy) => makeProjection(contexts, activeShiftId,
    (x) => structuredClone(x), (shift, id) => ({ ...shift, id, shiftId: id }))(legacy);
  const ctx = {
    console: { log() {}, warn() {}, error() {}, info() {} },
    JSON, Promise, Set, Map, Object, Array, String, Number, Math, Date, RegExp, Error, TypeError,
    state, settings: { cycleMinutes: 15 }, showGAITable: false,
    document: {
      activeElement: { id: 'row-L1' },
      getElementById: el, querySelectorAll: () => [],
      querySelector: (sel) => (sel === '.tab-content.active' ? reportTab : null),
      createElement: () => ({ style: {}, click() {}, setAttribute() {} })
    },
    hasTabAccess: () => true, hasPermission: () => true,
    getActiveLineIds: () => ['t1'], findTruck: () => state.trucks[0],
    objectTitle: () => 'Объект', truckLabelHtml: () => 'Самосвал А123ВС77',
    truckName: () => 'Самосвал А123ВС77', escapeHtml: (s) => String(s),
    renderRussianPlate: (s) => String(s), svgTtnIcon: () => '', svgNoReturnIcon: () => '',
    truckPhoneIcon: () => '', formatReis: (n) => String(n), formatLoadAge: () => '',
    formatTimeAgo: () => '', offlinePendingForTruck: () => null,
    resolveUserDisplayName: () => 'Иван', renderRestoredShifts: () => {},
    offlinePendingOps: () => pending, offlineAdoptShiftProjection: () => {},
    renderHeaderStats: () => { counts.header++; },
    scheduleRenderLine: () => { counts.line++; },
    renderLine: () => { counts.line++; },
    renderAnalytics: () => {},
    showToastEl: (m) => { counts.toast.push(String(m)); },
    showError: (m) => { counts.errors.push(String(m)); },
    appConfirm: async () => true, requireEdit: () => true,
    isNasRuntime: () => true, appNotice: () => {},
    deleteTripVersion: () => 'v1', deleteTripConfirmText: () => 'Удалить?',
    deleteTripChangedMessage: () => null,
    __wtFocusReturn: (opener, fallback) => { counts.focus.push({ opener, fallback }); },
    __wtRenderDetachedTrips: () => {},
    localStorage: { getItem: () => null, setItem() {} }, navigator: { onLine: true },
    nasReportAction: () => new Promise((resolve) => { resolveCommand = resolve; }),
    ensureShiftUi: () => ({
      selector: { refreshBadges() {}, activeShiftId: () => activeShiftId },
      bridge: { store: { projectActiveContextToLegacyState: (legacy) => project(legacy) } }
    })
  };
  ctx.window = ctx;
  ctx.__handlers = {};
  ctx.addEventListener = (type, fn) => { ctx.__handlers[type] = fn; };
  vm.createContext(ctx);
  vm.runInContext(getLogsSrc, ctx, { filename: 'getLogs.js' });
  vm.runInContext(reportsSrc, ctx, { filename: '09-reports.js' });
  const realRenderReport = ctx.renderReport;
  ctx.renderReport = function (...args) { counts.journal++; return realRenderReport.apply(ctx, args); };
  vm.runInContext(forceSrc, ctx, { filename: 'forceRenderAll.js' });
  vm.runInContext(deleteSrc, ctx, { filename: 'deleteLog.js' });
  vm.runInContext(listenerSrc, ctx, { filename: 'shift-snapshot-listener.js' });
  const flush = () => new Promise((r) => setImmediate(r));
  const dispatch = (detail) => ctx.__handlers['samosval-working-test-shift-snapshot']({ detail });
  const snapshot = (over) => dispatch(Object.assign(
    { applied: true, visible: true, shiftId: 's1', generation: 1, revision: 2 }, over));
  // Настоящая квитанция v2-команды: конверт `41-v2-transport.js` →
  // {ok, operationId, replayed, retried, result}. Отмены здесь нет.
  const finishCommand = async (promise) => {
    resolveCommand({ ok: true, operationId: 'op-1', replayed: false, retried: false,
      result: { revision: 7 } });
    await promise;
  };
  const html = () => el('logsContainer').innerHTML;
  const htmlOf = (id) => el(id).innerHTML;
  const view = () => ({
    volume: el('paperTotalVolume').textContent,
    trips: (html().match(/data-log-action="delete"/g) || []).length,
    empty: html().includes('Нет рейсов')
  });
  return { ctx, state, counts, view, html, htmlOf, flush, dispatch, snapshot,
    finishCommand, setActive: (id) => { activeShiftId = id; } };
}
test('удаление: команда раньше снимка — Сводка обновляется результатом без возврата', async () => {
  const env = makeEnv({ snapshotLogs: [] });
  env.ctx.renderReport();
  assert.equal(env.view().volume, '12 м³');
  assert.equal(env.view().trips, 1, 'до удаления в журнале есть кнопка удаления рейса');
  const pending = env.ctx.window.deleteLog('L1');
  await env.flush();
  await env.finishCommand(pending);
  assert.equal(env.state.logs.length, 1, 'до применённого снимка state ещё старый');
  const beforeSnapshot = env.counts.journal;
  env.snapshot();
  assert.equal(env.state.logs.length, 0, 'применённый снимок убрал рейс из данных');
  assert.equal(env.view().volume, '0 м³', 'Сводка показывает итог по результату, без смены вкладки');
  assert.equal(env.view().trips, 0, 'кнопок удаления исчезнувшего рейса нет');
  assert.equal(env.view().empty, true, 'вместо строки — «Нет рейсов»');
  assert.equal(env.counts.journal, 3,
    'Сводка нарисована ровно три раза: старт, квитанция, применённый снимок');
  assert.equal(env.counts.focus.length, 1, 'после удаления фокус возвращается один раз');
  const fallback = env.counts.focus[0].fallback();
  assert.equal(fallback && fallback.id, 'nav-report',
    'фокус уходит на кнопку вкладки, а не на исчезнувшую строку');
  assert.equal(env.view().trips, 0, 'строки, на которой стоял фокус, больше нет');
});

test('удаление: снимок раньше команды — тот же итог без возврата', async () => {
  const env = makeEnv({ snapshotLogs: [] });
  env.ctx.renderReport();
  const pending = env.ctx.window.deleteLog('L1');
  await env.flush();
  env.snapshot();
  assert.equal(env.view().volume, '0 м³', 'снимок раньше команды уже обновил Сводку');
  await env.finishCommand(pending);
  assert.equal(env.view().volume, '0 м³', 'завершение команды не откатывает результат');
  assert.equal(env.view().trips, 0);
  assert.equal(env.counts.journal, 3,
    'и в обратном порядке три события дают три отрисовки, ни одной лишней');
});

test('повтор того же снимка не даёт второй отрисовки', () => {
  const env = makeEnv({ snapshotLogs: [trip({ id: 'L2', volume: 7, timeStr: '10:40' })] });
  env.ctx.renderReport();
  env.snapshot();
  const afterFirst = env.counts.journal;
  assert.equal(env.view().volume, '7 м³', 'первый снимок заменил данные');
  env.snapshot({ revision: 3 });
  env.snapshot({ revision: 4 });
  assert.equal(env.counts.journal, afterFirst, 'одинаковое содержимое не перерисовывается повторно');
});

test('неприменённый снимок не трогает Сводку (уровень слушателя)', () => {
  const env = makeEnv({ snapshotLogs: [] });
  env.ctx.renderReport();
  const before = env.counts.journal;
  env.snapshot({ applied: false, visible: false });
  assert.equal(env.counts.journal, before, 'applied:false не перерисовывает журнал');
  assert.equal(env.state.logs.length, 1, 'данные не меняются');
  assert.equal(env.view().volume, '12 м³');
});

test('applied:true от чужой смены не обновляет Сводку активной', () => {
  const env = makeEnv({ snapshotLogs: [], foreignLogs: [trip({ id: 'F1', shiftId: 's2', volume: 5 })] });
  env.ctx.renderReport();
  const before = env.counts.journal;
  env.snapshot({ shiftId: 's2', visible: false });
  assert.equal(env.counts.journal, before, 'чужой снимок не перерисовывает журнал активной смены');
  assert.equal(env.state.shift.id, 's1');
  assert.equal(env.view().volume, '12 м³');
});

test('удаление одного рейса сохраняет другие, ожидающие и восстановленные', () => {
  const pending = [{ id: 'op1', type: 'load', shiftId: 's1', truckId: 't1', volume: 8,
    createdAt: 1765900300000, actor: 'Пётр', email: 'p@example.invalid' }];
  const restored = [{ shift: { id: 'r1', objectId: 'o1', objectName: 'Объект', startDate: '2026-12-15' },
    logs: [trip({ id: 'rL1', shiftId: 'r1', volume: 9 })] }];
  const env = makeEnv({ snapshotLogs: [trip({ id: 'L2', volume: 7, timeStr: '10:40' })], pending, restored });
  env.ctx.renderReport();
  env.snapshot();
  const html = env.html();
  assert.equal(env.view().volume, '15 м³', 'итог учитывает подтверждённый и ожидающий рейсы');
  assert.ok(html.includes('+7 м³'), 'оставшийся рейс виден');
  assert.ok(html.includes('+8 м³'), 'ожидающая погрузка не выброшена');
  assert.ok(html.includes('+9 м³'), 'рейс восстановленной смены виден в журнале');
  const restoredBox = env.htmlOf('restoredShiftsContainer');
  assert.ok(restoredBox.includes('Объём: <b>9 м³</b>'), 'сводка восстановленной смены пересобрана');
  assert.ok(restoredBox.includes('Рейсов: <b>1</b>'), 'счётчик рейсов восстановленной смены на месте');
  assert.equal(env.state.restoredShifts[0].logs.length, 1, 'рейс восстановленной смены не потерян');
  assert.equal(env.state.restoredShifts[0].logs[0].id, 'rL1');
});

test('правка: команда раньше снимка — новый объём виден без возврата', async () => {
  const env = makeEnv({ snapshotLogs: [trip({ volume: 15, timeStr: '09:45' })] });
  env.ctx.renderReport();
  env.ctx.editingLogId = 'L1';
  env.ctx.document.getElementById('editLogVolume').value = '15';
  env.ctx.document.getElementById('editLogTime').value = '09:45';
  env.ctx.document.getElementById('editLogComment').value = '';
  const pending = env.ctx.saveLogEdit();
  await env.flush();
  await env.finishCommand(pending);
  assert.equal(env.view().volume, '12 м³', 'до применённого снимка локальные данные старые');
  env.snapshot();
  assert.equal(env.view().volume, '15 м³', 'после снимка Сводка показывает новую правку');
  assert.ok(env.html().includes('+15 м³'));
  assert.equal(env.counts.journal, 3,
    'правка: три события (старт, квитанция, применённый снимок) — три отрисовки');
});

test('правка: снимок раньше команды — тот же результат', async () => {
  const env = makeEnv({ snapshotLogs: [trip({ volume: 15, timeStr: '09:45' })] });
  env.ctx.renderReport();
  env.ctx.editingLogId = 'L1';
  env.ctx.document.getElementById('editLogVolume').value = '15';
  env.ctx.document.getElementById('editLogTime').value = '09:45';
  env.ctx.document.getElementById('editLogComment').value = '';
  const pending = env.ctx.saveLogEdit();
  await env.flush();
  env.snapshot();
  assert.equal(env.view().volume, '15 м³');
  await env.finishCommand(pending);
  assert.equal(env.view().volume, '15 м³', 'команда не откатывает применённую правку');
  assert.ok(env.html().includes('+15 м³'));
  assert.equal(env.counts.journal, 3,
    'правка в обратном порядке: те же три отрисовки, без повторов');
});

test('смена активного контекста: снимок старой смены не рисуется поверх новой', () => {
  const env = makeEnv({ snapshotLogs: [], foreignLogs: [trip({ id: 'F1', shiftId: 's2', truckId: 't2', volume: 5 })] });
  env.ctx.renderReport();
  env.setActive('s2');
  const before = env.counts.journal;
  env.snapshot({ shiftId: 's1' });
  assert.equal(env.counts.journal, before, 'снимок прежней смены не перерисовывает журнал');
  assert.equal(env.state.shift.id, 's1', 'данные прежней смены не подмешаны');
  env.snapshot({ shiftId: 's2', visible: true });
  assert.equal(env.state.shift.id, 's2', 'снимок выбранной смены применён');
  assert.equal(env.view().volume, '5 м³', 'журнал показывает новую активную смену');
  assert.equal(env.counts.journal, 2, 'старт и снимок новой активной смены — две отрисовки');
});



