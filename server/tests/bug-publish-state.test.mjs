import test from 'node:test';
import assert from 'node:assert/strict';
import {publishState} from '../src/bug-store.mjs';

// Честное состояние выпуска (решение владельца 02.12.2026). Раньше админка
// писала «выпущена» сразу по нажатию кнопки, хотя публикации ещё не было:
// сервер только ставит отметку «выпуск запрошен». Карточка обязана показывать
// то, что происходит на самом деле.

test('без решения о выпуске состояние — none', () => {
  assert.deepEqual(publishState(null), {state: 'none', version: null, build: null, reason: null, at: null});
  assert.equal(publishState({type: 'bug.launch'}).state, 'none');
});

test('нажали «Выпустить», но публикация ещё не начиналась — requested', () => {
  const state = publishState({publish: {requested: true, done: false, at: '2026-12-02T00:39:32.896Z'}});
  assert.equal(state.state, 'requested');
  assert.equal(typeof state.at, 'number');
});

test('выпуск ждёт другую работу — waiting с номером виновника', () => {
  const state = publishState({publish: {requested: true, done: false, state: 'waiting', reason: '№2'}});
  assert.equal(state.state, 'waiting');
  assert.equal(state.reason, '№2');
});

test('выпуск идёт — building', () => {
  assert.equal(publishState({publish: {requested: true, done: false, state: 'building'}}).state, 'building');
});

test('публикация прошла — done с версией и сборкой', () => {
  const state = publishState({publish: {requested: true, done: true, version: '1.17.14', build: 'abc123'}});
  assert.equal(state.state, 'done');
  assert.equal(state.version, '1.17.14');
  assert.equal(state.build, 'abc123');
});

test('публикация упала — failed с причиной', () => {
  const state = publishState({publish: {requested: true, done: false, state: 'failed', reason: 'проверка красная'}});
  assert.equal(state.state, 'failed');
  assert.equal(state.reason, 'проверка красная');
});

test('неизвестное состояние не выдумывает «выпущено»', () => {
  const state = publishState({publish: {requested: true, done: false, state: 'невиданное'}});
  assert.equal(state.state, 'requested');
});
