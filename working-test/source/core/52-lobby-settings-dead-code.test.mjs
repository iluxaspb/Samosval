// Аудит 106, пункт 40: в 52-lobby-settings.js нет доказанно неиспользуемых
// внутренних функций sectionById и roleById. Матрица и публичный API целы.
//
// Вызовы ищем отдельно от объявлений: `function name(` содержит `name(`,
// поэтому проверка вызова не должна совпадать с объявлением.
//
// Запуск: node --test working-test/source/core/52-lobby-settings-dead-code.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const source = readFileSync(here + '52-lobby-settings.js', 'utf8');

// Все вхождения `name(`, кроме объявления `function name(`.
function callSites(text, name) {
  const sites = [];
  const re = new RegExp('\\b' + name + '\\s*\\(', 'g');
  let match;
  while ((match = re.exec(text))) {
    const before = text.slice(Math.max(0, match.index - 40), match.index);
    if (/function\s+$/.test(before)) continue;
    sites.push(match.index);
  }
  return sites;
}

for (const name of ['sectionById', 'roleById']) {
  test('52-lobby-settings.js: мёртвая функция ' + name + ' удалена вместе с обращениями', () => {
    assert.doesNotMatch(source, new RegExp('function\\s+' + name + '\\s*\\('), 'нет объявления ' + name);
    assert.equal(callSites(source, name).length, 0, 'нет вызова ' + name);
  });
}

test('52-lobby-settings.js: каталоги разделов и ролей и сохранение целы', () => {
  assert.match(source, /SECTIONS\s*=/);
  assert.match(source, /ROLES\s*=/);
  assert.match(source, /saveLobbySections/);
  assert.match(source, /readLobbySectionsAdmin/);
});

test('52-lobby-settings.js: модуль загружается и публичный API цел', () => {
  const sandbox = { console, structuredClone };
  const context = vm.createContext(sandbox);
  const file = here + '52-lobby-settings.js';
  vm.runInContext(source, context, { filename: file });
  const api = sandbox.WorkingTestLobbySettings;
  assert.ok(api && typeof api === 'object');
  for (const key of ['createLobbySettings', 'defaultMatrix', 'mergeMatrix', 'changesText', 'isLocked', 'SECTIONS', 'ROLES']) {
    assert.ok(key in api, 'экспорт ' + key);
  }
  assert.equal(api.SECTIONS.length, 8);
  assert.equal(api.ROLES.length, 6);
});
