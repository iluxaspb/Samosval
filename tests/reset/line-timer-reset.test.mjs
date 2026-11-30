import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// Сброс таймера ходки — право line_timer_reset вместо роли администратора
// (решение владельца 30.11.2026: мастер, прораб и старший прораб; отозвать
// можно в матрице прав). Проверяем собранный комплект рабочей линии.
const root = fileURLToPath(new URL('../..', import.meta.url));
const build = JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8')).build;
const dir = path.join(root, 'working-test', 'build', build);
const core = readFileSync(path.join(dir, 'core.js'), 'utf8');
const resetHold = readFileSync(path.join(dir, 'reset-hold.js'), 'utf8');

test('право line_timer_reset есть в списке действий и с понятной подписью', () => {
  assert.ok(core.includes("'line_timer_reset'"), 'право в ALL_ACTIONS');
  assert.ok(
    core.includes("line_timer_reset: 'Сброс таймера ходки (долгое удержание кнопки «Ходка»)'"),
    'понятная русская подпись в матрице прав'
  );
});

test('право включено мастеру, прорабу и старшему прорабу', () => {
  for (const role of ['senior_foreman', 'foreman', 'master']) {
    const re = new RegExp(role + ":\\s*\\{[^}]*actions:\\s*\\[[^\\]]*'line_timer_reset'");
    assert.ok(re.test(core), `роль ${role} получает line_timer_reset`);
  }
  for (const role of ['lopater', 'viewer']) {
    const re = new RegExp(role + ":\\s*\\{[^}]*actions:\\s*\\[[^\\]]*'line_timer_reset'");
    assert.ok(!re.test(core), `роль ${role} НЕ получает line_timer_reset`);
  }
});

test('сброс проверяет право, а не роль администратора', () => {
  assert.ok(
    resetHold.includes("hasPermission('line_timer_reset')"),
    'reset-hold.js проверяет право'
  );
  assert.ok(
    !/canAdmin\(\)\s*\)?\s*\{?\s*(showError|return)/.test(resetHold),
    'жёсткой проверки canAdmin в reset-hold.js нет'
  );
  assert.ok(
    core.includes("type==='reset'&&!(typeof hasPermission==='function'&&hasPermission('line_timer_reset'))"),
    'очередь офлайн-повтора тоже проверяет право'
  );
});

test('право сброса в понятной группе матрицы прав', () => {
  assert.ok(
    core.includes("['Работа самосвалов',['action_arrive','action_load','action_ttn','action_no_return','line_timer_reset']]"),
    'право в разделе «Работа самосвалов»'
  );
});

test('подпись настройки удержания по-русски и понятна', () => {
  assert.ok(resetHold.includes('Удержание «Сброс таймера ходки» (сек)'), 'заголовок настройки');
  assert.ok(
    resetHold.includes('Долгое удержание кнопки «Ходка»'),
    'пояснение к настройке'
  );
});
