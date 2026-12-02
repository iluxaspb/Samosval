import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseJsonAnswer, sightsPrompt, parseSights, closePrompt, parseClose,
  essenceSimilarity, understandingOf, SIGHTS_LIMIT,
} from './bug-understand.mjs';

const report = (over = {}) => ({
  screen: 'report',
  screen_title: 'Сводка',
  author_role: 'admin',
  message: 'В окне «Люди онлайн» показывает 2 человека вместо одного',
  expected: 'Должен быть один человек',
  ...over,
});

const card = [
  {id: 'presence-online-counter', name: 'Счётчик «Люди онлайн»', screens: ['line', 'report'],
    files: ['working-test/source/core/51-online.js'], note: 'Виден на любой вкладке', data_source: 'GET /api/v2/presence/overview'},
  {id: 'tabel-view-mode', name: 'Переключатель вида таблицы', screens: ['tabel'],
    files: ['working-test/tabel-v2/grid.mjs'], note: 'Вид: числа / полный'},
];

test('parseJsonAnswer: обычный JSON, ```-обёртка, пояснения вокруг, мусор', () => {
  assert.deepEqual(parseJsonAnswer('{"a":1}'), {a: 1});
  assert.deepEqual(parseJsonAnswer('```json\n{"a":1}\n```'), {a: 1});
  assert.deepEqual(parseJsonAnswer('Вот ответ: {"a":1} — готово'), {a: 1});
  assert.equal(parseJsonAnswer('нет json'), null);
  assert.equal(parseJsonAnswer('{"a":'), null);
  assert.equal(parseJsonAnswer(''), null);
});

test('sightsPrompt: перечисляет элементы карты, экраны — подсказка', () => {
  const messages = sightsPrompt(report(), card);
  const user = messages[1].content;
  assert.ok(user.includes('presence-online-counter'));
  assert.ok(user.includes('tabel-view-mode'));
  assert.ok(user.includes('подсказка, а не ограничение'));
  assert.ok(user.includes('до трёх'));
});

test('parseSights: чужие id отбрасываются, повторы схлопываются, потолок 3', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const raw = JSON.stringify({candidates: [
    {element: 'a', why: 'раз'}, {element: 'a', why: 'повтор'},
    {element: 'чужой', why: 'нет в карте'}, {element: 'b', why: 'два'},
    {element: 'c', why: 'три'}, {element: 'd', why: 'четыре'},
  ]});
  const parsed = parseSights(raw, {elementIds: ids});
  assert.deepEqual(parsed.candidates.map((c) => c.element), ['a', 'b', 'c']);
  assert.equal(parsed.candidates.length, SIGHTS_LIMIT);
});

test('parseSights: битый ответ — пустой список, а не падение', () => {
  assert.deepEqual(parseSights('мусор', {elementIds: ['a']}), {candidates: []});
  assert.deepEqual(parseSights('{"candidates":"нет"}', {elementIds: ['a']}), {candidates: []});
});

test('closePrompt: даёт выбранные элементы и их настоящие файлы', () => {
  const messages = closePrompt(report(), [card[0]]);
  const user = messages[1].content;
  assert.ok(user.includes('presence-online-counter'));
  assert.ok(user.includes('working-test/source/core/51-online.js'));
  assert.ok(!user.includes('tabel-v2/grid.mjs'));
  assert.ok(user.includes('essence'));
});

// Комментарий владельца (решение владельца 02.12.2026): служба перечитывает
// жалобу с его учётом, поэтому он обязан попасть в оба прохода понимания.
test('промпты обоих проходов подставляют комментарии владельца', () => {
  const withNotes = report({notes: [
    {at: '2026-12-02T08:00:00.000Z', by: 'Илья', text: 'Счётчик должен считать людей, а не сессии'},
    {text: 'И подпись под счётчиком'},
  ]});
  for (const messages of [sightsPrompt(withNotes, card), closePrompt(withNotes, [card[0]])]) {
    const user = messages[1].content;
    assert.ok(user.includes('Комментарии владельца:'), 'блок комментариев есть в промпте');
    assert.ok(user.includes('Счётчик должен считать людей, а не сессии'), 'первый комментарий подставлен');
    assert.ok(user.includes('И подпись под счётчиком'), 'второй комментарий подставлен');
    // Место блока — сразу после «что написал» и «что ожидал».
    assert.ok(user.indexOf('Комментарии владельца:') > user.indexOf('Что ожидал:'),
      'комментарии идут после ожидания');
  }
  // Пустой список ничего не добавляет: лишний заголовок только путал бы модель.
  for (const messages of [sightsPrompt(report(), card), closePrompt(report(), [card[0]])]) {
    assert.ok(!messages[1].content.includes('Комментарии владельца:'), 'без комментариев блока нет');
  }
  // Мусор в notes не ломает промпт: пустые записи просто пропускаются.
  const junk = report({notes: [{text: '   '}, null, 'строка', {text: 'нормальный'}]});
  assert.ok(sightsPrompt(junk, card)[1].content.includes('- нормальный'));
});

