import assert from 'node:assert/strict';
import test from 'node:test';

import {STAGES, stageFromTool, detectStage, publishEvent} from './bug-stages.mjs';

// Полоска шагов в карточке жалобы: порядок и подписи видит владелец, поэтому
// проверяем их как договор, а не как деталь реализации.
test('шаги идут в порядке прохождения и подписаны по-русски', () => {
  assert.deepEqual(STAGES.map(stage => stage.key),
    ['explore', 'edit', 'tests', 'build', 'verify', 'publish']);
  assert.deepEqual(STAGES.map(stage => stage.label),
    ['разбор', 'правка', 'тесты', 'сборка', 'проверка', 'публикация']);
});

const shell = command => ({type: 'tool', name: 'shell', state: {input: {command}}});

test('shell с node --test — это шаг «тесты»', () => {
  assert.equal(stageFromTool(shell('node --test tests/tabel-v2/*.test.mjs')), 'tests');
});

test('shell с build-working-test.py — «сборка», с verify-working-test.py — «проверка»', () => {
  assert.equal(stageFromTool(shell('python3 tools/build-working-test.py')), 'build');
  assert.equal(stageFromTool(shell('python3 tools/verify-working-test.py')), 'verify');
});

// Сборка сама гоняет тесты, поэтому порядок проверок важен: иначе команда
// сборки показывала бы шаг «тесты» и полоска застревала бы на нём.
test('команда с build-working-test.py и --test даёт «сборку», а не «тесты»', () => {
  assert.equal(stageFromTool(shell('python3 tools/build-working-test.py && node --test tests/*.mjs')), 'build');
});

test('shell с git commit — «публикация»', () => {
  assert.equal(stageFromTool(shell('git commit -m "правка"')), 'publish');
  assert.equal(stageFromTool(shell('git push origin feature/x')), 'publish');
});

// Обычные команды (дата, ls) шаг не двигают: иначе полоска дёргалась бы на
// каждой служебной команде агента.
test('служебная команда шаг не двигает', () => {
  assert.equal(stageFromTool(shell('date +%H:%M')), null);
});

test('edit/write — «правка», read/grep — «разбор»', () => {
  assert.equal(stageFromTool({type: 'tool', name: 'edit', state: {input: {filePath: 'a.js'}}}), 'edit');
  assert.equal(stageFromTool({type: 'tool', name: 'write', state: {input: {}}}), 'edit');
  assert.equal(stageFromTool({type: 'tool', name: 'grep', state: {input: {pattern: 'x'}}}), 'explore');
  assert.equal(stageFromTool({type: 'tool', name: 'read', state: {input: {filePath: 'a.js'}}}), 'explore');
});

test('неизвестный инструмент шаг не двигает', () => {
  assert.equal(stageFromTool({type: 'tool', name: 'todowrite', state: {input: {}}}), null);
});

test('шаг только вперёд: правка после проверки не откатывает полоску', () => {
  const messages = [{content: [
    shell('python3 tools/verify-working-test.py'),
    {type: 'tool', name: 'edit', state: {input: {}}},
  ]}];
  assert.equal(detectStage(messages, 'verify'), 'verify');
});

test('без инструментов шаг остаётся прежним', () => {
  assert.equal(detectStage([{content: [{type: 'text', text: 'думаю'}]}], 'edit'), 'edit');
  assert.equal(detectStage([], 'tests'), 'tests');
});

test('с нуля находится последний по порядку шаг', () => {
  const messages = [
    {content: [{type: 'tool', name: 'read', state: {input: {}}}]},
    {content: [shell('node --test tests/*.mjs')]},
  ];
  assert.equal(detectStage(messages, null), 'tests');
  assert.equal(detectStage([{content: [{type: 'tool', name: 'edit', state: {input: {}}}]}], undefined), 'edit');
});

test('событие выпуска: успех несёт версию и сборку, сбой — причину', () => {
  const ok = publishEvent({number: 4}, 'released', {version: '1.17.14', build: 'abc123'});
  assert.equal(ok.kind, 'released');
  assert.equal(ok.title, 'Выпущено: №4');
  assert.equal(ok.detail, '1.17.14 · сборка abc123');
  const bad = publishEvent({number: 4}, 'release_failed', {reason: 'проверка красная'});
  assert.equal(bad.title, 'Выпуск не удался: №4');
  assert.equal(bad.detail, 'проверка красная');
});

test('событие выпуска: без версии и сборки остаются прочерки, без причины — честный текст', () => {
  assert.equal(publishEvent({number: 4}, 'released', {}).detail, '— · сборка —');
  assert.equal(publishEvent({number: 4}, 'release_failed', {}).detail, 'причина неизвестна');
  assert.equal(publishEvent({number: 4}, 'failed', {}).detail, 'причина неизвестна');
});

test('событие шага подписывает шаг по-русски', () => {
  const event = publishEvent({number: 4}, 'stage', {stage: 'tests'});
  assert.equal(event.title, 'Шаг: тесты');
  assert.equal(event.detail, null);
});

test('события работы называют номер жалобы', () => {
  assert.equal(publishEvent({number: 4}, 'launch', {detail: 'правка'}).title, 'Взял в работу №4');
  assert.equal(publishEvent({number: 4}, 'launch', {detail: 'правка'}).detail, 'правка');
  assert.equal(publishEvent({number: 4}, 'analyze', {}).title, 'Разбираю жалобу №4');
  assert.equal(publishEvent({number: 4}, 'analysis', {summary: 'причина в правах'}).title, 'Разбор готов: №4');
  assert.equal(publishEvent({number: 4}, 'analysis', {summary: 'причина в правах'}).detail, 'причина в правах');
  assert.equal(publishEvent({number: 4}, 'ready', {}).title, 'Готово, ждёт решения: №4');
  assert.equal(publishEvent({number: 4}, 'release_building', {}).title, 'Собираю выпуск: №4');
  assert.equal(publishEvent({number: 4}, 'release_waiting', {reason: 'идёт работа по №2'}).title, 'Выпуск ждёт: №4');
  assert.equal(publishEvent({number: 4}, 'release_waiting', {}).detail, null);
});

// Неизвестный вид события — не повод падать: служба продолжает работу, а
// вызывающий сам решает, писать ли событие.
test('неизвестный вид события не придумывает текст', () => {
  const event = publishEvent({number: 4}, 'что-то', {});
  assert.equal(event.kind, 'что-то');
  assert.equal(event.title, null);
  assert.equal(event.detail, null);
});
