import assert from 'node:assert/strict';
import test from 'node:test';

import {parseCandidate, skillAttachments} from './bug-work.mjs';

// Разбор ответа агента: служба обязана принимать ответ как есть — модель
// отвечает человеку, а не машине, и строгий JSON.parse тут не годится.
test('кандидат: чистый json-блок читается целиком', () => {
  const text = 'Готово.\n\n```json\n{"summary":"поправил слои","files":["a.js"],"tests":["юнит: зелёные"],"version":"1.17.13","build":"abc","checks":["сборка: ок"],"published":false}\n```';
  const result = parseCandidate(text);
  assert.equal(result.parsed, true);
  assert.equal(result.summary, 'поправил слои');
  assert.deepEqual(result.files, ['a.js']);
  assert.deepEqual(result.tests, ['юнит: зелёные']);
  assert.equal(result.version, '1.17.13');
  assert.equal(result.build, 'abc');
  assert.equal(result.published, false);
});

test('кандидат: берётся последний блок, а не первый', () => {
  const text = '```json\n{"summary":"черновик"}\n```\nПередумал:\n```json\n{"summary":"итог"}\n```';
  assert.equal(parseCandidate(text).summary, 'итог');
});

test('кандидат: json без блока тоже принимается', () => {
  const result = parseCandidate('Итог: {"summary":"починил вход в смену","files":[],"tests":[]}');
  assert.equal(result.parsed, true);
  assert.equal(result.summary, 'починил вход в смену');
});

test('кандидат: ответ без json сохраняется текстом, а не теряется', () => {
  const result = parseCandidate('Причина в member-rights: маршрут ждёт другой метод.');
  assert.equal(result.parsed, false);
  assert.match(result.summary, /member-rights/);
  assert.deepEqual(result.files, []);
});

test('кандидат: пустой ответ не ломает разбор', () => {
  const result = parseCandidate('');
  assert.equal(result.parsed, false);
  assert.equal(result.summary, '');
  assert.equal(result.published, false);
});

test('кандидат: published читается строго булевым', () => {
  assert.equal(parseCandidate('```json\n{"summary":"x","published":"true"}\n```').published, false);
  assert.equal(parseCandidate('```json\n{"summary":"x","published":true}\n```').published, true);
});

test('кандидат: длинный текст обрезается, а не рвёт базу', () => {
  const result = parseCandidate('я'.repeat(20000));
  assert.ok(result.summary.length <= 4000, `длина ${result.summary.length}`);
});

// Схема API OpenCode ждёт объекты навыков: строки дают HTTP 400
// «Expected PromptInput.SkillAttachment» (живой отказ 02.12.2026).
test('навыки уходят в API объектами, а не строками', () => {
  assert.deepEqual(skillAttachments(['systematic-debugging', 'test-driven-development']),
    [{id: 'systematic-debugging'}, {id: 'test-driven-development'}]);
  assert.deepEqual(skillAttachments([]), []);
  assert.deepEqual(skillAttachments(null), []);
  assert.deepEqual(skillAttachments([null, 'x']), [{id: 'x'}]);
});