test('parseClose: нормальный ответ, файлы и элемент из белого списка', () => {
  const raw = JSON.stringify({
    element: 'presence-online-counter',
    files: ['working-test/source/core/51-online.js'],
    confidence: 0.83, essence: 'счётчик считает сессии, а не людей',
    cause: 'присутствие агрегируется по сменам', next_step: 'считать по uid',
    category: 'bug', verdict: 'likely', severity: 'medium', value: 3,
  });
  const parsed = parseClose(raw, {
    elementIds: ['presence-online-counter'],
    fileSet: ['working-test/source/core/51-online.js'],
  });
  assert.equal(parsed.element, 'presence-online-counter');
  assert.deepEqual(parsed.files, ['working-test/source/core/51-online.js']);
  assert.equal(parsed.confidence, 0.83);
  assert.equal(parsed.essence, 'счётчик считает сессии, а не людей');
  assert.equal(parsed.category, 'bug');
  assert.equal(parsed.value, 3);
});

test('parseClose: чужой элемент и чужие файлы вычищаются', () => {
  const raw = JSON.stringify({
    element: 'выдуманный', files: ['working-test/source/core/51-online.js', 'server/secret.mjs'],
    confidence: 5, essence: 'x', cause: 'y', next_step: 'z',
    category: 'bug', verdict: 'confirmed', severity: 'high', value: 99,
  });
  const parsed = parseClose(raw, {
    elementIds: ['presence-online-counter'],
    fileSet: ['working-test/source/core/51-online.js'],
  });
  assert.equal(parsed.element, null);
  assert.deepEqual(parsed.files, ['working-test/source/core/51-online.js']);
  assert.equal(parsed.confidence, 1);
  assert.equal(parsed.value, 5);
});

test('parseClose: неверная категория/вердикт/важность — null, мусор не попадает', () => {
  const base = {element: null, files: [], confidence: 0.5, essence: 'e', cause: 'c', next_step: 'n'};
  assert.equal(parseClose(JSON.stringify({...base, category: 'шутка', verdict: 'confirmed', severity: 'low'})), null);
  assert.equal(parseClose(JSON.stringify({...base, category: 'bug', verdict: 'может', severity: 'low'})), null);
  assert.equal(parseClose(JSON.stringify({...base, category: 'bug', verdict: 'confirmed', severity: 'ужас'})), null);
  assert.equal(parseClose('мусор'), null);
});

test('essenceSimilarity: одна суть — высоко, разные — ноль', () => {
  const same = essenceSimilarity(
    'счётчик онлайн считает сессии, а не уникальных людей',
    'счётчик онлайн считает presence-сессии вместо уникальных людей',
  );
  const other = essenceSimilarity(
    'счётчик онлайн считает сессии',
    'переключатель вида таблицы не сохраняется',
  );
  assert.ok(same > 0.35, `ожидали сходство, получили ${same}`);
  assert.equal(other, 0);
});

test('understandingOf: читает понимание из diagnosis, терпит пустое', () => {
  assert.deepEqual(
    understandingOf({diagnosis: {understanding: {element: 'a', essence: 'e', confidence: 0.5}}}),
    {element: 'a', essence: 'e', confidence: 0.5},
  );
  assert.deepEqual(understandingOf({}), {element: null, essence: '', confidence: 0});
  assert.deepEqual(understandingOf({diagnosis: {understanding: {element: 5}}}), {element: null, essence: '', confidence: 0});
});
