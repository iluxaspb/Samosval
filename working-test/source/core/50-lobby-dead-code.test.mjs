// Аудит 106, пункт 40: в 50-lobby.js нет доказанно неиспользуемых внутренних
// функций requestRow, headerIcon и showReturn. Живой одноимённый requestRow
// живёт в 51-online.js — его не путаем с удалённым.
//
// Вызовы ищем отдельно от объявлений: строка `function name(` сама содержит
// `name(`, поэтому простое /name\(/ совпало бы с объявлением и не заметило
// пропавший вызов.
//
// Запуск: node --test working-test/source/core/50-lobby-dead-code.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const lobby = readFileSync(here + '50-lobby.js', 'utf8');
const online = readFileSync(here + '51-online.js', 'utf8');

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

for (const name of ['requestRow', 'headerIcon', 'showReturn']) {
  test('50-lobby.js: мёртвая функция ' + name + ' удалена вместе с обращениями', () => {
    assert.doesNotMatch(lobby, new RegExp('function\\s+' + name + '\\s*\\('), 'нет объявления ' + name);
    assert.equal(callSites(lobby, name).length, 0, 'нет вызова ' + name);
  });
}

test('50-lobby.js: живой возврат в лобби и шапка на месте', () => {
  assert.match(lobby, /function renderReturnButton\s*\(/);
  assert.ok(callSites(lobby, 'renderReturnButton').length >= 1,
    'renderReturnButton действительно вызывается, а не только объявлена');
  assert.match(lobby, /returnMount/);
  assert.match(lobby, /headerMount/);
});

test('51-online.js: живой requestRow не тронут и вызывается', () => {
  assert.match(online, /function requestRow\s*\(/);
  assert.equal(callSites(online, 'requestRow').length, 1,
    'requestRow в 51-online.js вызывается ровно один раз');
});

test('50-lobby.js: модуль загружается и публичный API цел', () => {
  const sandbox = { console, structuredClone };
  const context = vm.createContext(sandbox);
  const file = here + '50-lobby.js';
  vm.runInContext(lobby, context, { filename: file });
  const api = sandbox.WorkingTestLobby;
  assert.ok(api && typeof api === 'object');
  for (const key of ['createLobby', 'createOwnerTransfer', 'buttonFor', 'joinStateOf', 'canDecideRequest', 'JOIN_STATES', 'BUTTONS']) {
    assert.ok(key in api, 'экспорт ' + key);
  }
});
