// Регрессионный тест реестра хуков Линии (registerLineHook).
// Фичи больше не подменяют window.renderLine напрямую: они регистрируют
// before/after-хуки, а реестр вызывает их вокруг единственного базового
// отрисовщика (аудит 106, п.42). before и after одной регистрации делят
// общий ctx.
// Запуск: node --test working-test/source/core/line-hooks-registry.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const read = p => readFileSync(join(root, p), 'utf8');

// Реестр объявлен в 18-line-ui.js в общем скоупе модулей. Для стенда исполняем
// весь блок реестра: от списка хуков до раздела удержания линии (// === П4).
// Маркеры принадлежат продукту, поэтому срез не зависит от номера строки.
function registrySource() {
  const lineUi = read('core/18-line-ui.js');
  const start = lineUi.indexOf('const registeredLineHooks = [];');
  const end = lineUi.indexOf('  // === П4');
  assert.ok(start >= 0 && end > start, 'блок реестра хуков найден в 18-line-ui.js');
  return lineUi.slice(start, end) + '\nregisterLineHook';
}

test('фичи не подменяют window.renderLine напрямую', () => {
  for (const p of ['features/offline-feedback.js', 'features/line-motion-test.js', 'features/reset-hold.js']) {
    const text = read(p);
    assert.doesNotMatch(text, /window\.renderLine\s*=/, p + ' не должен присваивать window.renderLine');
    assert.match(text, /registerLineHook\(/, p + ' использует реестр хуков');
  }
});

test('анимационный модуль anim-speeds ставит отрисовщик через реестр', () => {
  // anim-speeds — единственный отрисовщик линии (свои тайминги и сортировка).
  // Он не оборачивает прежнюю версию, а отдаёт её реестру: иначе прямое
  // присваивание затирало хуки, зарегистрированные раньше него (reset-hold).
  const text = read('features/anim-speeds.js');
  assert.match(text, /setLineRenderer\(function\(\)\s*\{/, 'anim-speeds отдаёт отрисовщик реестру');
  assert.doesNotMatch(text, /window\.renderLine\s*=\s*/, 'прямого присваивания быть не должно');
});

test('реестр строит цепочку в порядке регистрации и делит ctx пары before/after', () => {
  const calls = [];
  let baseCalls = 0;
  function base() { baseCalls++; return 'result'; }
  const sandbox = {
    window: { renderLine: base },
    calls,
    console: { error() {} },
  };
  vm.createContext(sandbox);
  // Реестр объявлен внутри 18-line-ui.js как function declaration в общем
  // скоупе модулей; для теста выполняем его объявление в песочнице и
  // возвращаем ссылку на функцию напрямую (её замыкание держит массив).
  sandbox.registerLineHook = vm.runInContext(registrySource(), sandbox);
  const code = `
    const unreg1 = registerLineHook({
      before(ctx) { calls.push('b1'); ctx.shared = 'x'; },
      after(ctx) { calls.push('a1:' + ctx.shared + ':' + ctx.result + ':' + (ctx.error ? ctx.error.message : 'ok')); },
    });
    const unreg2 = registerLineHook({
      before() { calls.push('b2'); },
      after() { calls.push('a2'); },
    });
    window.renderLine();
    unreg2();
    window.renderLine();
    unreg1();
    window.renderLine();
  `;
  vm.runInContext(code, sandbox, { filename: 'line-hooks-sandbox.js' });
  // Порядок: before — от последней регистрации к первой, after — наоборот:
  // b2 → b1 → base → a1 → a2. Снятие любой регистрации выключает только её,
  // в том числе первую (qa42-hook-lifecycle: на BASE снятый первый хук
  // продолжал вызываться из замыкания более поздней обёртки).
  assert.deepEqual(calls, ['b2', 'b1', 'a1:x:result:ok', 'a2', 'b1', 'a1:x:result:ok']);
  assert.equal(baseCalls, 3, 'после unreg2 и unreg1 остаётся только базовый рендер');
});

test('ошибка базового рендера доходит до after-хука и пробрасывается дальше', () => {
  const seen = [];
  const sandbox = {
    window: { renderLine() { throw Error('boom'); } },
    seen,
    console: { error() {} },
  };
  vm.createContext(sandbox);
  sandbox.registerLineHook = vm.runInContext(registrySource(), sandbox);
  vm.runInContext(`
    registerLineHook({ after(ctx) { seen.push(ctx.error ? ctx.error.message : null); } });
    try { window.renderLine(); } catch (e) { seen.push('caught:' + e.message); }
  `, sandbox);
  assert.deepEqual(seen, ['boom', 'caught:boom'], 'after-хук видит ctx.error, ошибка пробрасывается');
});
