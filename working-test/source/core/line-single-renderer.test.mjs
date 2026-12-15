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

// ===== 4.2. Ранний вызов до готовности отрисовщика (раунд 2/5) =====
//
// renderLine зовут голым именем из 04-subscriptions.js (scheduleRenderLine) и
// из 19-navigation.js, и это может случиться раньше первого хука и раньше
// загрузки anim-speeds (modules.json: reset-hold → anim-speeds → direction-ui →
// offline-feedback). После удаления мёртвой функции ядра (п.42) вызов до
// регистрации падал ReferenceError, а вызов после регистрации без отрисовщика
// молча терялся (qa42-early-probe: H0 ошибка, H1 запрос не доехал до данных).
// Контракт: функция доступна с загрузки ядра, ранний запрос запоминается и при
// установке отрисовщика выполняется ровно одно обновление на уже свежих данных.

function bareRegistry() {
  const ctx = makeContext();
  vm.runInContext(registrySource(), ctx, { filename: '18-line-ui.registry.js' });
  return ctx;
}

test('ранний вызов до первого хука: голое имя и window.renderLine существуют', () => {
  const ctx = bareRegistry();
  assert.equal(vm.runInContext('typeof renderLine', ctx), 'function',
    'голое имя renderLine обязано существовать с загрузки ядра');
  assert.equal(vm.runInContext('typeof window.renderLine', ctx), 'function',
    'window.renderLine обязан существовать с загрузки ядра');
  // Молча без цели: запрос запоминается, исключения нет — ни у голого имени,
  // ни у window.
  vm.runInContext('state.logs = [{ id: "l1" }];', ctx);
  assert.doesNotThrow(() => vm.runInContext('renderLine()', ctx),
    'ранний вызов голым именем без отрисовщика не должен бросать');
  assert.doesNotThrow(() => vm.runInContext('window.renderLine()', ctx),
    'ранний вызов через window без отрисовщика не должен бросать');
});

test('ранние запросы без цели сводятся к одному обновлению на свежих данных', () => {
  const ctx = bareRegistry();
  // Отрисовщик определяется внутри контекста: его данные — state контекста.
  vm.runInContext(`
    __probe = { draws: 0, seen: null };
    window.liveRenderer = function () {
      __probe.draws++;
      __probe.seen = state.logs[0] && state.logs[0].id;
      return 'live-result';
    };
    state.logs = [{ id: 'ранние' }];
    renderLine();
    state.logs = [{ id: 'поздние' }];
    window.renderLine();
    // Данные меняются ЕЩЁ РАЗ после последнего раннего вызова, до готовности:
    // фактическое обновление обязано взять именно их, а не снимок запроса.
    state.logs = [{ id: 'финальные' }];
  `, ctx);
  assert.equal(ctx.__probe.draws, 0, 'до готовности фактической отрисовки нет');
  vm.runInContext('setLineRenderer(liveRenderer);', ctx);
  assert.equal(ctx.__probe.draws, 1, 'ранние запросы выполняются одним фактическим обновлением');
  assert.equal(ctx.__probe.seen, 'финальные', 'обновление читает актуальные данные после последнего раннего вызова');
  // Обычный вызов после готовности работает по одному разу и возвращает итог.
  assert.equal(vm.runInContext('window.renderLine()', ctx), 'live-result');
  assert.equal(ctx.__probe.draws, 2, 'после готовности каждый вызов — одна отрисовка');
});

test('обычный запуск без раннего запроса не делает лишней отрисовки', () => {
  const ctx = bareRegistry();
  vm.runInContext(`
    __probe = { draws: 0 };
    registerLineHook({ after() { } });
    setLineRenderer(function () { __probe.draws++; return 'ok'; });
  `, ctx);
  assert.equal(ctx.__probe.draws, 0, 'установка отрисовщика сама по себе не рисует');
});

test('ранний запрос после регистрации хука: один вызов и один хуковый цикл', () => {
  const ctx = bareRegistry();
  vm.runInContext(`
    __probe = { draws: 0, before: 0, after: 0 };
    registerLineHook({ before() { __probe.before++; }, after() { __probe.after++; } });
    renderLine();
    window.renderLine();
  `, ctx);
  assert.equal(ctx.__probe.draws, 0, 'до готовности отрисовки нет');
  assert.equal(ctx.__probe.before, 0, 'before не гоняется вхолостую до готовности');
  assert.equal(ctx.__probe.after, 0, 'after не гоняется вхолостую до готовности');
  vm.runInContext('setLineRenderer(function () { __probe.draws++; return "ok"; });', ctx);
  assert.equal(ctx.__probe.draws, 1, 'одно фактическое обновление');
  assert.equal(ctx.__probe.before, 1, 'before ровно один раз — при фактической отрисовке');
  assert.equal(ctx.__probe.after, 1, 'after ровно один раз — при фактической отрисовке');
});

