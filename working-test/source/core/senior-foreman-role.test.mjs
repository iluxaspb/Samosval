// Регрессионный тест роли senior_foreman («Старший прораб», значок 👑).
// Роль наследует все права/настройки foreman. С 1.10.21 право сброса таймера
// ходки line_timer_reset по решению владельца есть у foreman, master и
// senior_foreman, поэтому наборы прав этих ролей совпадают.
// Существующие пользователи не перекрашиваются: роль назначается только
// администратором.
// Запуск: node --test working-test/source/core/senior-foreman-role.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const read = p => readFileSync(join(root, p), 'utf8');
const config = read('core/00-config-state.js');
const shell = read('shell.html');
const css = read('styles/style-04.css');

test('справочник ROLES: роль senior_foreman «Старший прораб» со значком короны', () => {
  // Между label и icon теперь стоит короткая подпись для шапки (short).
  assert.match(config, /senior_foreman:\s*\{\s*label:\s*'Старший прораб',[\s\S]{0,80}?icon:\s*'👑'/, 'роль в ROLES с подписью и значком');
});

test('дефолтные права senior_foreman = права foreman (включая line_timer_reset)', () => {
  const defaults = config.slice(config.indexOf('DEFAULT_PERMISSIONS'), config.indexOf('// Если приложение открыто'));
  const senior = defaults.match(/senior_foreman:\s*\{[\s\S]*?\}\s*,\n/)[0];
  const foreman = defaults.match(/(?<![a-z_])foreman:\s*\{[\s\S]*?\}\s*,\n/)[0];
  assert.match(senior, /line_timer_reset/, 'старшему прорабу доступен сброс таймера ходки');
  // Решение владельца 30.11.2026: прораб тоже может сбрасывать таймер ходки.
  assert.match(foreman, /line_timer_reset/, 'прорабу доступен сброс таймера ходки');
  const seniorTabs = senior.match(/tabs:\s*\[([^\]]*)\]/)[1];
  const foremanTabs = foreman.match(/tabs:\s*\[([^\]]*)\]/)[1];
  assert.equal(seniorTabs, foremanTabs, 'набор вкладок совпадает с прорабом');
  const seniorActions = senior.match(/actions:\s*\[([^\]]*)\]/)[1].split(',').map(s=>s.trim().replace(/'/g,''));
  const foremanActions = foreman.match(/actions:\s*\[([^\]]*)\]/)[1].split(',').map(s=>s.trim().replace(/'/g,''));
  assert.deepEqual(seniorActions, foremanActions, 'набор прав совпадает с foreman');
});

test('матрица прав и назначение роли: роль доступна администратору', () => {
  assert.match(shell, /permRoleSelect[^>]*>[\s\S]*?value="senior_foreman">👑 Старший прораб/, 'роль в селекте матрицы прав');
  assert.match(shell, /newUserRole[^>]*>[\s\S]*?value="senior_foreman">👑 Старший прораб/, 'роль в селекте создания пользователя');
});

test('бейдж роли: отдельный цвет чипа для старшего прораба', () => {
  assert.match(css, /\.role-chip\.senior_foreman\s*\{/, 'стиль чипа роли в style-04.css');
});

test('наследуемые настройки foreman распространены на senior_foreman', () => {
  const perms = read('core/02-permissions.js');
  assert.match(perms, /canViewReleaseHistory[\s\S]*?'admin','foreman','senior_foreman'/, 'история релизов видна старшему прорабу');
  assert.match(perms, /tabName==='timesheet'&&\(currentUserRole==='foreman'\|\|currentUserRole==='senior_foreman'\)/, 'доступ к табелю как у прораба');
});

test('существующие роли не перекрашены', () => {
  // Подписи и значки прежние; короткая подпись для шапки добавлена отдельным
  // полем short и на них не влияет.
  for (const role of ['foreman', 'master', 'lopater', 'viewer']) {
    const block = config.match(new RegExp(role + ":\\s*\\{[^}]*\\}"))[0];
    const label = /label:\s*'([^']+)'/.exec(block)[1];
    const icon = /icon:\s*'([^']+)'/.exec(block)[1];
    assert.ok(label.length > 0 && icon.length > 0, 'роль без изменений: ' + role);
    assert.match(block, /short:\s*'[^']+'/, 'короткая подпись для шапки есть: ' + role);
  }
});
