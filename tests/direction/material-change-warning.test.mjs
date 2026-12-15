import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// Модуль направления материала — обычный классический скрипт канала.
// Загружаем собранную копию в минимальное окружение без DOM: чистая функция
// предупреждения обязана работать без браузера.
const root = fileURLToPath(new URL('../..', import.meta.url));
// Каталог сборки берём из version.json: после пересборки номер build меняется.
const build = JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8')).build;
const source = readFileSync(path.join(root, 'working-test', 'build', build, 'direction-ui.js'), 'utf8');

// №41: очистка материала и разбор направления приходят из общего источника
// tabel-v2/material-rules.js. В странице он подключён тегом раньше модуля,
// поэтому в тесте кладём его в тот же fakeWindow до загрузки модуля.
const rulesSource = readFileSync(
  path.join(root, 'working-test', 'tabel-v2', 'material-rules.js'), 'utf8');

function loadModule() {
  const fakeWindow = {};
  const rulesModule = {exports: {}};
  new Function('window', 'module', 'exports', rulesSource)(fakeWindow, rulesModule, rulesModule.exports);
  const module = {exports: {}};
  const factory = new Function('window', 'document', 'module', 'exports', source);
  factory(fakeWindow, undefined, module, module.exports);
  return {api: module.exports, window: fakeWindow};
}

const {api, window: fakeWindow} = loadModule();

test('materialChangeWarning экспортируется в module.exports и в window', () => {
  assert.equal(typeof api.materialChangeWarning, 'function');
  assert.equal(fakeWindow.materialChangeWarning, api.materialChangeWarning);
});

test('пустой список рейсов — предупреждения нет', () => {
  assert.equal(api.materialChangeWarning({trips: [], fromMaterial: 'Гранулят', toMaterial: 'Обочина'}), null);
  assert.equal(api.materialChangeWarning({}), null);
  assert.equal(api.materialChangeWarning(null), null);
});

test('два рейса: нумерация и порядок по времени, время ЧЧ:ММ, обе строки изменения', () => {
  const warning = api.materialChangeWarning({
    trips: [
      {tripNo: 2, timestamp: 2000, time: '10:25', material: 'Гранулят', directionLabel: 'Восток'},
      {tripNo: 1, timestamp: 1000, time: '09:40', material: 'Гранулят', directionLabel: 'Восток'}
    ],
    fromMaterial: 'Гранулят',
    toMaterial: 'Обочина',
    fromDirectionLabel: 'Восток',
    toDirectionLabel: 'Восток',
    materialDefault: 'Пушкин АБЗ-1'
  });
  assert.ok(warning, 'предупреждение построено');
  assert.equal(warning.title, 'Изменить уже сделанные рейсы?');
  assert.match(warning.html, /1-й рейс · 09:40 · Гранулят · Восток/);
  assert.match(warning.html, /2-й рейс · 10:25 · Гранулят · Восток/);
  assert.ok(warning.html.indexOf('1-й рейс · 09:40') < warning.html.indexOf('2-й рейс · 10:25'),
    'рейсы идут по времени, а не по порядку в массиве');
  // Показываются обе строки, даже если направление не меняется.
  assert.match(warning.html, /Материал: <b>Гранулят<\/b> → <b>Обочина<\/b>/);
  assert.match(warning.html, /Направление: <b>Восток<\/b> → <b>Восток<\/b>/);
  // Обязательный вопрос владельца: «Вы точно уверены?».
  assert.match(warning.html, /Вы точно уверены/);
});

test('материал по умолчанию подставляется в рейс и строку изменения', () => {
  const warning = api.materialChangeWarning({
    trips: [{time: '11:05', material: '', directionLabel: 'По месту'}],
    fromMaterial: '',
    toMaterial: 'Обочина',
    fromDirectionLabel: 'По месту',
    toDirectionLabel: 'По месту',
    materialDefault: 'Гранулят'
  });
  assert.match(warning.html, /1-й рейс · 11:05 · Гранулят · По месту/);
  assert.match(warning.html, /Материал: <b>Гранулят<\/b> → <b>Обочина<\/b>/);
});

test('html экранируется: материал и направление не ломают разметку', () => {
  const warning = api.materialChangeWarning({
    trips: [{time: '09:40', material: '<Гранулят>', directionLabel: 'A&B'}],
    fromMaterial: '<Гранулят>',
    toMaterial: 'Обочина & щебень',
    fromDirectionLabel: 'A&B',
    toDirectionLabel: '<Восток>'
  });
  assert.ok(!warning.html.includes('<Гранулят>'), 'сырые угловые скобки не попадают в html');
  assert.match(warning.html, /&lt;Гранулят&gt;/);
  assert.match(warning.html, /A&amp;B/);
  assert.match(warning.html, /Обочина &amp; щебень/);
  assert.match(warning.html, /&lt;Восток&gt;/);
});