test('отложенный запрос не ломает загрузку при ошибке отрисовщика', () => {
  const ctx = bareRegistry();
  vm.runInContext(`
    window.badRenderer = function () { throw Error('boom'); };
    renderLine();
  `, ctx);
  assert.doesNotThrow(() => vm.runInContext('setLineRenderer(badRenderer);', ctx),
    'ошибка отложенной отрисовки не должна валить установку отрисовщика');
  // Обычный вызов после готовности по-прежнему пробрасывает ошибку.
  let thrown = null;
  try { vm.runInContext('window.renderLine()', ctx); } catch (e) { thrown = e; }
  assert.equal(thrown && thrown.message, 'boom', 'обычный вызов пробрасывает ошибку отрисовщика');
});

test('обёртка direction-ui поверх отрисовщика не затирается поздней регистрацией', () => {
  const ctx = bareRegistry();
  vm.runInContext(`
    __probe = { draws: 0, wrapped: 0 };
    // Фактический порядок modules.json (block/строки 161/171/240): anim-speeds
    // отдаёт отрисовщик реестру, ПОСЛЕ него direction-ui оборачивает
    // window.renderLine, ещё позже регистрируются хуки (offline-feedback).
    setLineRenderer(function () { __probe.draws++; return 'ok'; });
    const inner = window.renderLine;
    window.renderLine = function wrappedByDirection() {
      __probe.wrapped++; return inner.apply(this, arguments);
    };
    window.renderLine.__directionWrapped = true;
    registerLineHook({ after() { } });
  `, ctx);
  assert.equal(vm.runInContext('window.renderLine.__directionWrapped', ctx), true,
    'поздняя регистрация хука не должна снимать обёртку direction-ui');
  vm.runInContext('window.renderLine();', ctx);
  assert.equal(ctx.__probe.wrapped, 1, 'обёртка вызвана один раз');
  assert.equal(ctx.__probe.draws, 1, 'отрисовщик вызван один раз, без рекурсии');
});

