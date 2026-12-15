// Аудит 106, п.42: у «Линии» ровно один отрисовщик и рабочий реестр хуков.
//
// Что держит этот файл:
// 1) в core/18-line-ui.js больше нет второго renderLine (ранний выход по ключу
//    данных и FLIP живут в живом отрисовщике anim-speeds), разметка карточки
//    собирается только там — правку кнопки нельзя забыть в «мёртвом» файле;
// 2) хук, зарегистрированный до загрузки anim-speeds (reset-hold), не теряется:
//    реестр хранит хуки списком, а отрисовщик зовёт их вокруг своего тела;
// 3) снятие любого хука действительно его выключает — не только последнего
//    (на BASE снятие первого из двух оставляло его в замыкании более поздней
//    обёртки: qa42-hook-lifecycle/logs/result.json:9282 и 10128);
// 4) повторная отписка безопасна, ctx.result/ctx.error доходят до after,
//    ошибка отрисовщика пробрасывается, а испорченный before не ломает экран;
// 5) одна отрисовка = ровно один вызов каждого хука (нет удвоения таймеров,
//    команд и обратных вызовов после повторной регистрации).
//
// Запуск: node --test working-test/source/core/line-single-renderer.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const read = p => readFileSync(join(root, p), 'utf8');
const lineUiSrc = read('core/18-line-ui.js');
const animSrc = read('features/anim-speeds.js');

// Реестр хуков объявлен в 18-line-ui.js в общем скоупе модулей. Для стенда
// исполняем только его блок: от `const registeredLineHooks = [];` до раздела
// удержания линии (// === П4). Маркеры принадлежат продукту, поэтому срез не
// зависит от номера строки.
const REGISTRY_START = 'const registeredLineHooks = [];';
const REGISTRY_END = '  // === П4';
function registrySource() {
  const start = lineUiSrc.indexOf(REGISTRY_START);
  const end = lineUiSrc.indexOf(REGISTRY_END);
  assert.ok(start >= 0, 'в 18-line-ui.js нет реестра хуков');
  assert.ok(end > start, 'в 18-line-ui.js нет маркера конца реестра хуков');
  return lineUiSrc.slice(start, end);
}

// Живой отрисовщик — anim-speeds: срез между маркерами (тот же срез, что
// исполняют line-stats-single-pass.test.mjs и truck-phone-line.test.mjs).
const RENDERER = animSrc.split('  // ===== renderLine =====')[1]
  .split('  // ===== UI в настройках =====')[0];

function makeContext() {
  const elements = {};
  for (const id of ['startShiftContainer', 'activeShiftContainer', 'changeObjBtn', 'trucksLineList']) {
    elements[id] = { style: {}, innerHTML: '', children: [], querySelectorAll: () => [] };
  }
  const ctx = vm.createContext({
    console: { error() {}, warn() {}, log() {}, info() {} },
    document: {
      getElementById: id => elements[id] || null,
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: () => ({ style: {}, innerHTML: '', firstElementChild: null }),
    },
    state: { shift: { id: 'synthetic_shift' }, trucks: [], truckStatus: {}, logs: [] },
    settings: {},
    permissionsLoaded: false,
    getTimings: () => ({}),
    getActiveLineIds: () => [],
    getLogs: () => [],
    findTruck: () => null,
    hasPermission: () => false,
    hasTabAccess: () => false,
    escapeHtml: v => String(v == null ? '' : v),
    formatIdleDuration: () => '0:00',
    setInterval: () => 0, clearInterval: () => 0,
    setTimeout: () => 0, clearTimeout: () => 0,
    requestAnimationFrame: () => 0,
  });
  ctx.window = ctx;
  return ctx;
}

// Стенд «как в продукте»: сначала ядро (реестр), затем живой отрисовщик.
function mountProduct() {
  const ctx = makeContext();
  vm.runInContext(registrySource(), ctx, { filename: '18-line-ui.registry.js' });
  // reset-hold регистрируется ДО anim-speeds. Держим этот порядок явно:
  // подставное «ядро» показывает, что хук не должен зависеть от того, какая
  // функция была в window в момент регистрации.
  const probe = { base: 0, aBefore: 0, aAfter: 0, bBefore: 0, bAfter: 0 };
  ctx.probe = probe;
  ctx.window.renderLine = function coreBaseRenderer() { probe.base++; };
  vm.runInContext('unregA = registerLineHook({ before(){ probe.aBefore++; }, after(){ probe.aAfter++; } });', ctx);
  vm.runInContext(RENDERER, ctx, { filename: 'anim-speeds.renderLine.js' });
  vm.runInContext('unregB = registerLineHook({ before(){ probe.bBefore++; }, after(){ probe.bAfter++; } });', ctx);
  return { ctx, probe, render: () => vm.runInContext('window.renderLine()', ctx), run: code => vm.runInContext(code, ctx) };
}

