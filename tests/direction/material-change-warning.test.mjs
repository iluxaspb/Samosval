import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// Предупреждение о смене материала/направления у уже сделанных рейсов
// (решение владельца 30.11.2026). Модуль — классический скрипт канала,
// грузим его в минимальное окружение без DOM: чистые функции обязаны работать.
const root = fileURLToPath(new URL('../..', import.meta.url));
const build = JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8')).build;
const source = readFileSync(path.join(root, 'working-test', 'build', build, 'direction-ui.js'), 'utf8');

function loadModule() {
  const fakeWindow = {};
  const module = {exports: {}};
  const factory = new Function('window', 'document', 'module', 'exports', source);
  factory(fakeWindow, undefined, module, module.exports);
  return {api: module.exports, window: fakeWindow};
}

const {api} = loadModule();

function hhmm(timestamp) {
  const d = new Date(timestamp);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

test('предупреждение экспортировано и без рейсов не показывается', () => {
  assert.equal(typeof api.materialChangeWarning, 'function');
  assert.equal(api.materialChangeWarning({trips: []}), null);
  assert.equal(api.materialChangeWarning({}), null);
  assert.equal(api.materialChangeWarning(null), null);
});

test('два рейса: нумерация по времени, время ЧЧ:ММ, материал и направление', () => {
  const t1 = new Date(2026, 10, 30, 9, 40, 0).getTime();
  const t2 = new Date(2026, 10, 30, 10, 25, 0).getTime();
  const warning = api.materialChangeWarning({
    trips: [
      {tripNo: 1, timestamp: t1, material: 'Гранулят', directionLabel: 'Восток'},
      {tripNo: 2, timestamp: t2, material: 'Гранулят', directionLabel: 'Восток'}
    ],
    fromMaterial: 'Гранулят',
    toMaterial: 'Обочина',
    fromDirectionLabel: 'Восток',
    toDirectionLabel: 'Восток',
    materialDefault: 'Гранулят'
  });

  assert.ok(warning);
  assert.equal(warning.title, 'Изменить уже сделанные рейсы?');

  // Список рейсов по порядку с номерами и временем.
  const first = `1-й рейс · ${hhmm(t1)} · Гранулят · Восток`;
  const second = `2-й рейс · ${hhmm(t2)} · Гранулят · Восток`;
  assert.ok(warning.html.includes(first), 'первый рейс в списке');
  assert.ok(warning.html.includes(second), 'второй рейс в списке');
  assert.ok(warning.html.indexOf(first) < warning.html.indexOf(second), 'рейсы по порядку');

  // Всегда и материал, и направление — даже если направление не меняется.
  assert.ok(warning.html.includes('Материал: <b>Гранулят</b> → <b>Обочина</b>'), 'строка материала');
  assert.ok(warning.html.includes('Направление: <b>Восток</b> → <b>Восток</b>'), 'строка направления');
  assert.ok(warning.html.includes('Вы точно уверены'), 'вопрос владельца');
});

test('пустые значения показываются как «по умолчанию»', () => {
  const warning = api.materialChangeWarning({
    trips: [{tripNo: 1, timestamp: Date.now(), material: '', directionLabel: ''}],
    fromMaterial: '',
    toMaterial: '',
    fromDirectionLabel: '',
    toDirectionLabel: ''
  });
  assert.ok(warning);
  assert.ok(warning.html.includes('Материал: <b>по умолчанию</b> → <b>по умолчанию</b>'));
  assert.ok(warning.html.includes('Направление: <b>По умолчанию</b> → <b>По умолчанию</b>'));
});

test('опасные символы экранируются', () => {
  const warning = api.materialChangeWarning({
    trips: [{tripNo: 1, timestamp: Date.now(), material: '<script>x</script>', directionLabel: 'Восток'}],
    fromMaterial: '<img src=x>',
    toMaterial: 'Обочина',
    fromDirectionLabel: 'Восток',
    toDirectionLabel: 'Восток'
  });
  assert.ok(warning);
  assert.ok(!warning.html.includes('<script>x</script>'), 'тег скрипта не проходит');
  assert.ok(!warning.html.includes('<img src=x>'), 'тег картинки не проходит');
  assert.ok(warning.html.includes('&lt;script&gt;'), 'материал рейса экранирован');
});

test('plainText: текстовая версия без HTML-тегов', () => {
  const warning = api.materialChangeWarning({
    trips: [{tripNo: 1, timestamp: Date.now(), material: 'Гранулят', directionLabel: 'Восток'}],
    fromMaterial: 'Гранулят',
    toMaterial: 'Обочина',
    fromDirectionLabel: 'Восток',
    toDirectionLabel: 'Восток'
  });
  assert.ok(warning);
  assert.equal(typeof warning.text, 'string');
  assert.ok(!warning.text.includes('<'), 'в текстовой версии нет тегов');
  assert.ok(warning.text.includes('Материал: Гранулят → Обочина'));
});
