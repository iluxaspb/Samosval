import test from 'node:test';
import assert from 'node:assert/strict';

import {packTask, packTitle, finishPlan} from './bug-pack.mjs';

// Юнит-проверки ручного запуска пачки (решение владельца 04.12.2026).
// Сессии, база и сеть не нужны: проверяются только тексты и правила итога.

const report = (number, message, extra = {}) => ({
  number,
  category: 'bug',
  screen_title: 'Линия',
  author_name: 'Иван',
  author_role: 'worker',
  version: '1.17.49',
  build: 'ad95c09bf588a6a0',
  message,
  expected: '',
  notes: [],
  diagnosis: {},
  tech: {},
  ...extra,
});

test('packTask: все жалобы пачки — одна задача в одном задании', () => {
  const text = packTask([report(4, 'Строка закрывает кнопки'), report(5, 'Не сохраняется смена')], {release: false});
  assert.match(text, /пачку жалоб/i);
  assert.match(text, /В работе 2 — это одна задача/);
  assert.match(text, /Жалоба №4/);
  assert.match(text, /Жалоба №5/);
  assert.match(text, /Строка закрывает кнопки/);
  assert.match(text, /Не сохраняется смена/);
  assert.match(text, /Это одна задача: исправь всё перечисленное/);
});

test('packTask: без галочки публикация прямо запрещена', () => {
  const text = packTask([report(4, 'x')], {release: false});
  assert.match(text, /Публикацию в тестовый канал не выполняй/);
  assert.doesNotMatch(text, /Владелец разрешил сразу выпустить/);
  assert.match(text, /"published":false/);
});

test('packTask: с галочкой — выпуск тестовой версии и подтверждение published:true', () => {
  const text = packTask([report(4, 'x')], {release: true});
  assert.match(text, /Владелец разрешил сразу выпустить исправления в тестовую версию/);
  assert.match(text, /Рабочую \(production\) версию и рабочую базу не трогай/);
  assert.match(text, /Подтверди published:true только если публикация действительно прошла/);
  assert.doesNotMatch(text, /Публикацию в тестовый канал не выполняй/);
  // Пример блока остаётся published:false: true агент ставит только сам,
  // когда публикация действительно прошла.
  assert.match(text, /"published":false/);
});

test('packTask: агент не задаёт вопросов человеку', () => {
  const text = packTask([report(4, 'x')], {release: true});
  assert.match(text, /никогда не задавай вопросов/i);
  assert.match(text, /НУЖНО РЕШЕНИЕ ВЛАДЕЛЬЦА/);
});

test('packTitle: число жалоб и время в подписи', () => {
  const at = new Date('2026-12-04T04:30:00.000Z');
  const title = packTitle(3, at);
  assert.match(title, /^Пачка жалоб: 3 — \d{2}:\d{2}$/);
});

test('finishPlan: без выпуска — готово и ждёт решения владельца', () => {
  assert.deepEqual(finishPlan({summary: 'готово'}, {release: false}), {
    status: 'ready', workState: 'done', note: 'исправление готово, ждёт решения владельца', published: false,
  });
});

test('finishPlan: с выпуском и подтверждением — released', () => {
  assert.deepEqual(finishPlan({published: true}, {release: true}), {
    status: 'released', workState: 'done', note: 'выпущено в тестовую версию', published: true,
  });
});

test('finishPlan: выпуск не подтверждён — работа готова, но не выпущена', () => {
  const plan = finishPlan({published: false}, {release: true});
  assert.equal(plan.status, 'ready');
  assert.equal(plan.published, false);
  assert.match(plan.note, /выпуск не подтверждён/);
});

test('finishPlan: published без галочки не делает жалобу выпущенной', () => {
  // Агент мог опубликовать самовольно — это не решение владельца: жалоба
  // остаётся «ждёт решения», а не закрывается молча.
  const plan = finishPlan({published: true}, {release: false});
  assert.equal(plan.status, 'ready');
  assert.equal(plan.published, false);
});