const counts = probe => ({ a: probe.aBefore + '/' + probe.aAfter, b: probe.bBefore + '/' + probe.bAfter, base: probe.base });

// ===== 1. Один отрисовщик =====

test('ядро линии больше не содержит второго renderLine и его ключей', () => {
  assert.doesNotMatch(lineUiSrc, /function\s+renderLine\s*\(/,
    'в 18-line-ui.js остался второй отрисовщик renderLine');
  assert.doesNotMatch(lineUiSrc, /renderLineOrderKey/,
    'ключ порядка карточек остался в мёртвом файле');
  assert.doesNotMatch(lineUiSrc, /renderLineDataKey/,
    'ключ данных карточки остался в мёртвом файле');
});

test('разметка карточки линии собирается только в живом отрисовщике', () => {
  assert.equal((animSrc.match(/setLineRenderer\(\s*function\s*\(\s*\)\s*\{/g) || []).length, 1,
    'в anim-speeds.js отрисовщик должен ставиться одной установкой реестра');
  assert.doesNotMatch(animSrc, /window\.renderLine\s*=\s*/,
    'anim-speeds не должен затирать window.renderLine напрямую');
  for (const marker of ['btn-no-return', 'startNoReturnHold\\(', 'startArriveHold\\(event', 'truck-summary']) {
    assert.doesNotMatch(lineUiSrc, new RegExp(marker),
      'в мёртвом отрисовщике ядра осталась разметка карточки: ' + marker);
  }
});

test('реестр остаётся в ядре и не оборачивает отрисовщик цепочкой', () => {
  assert.match(lineUiSrc, /function registerLineHook\(/, 'реестр хуков обязан остаться в 18-line-ui.js');
  assert.match(lineUiSrc, /function setLineRenderer\(/, 'реестр обязан принимать базовый отрисовщик явно');
});

test('декорация direction-ui оборачивает отрисовщик, а не создаёт второй', () => {
  const dui = read('features/direction-ui.js');
  const wrap = /if \(typeof win\.renderLine === 'function' && !win\.renderLine\.__directionWrapped\) \{([\s\S]*?)\n    \}/.exec(dui);
  assert.ok(wrap, 'обёртка renderLine в direction-ui не найдена');
  assert.match(wrap[1], /originalRenderLine\(|originalRenderLine\.apply|originalRenderLine\.call/,
    'обёртка direction-ui должна звать прежний отрисовщик');
});

// ===== 2. Регистрация до загрузки модуля =====

test('хук, зарегистрированный до anim-speeds, срабатывает на отрисовке', () => {
  const h = mountProduct();
  h.render();
  assert.equal(h.probe.aBefore, 1, 'хук reset-hold (зарегистрирован до модуля) потерян');
  assert.equal(h.probe.aAfter, 1, 'after-хук reset-hold не сработал');
  assert.equal(h.probe.base, 0, 'мёртвый отрисовщик ядра не должен вызываться');
});

// ===== 3. Снятие первого из двух, затем второго =====

test('снятие первого хука выключает только его', () => {
  const h = mountProduct();
  h.render();
  assert.deepEqual(counts(h.probe), { a: '1/1', b: '1/1', base: 0 }, 'исходная отрисовка: оба хука по одному разу');
  const a = { b: h.probe.aBefore, a: h.probe.aAfter };
  const b = { b: h.probe.bBefore, a: h.probe.bAfter };
  h.run('unregA()');
  h.render();
  assert.equal(h.probe.aBefore - a.b, 0, 'после снятия A его before продолжил вызываться');
  assert.equal(h.probe.aAfter - a.a, 0, 'после снятия A его after продолжил вызываться');
  assert.equal(h.probe.bBefore - b.b, 1, 'снятие A не должно выключать B');
  assert.equal(h.probe.bAfter - b.a, 1, 'after B после снятия A');
  h.run('unregB()');
  h.render();
  assert.equal(h.probe.aBefore - a.b, 0, 'A не должен вернуться после снятия B');
  assert.equal(h.probe.bBefore - b.b, 1, 'B должен исчезнуть после своего снятия');
});

test('обратный порядок: снятие последнего хука оставляет первый', () => {
  const ctx = makeContext();
  vm.runInContext(registrySource(), ctx);
  ctx.probe = { a: 0, b: 0 };
  ctx.window.renderLine = function () {};
  vm.runInContext('unregB = registerLineHook({ before(){ probe.b++; } });', ctx);
  vm.runInContext(RENDERER, ctx);
  vm.runInContext('unregA = registerLineHook({ before(){ probe.a++; } });', ctx);
  vm.runInContext('window.renderLine()', ctx);
  assert.deepEqual({ a: ctx.probe.a, b: ctx.probe.b }, { a: 1, b: 1 }, 'оба хука вызваны');
  vm.runInContext('unregA()', ctx);
  vm.runInContext('window.renderLine()', ctx);
  assert.deepEqual({ a: ctx.probe.a, b: ctx.probe.b }, { a: 1, b: 2 }, 'снятый последний хук не вызывается');
  vm.runInContext('unregB()', ctx);
  vm.runInContext('window.renderLine()', ctx);
  assert.deepEqual({ a: ctx.probe.a, b: ctx.probe.b }, { a: 1, b: 2 }, 'после снятия обоих вызовов нет');
});

test('повторная отписка безопасна и не возвращает хук', () => {
  const h = mountProduct();
  h.render();
  h.run('unregA(); unregA(); unregB(); unregB();');
  const snapshot = { ...h.probe };
  h.render();
  assert.deepEqual(h.probe, snapshot, 'после двойной отписки хуки снова не вызываются');
  assert.equal(h.probe.aBefore, 1, 'A вызван ровно один раз за первую отрисовку');
});

// ===== 4. ctx результата и ошибки, шумный before =====

// Положительный контроль: регистрация после отрисовщика работала и на прежнем
// коде (обёртка над уже существующей функцией). Стенд обязан это показывать,
// иначе RED ниже объяснялся бы сломанным стендом, а не дефектом.
test('положительный контроль: хук после отрисовщика работает на прежнем коде', () => {
  const ctx = makeContext();
  vm.runInContext(registrySource(), ctx);
  ctx.hits = 0;
  ctx.window.renderLine = function () {};
  vm.runInContext('registerLineHook({ before(){ hits++; } });', ctx);
  vm.runInContext('window.renderLine()', ctx);
  assert.equal(ctx.hits, 1, 'простая регистрация поверх готового отрисовщика');
});

test('after видит ctx.error, ошибка отрисовщика пробрасывается', () => {
  const ctx = makeContext();
  vm.runInContext(registrySource(), ctx);
  const seen = [];
  ctx.seen = seen;
  ctx.window.renderLine = function broken() { throw Error('boom'); };
  vm.runInContext("registerLineHook({ after(c){ seen.push(['after', c.error && c.error.message]); } });", ctx);
  let thrown = null;
  try { vm.runInContext('window.renderLine()', ctx); } catch (e) { thrown = e; }
  assert.equal(thrown && thrown.message, 'boom', 'ошибка отрисовщика должна пробрасываться дальше');
  assert.equal(JSON.stringify(seen), JSON.stringify([['after', 'boom']]), 'after обязан увидеть ctx.error');
});

test('after видит ctx.result успешной отрисовки', () => {
  const ctx = makeContext();
  vm.runInContext(registrySource(), ctx);
  const seen = [];
  ctx.seen = seen;
  ctx.window.renderLine = function fine() { return 'r1'; };
  vm.runInContext("registerLineHook({ after(c){ seen.push(['ok', c.result]); } });", ctx);
  vm.runInContext('window.renderLine()', ctx);
  assert.equal(JSON.stringify(seen), JSON.stringify([['ok', 'r1']]), 'ctx.result доходит до after-хука');
});

test('исключение в before или after не ломает отрисовку', () => {
  const ctx = makeContext();
  vm.runInContext(registrySource(), ctx);
  ctx.renders = 0;
  ctx.window.renderLine = function () { ctx.renders++; };
  vm.runInContext(`
    registerLineHook({ before(){ throw Error('before-fail'); }, after(){ } });
    registerLineHook({ before(){ }, after(){ throw Error('after-fail'); } });
  `, ctx);
  vm.runInContext('window.renderLine()', ctx);
  assert.equal(ctx.renders, 1, 'отрисовка выполняется несмотря на ошибки хуков');
  vm.runInContext('window.renderLine()', ctx);
  assert.equal(ctx.renders, 2, 'сломанный хук не останавливает линию');
});

// ===== 4.1. Изоляция ctx между регистрациями (раунд 1/5) =====
//
// На BASE каждая регистрация была отдельной обёрткой и на каждый вызов брала
// свой `const ctx = {}`. Реестр первого раунда сделал ctx общим на всю
// отрисовку: ключи не пересекались только потому, что их владельцы случайно
// не совпали (loaded/fresh/priorAnimationRunning у offline-feedback, softMotion
// у line-motion-test, reset-hold after ctx не трогает). Будущий хук с тем же
// ключом молча получил бы чужое состояние. Здесь контракт закреплён тестом:
// у каждой регистрации свой ctx на каждый вызов, пара before/after делит его.

test('одинаковые ключи ctx разных регистраций не пересекаются', () => {
  const ctx = makeContext();
  vm.runInContext(registrySource(), ctx);
  const seen = [];
  ctx.seen = seen;
  ctx.window.renderLine = function () { return 'r'; };
  vm.runInContext(`
    registerLineHook({
      before(c){ c.loaded = 'A'; c.fresh = true; },
      after(c){ seen.push(['A', c.loaded, c.fresh]); }
    });
    registerLineHook({
      before(c){ c.loaded = 'B'; c.fresh = false; },
      after(c){ seen.push(['B', c.loaded, c.fresh]); }
    });
  `, ctx);
  vm.runInContext('window.renderLine()', ctx);
  assert.equal(JSON.stringify(seen),
    JSON.stringify([['A', 'A', true], ['B', 'B', false]]),
    'after каждой регистрации обязан видеть свой ctx, а не состояние соседа');
});

test('ctx создаётся заново на каждый вызов и переживает свою пару before/after', () => {
  const ctx = makeContext();
  vm.runInContext(registrySource(), ctx);
  const seen = [];
  ctx.seen = seen;
  ctx.window.renderLine = function () { return 'r'; };
  vm.runInContext(`
    let calls = 0;
    registerLineHook({
      before(c){ calls++; c.mark = 'call' + calls; },
      after(c){ seen.push(c.mark); }
    });
  `, ctx);
  vm.runInContext('window.renderLine()', ctx);
  vm.runInContext('window.renderLine()', ctx);
  assert.equal(JSON.stringify(seen), JSON.stringify(['call1', 'call2']),
    'before и after одной пары делят ctx, но следующая отрисовка начинает с пустого');
});

test('правка ctx.result и ctx.error в одном хуке не меняет итог и соседей', () => {
  // Успешная отрисовка: after хука A портит ctx.result, B обязан увидеть
  // настоящий результат, а window.renderLine обязан вернуть его же.
  const ok = makeContext();
  vm.runInContext(registrySource(), ok);
  const okSeen = [];
  ok.seen = okSeen;
  ok.window.renderLine = function () { return 'real-result'; };
  vm.runInContext(`
    registerLineHook({ after(c){ c.result = 'испорченный'; } });
    registerLineHook({ after(c){ seen.push(['B', c.result]); } });
  `, ok);
  const returned = vm.runInContext('window.renderLine()', ok);
  assert.equal(returned, 'real-result', 'возвращаемое значение не зависит от записи хука');
  assert.equal(JSON.stringify(okSeen), JSON.stringify([['B', 'real-result']]),
    'соседний after видит настоящий результат, а не испорченный');

  // Ошибка отрисовщика: after хука A подменяет ctx.error, но наружу обязан
  // уйти исходный объект ошибки, а B — увидеть исходную ошибку.
  const bad = makeContext();
  vm.runInContext(registrySource(), bad);
  const badSeen = [];
  bad.seen = badSeen;
  bad.original = Error('boom');
  bad.window.renderLine = function () { throw bad.original; };
  vm.runInContext(`
    registerLineHook({ after(c){ c.error = Error('fake'); } });
    registerLineHook({ after(c){ seen.push(['B', c.error && c.error.message]); } });
  `, bad);
  let thrown = null;
  try { vm.runInContext('window.renderLine()', bad); } catch (e) { thrown = e; }
  assert.equal(thrown, bad.original, 'наружу уходит исходная ошибка отрисовщика');
  assert.equal(JSON.stringify(badSeen), JSON.stringify([['B', 'boom']]),
    'соседний after видит исходную ошибку, а не подменённую');
});

// ===== 5. Одна отрисовка = один вызов хука =====

test('повторная регистрация не удваивает вызовы хука', () => {
  const h = mountProduct();
  h.run('unregA()');
  h.run('unregA = registerLineHook({ before(){ probe.aBefore++; }, after(){ probe.aAfter++; } });');
  h.render();
  assert.equal(h.probe.aBefore, 1, 'хук вызван не один раз за отрисовку');
  assert.equal(h.probe.aAfter, 1, 'after вызван не один раз за отрисовку');
  h.render();
  assert.equal(h.probe.aBefore, 2, 'на второй отрисовке ровно один вызов');
  assert.equal(h.probe.bBefore, 2, 'B тоже ровно один раз за отрисовку');
});

test('сокращённая форма registerLineHook и пустой spec сохраняют API', () => {
  const ctx = makeContext();
  vm.runInContext(registrySource(), ctx);
  ctx.hits = 0;
  ctx.window.renderLine = function () {};
  vm.runInContext(`
    const off = registerLineHook('before', () => { hits++; });
    const none = registerLineHook({ nothing: true });
    window.renderLine();
    off();
    window.renderLine();
  `, ctx);
  assert.equal(ctx.hits, 1, 'форма (phase, fn) должна работать и сниматься');
  assert.equal(typeof vm.runInContext('none', ctx), 'function',
    'пустой spec возвращает безопасную функцию отписки');
});