test('ранний запрос доезжает до реального отрисовщика и оформляет первую карточку', () => {
  const ctx = bareRegistry();
  // Функции оформления карточки: те же заглушки, что в стенде 39-line-calm.
  Object.assign(ctx, {
    getActiveLineIds: () => ['t1'],
    getLogs: () => [{ truckId: 't1', volume: 5, timestamp: 1700000000000 }],
    findTruck: id => ({ id: 't1', brand: 'Тест', number: 'А123ВС77', isGAI: false }),
    renderRussianPlate: s => String(s), svgTtnIcon: () => '<svg></svg>',
    svgNoReturnIcon: () => '<svg></svg>', formatReis: n => String(n),
    formatLoadAge: () => 'только что', formatTimeAgo: () => 'только что',
    offlinePendingForTruck: () => null, truckPhoneIcon: () => '',
  });
  // Ранний запрос до готовности: отрисовщика ещё нет, запрос запоминается.
  vm.runInContext('renderLine();', ctx);
  // Готовность = загрузка anim-speeds: его модуль сам вызывает setLineRenderer.
  vm.runInContext(RENDERER, ctx, { filename: 'anim-speeds.renderLine.js' });
  const html = vm.runInContext('document.getElementById("trucksLineList").innerHTML', ctx);
  assert.match(html, /class="truck-card/, 'раннее обновление собирает настоящую карточку');
  assert.match(html, /data-truck-id="t1"/);
  assert.match(html, /А123ВС77/, 'первая карточка содержит номер машины');
});

test('уже существующая функция становится базой и не теряется', () => {
  // В продукте 18-line-ui.js идёт первым, поэтому голое имя создаёт ядро, а
  // чужую функцию (например, назначенную напрямую) захватывает регистрация
  // хука: она же и ставит диспетчер.
  const ctx = bareRegistry();
  let baseCalls = 0;
  ctx.window.renderLine = function existingRenderer() { baseCalls++; return 'base-result'; };
  vm.runInContext('registerLineHook({ after() { } });', ctx);
  assert.equal(vm.runInContext('window.renderLine()', ctx), 'base-result',
    'диспетчер зовёт уже существующую функцию как базу');
  assert.equal(baseCalls, 1);
  assert.equal(vm.runInContext('renderLine()', ctx), 'base-result',
    'голое имя ведёт к тому же диспетчеру');
  assert.equal(baseCalls, 2);
  vm.runInContext('setLineRenderer(function () { return "new-result"; });', ctx);
  assert.equal(vm.runInContext('window.renderLine()', ctx), 'new-result');
  assert.equal(baseCalls, 2, 'после setLineRenderer старая база больше не вызывается');
});

test('две обёртки подряд не дают цикл, а ранний запрос не теряется', () => {
  // Фича может обернуть уже установленный диспетчер: window.renderLine =
  // (...args) => prev(...args), где prev — диспетчер. Две такие обёртки подряд
  // дали бы диспетчер → обёртка → диспетчер → … Повторный вход обрывается, и
  // отложенный ранний запрос при этом обязан сохраниться.
  const ctx = bareRegistry();
  ctx.__probe = { draws: 0 };
  vm.runInContext(`
    renderLine();                       // ранний запрос до готовности
    let prev = window.renderLine;
    window.renderLine = (...args) => prev(...args);
    registerLineHook({ after() { } });
    prev = window.renderLine;
    window.renderLine = (...args) => prev(...args);
    registerLineHook({ after() { } });
    renderLine();                       // вложенный вызов не должен зациклиться
    window.renderLine();
  `, ctx);
  assert.equal(ctx.__probe.draws, 0, 'до отрисовщика фактической отрисовки нет');
  assert.equal(vm.runInContext('lineRenderPending', ctx), true,
    'ранний запрос не потерян вложенными вызовами');
  vm.runInContext('setLineRenderer(function () { __probe.draws++; return "ok"; });', ctx);
  assert.equal(ctx.__probe.draws, 1, 'отложенный запрос выполняется ровно один раз');
  assert.equal(vm.runInContext('window.renderLine()', ctx), 'ok',
    'после установки отрисовщика диспетчер снова точка входа');
  assert.equal(ctx.__probe.draws, 2, 'каждый вызов — одна отрисовка');
});

test('direction-ui оформляет уже построенную карточку сразу при установке обёртки', () => {
  // Ранний запрос: карточка строится при установке отрисовщика в anim-speeds,
  // то есть ДО загрузки direction-ui. installWrappers обязан оформить её
  // сразу, не ожидая следующего события: без второй отрисовки и таймера.
  const ctx = bareRegistry();
  Object.assign(ctx, {
    getActiveLineIds: () => ['t1'],
    getLogs: () => [{ truckId: 't1', volume: 5, timestamp: 1700000000000 }],
    findTruck: id => ({ id: 't1', brand: 'Тест', number: 'А123ВС77', isGAI: false }),
    renderRussianPlate: s => String(s), svgTtnIcon: () => '<svg></svg>',
    svgNoReturnIcon: () => '<svg></svg>', formatReis: n => String(n),
    formatLoadAge: () => 'только что', formatTimeAgo: () => 'только что',
    offlinePendingForTruck: () => null, truckPhoneIcon: () => '',
  });
  vm.runInContext('renderLine();', ctx);
  vm.runInContext(RENDERER, ctx, { filename: 'anim-speeds.renderLine.js' });
  const cards = () => (vm.runInContext('document.getElementById("trucksLineList").innerHTML', ctx)
    .match(/class="truck-card/g) || []).length;
  assert.equal(cards(), 1, 'ранний запрос построил карточку до direction-ui');

  const dui = read('features/direction-ui.js');
  const wrap = /if \(typeof win\.renderLine === 'function' && !win\.renderLine\.__directionWrapped\) \{([\s\S]*?)\n    \}/.exec(dui);
  assert.ok(wrap, 'код установки обёртки renderLine в direction-ui не найден');
  // Выполняем настоящий код установки из direction-ui, подменив только
  // оформление карточки счётчиком: важно, что оно вызывается при установке.
  const decorated = [];
  const install = new Function('win', 'decorateCards', 'console', wrap[1]);
  install(ctx.window, () => decorated.push(cards()), { warn() {} });
  assert.deepEqual(decorated, [1], 'уже построенная карточка оформляется сразу при установке');
  assert.equal(vm.runInContext('window.renderLine.__directionWrapped === true', ctx), true,
    'обёртка direction-ui стоит поверх диспетчера');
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