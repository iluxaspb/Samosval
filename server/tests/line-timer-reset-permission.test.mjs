import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read = p => readFileSync(new URL('../../' + p, import.meta.url), 'utf8');

// Сброс таймера ходки проверяется правом line_timer_reset, а не ролью admin
// (решение владельца 30.11.2026: мастер, прораб и старший прораб).
test('сервер проверяет сброс таймера правом line_timer_reset', () => {
  const store = read('server/src/line-store.mjs');
  const actions = store.match(/const ACTIONS = \{([^}]*)\}/);
  assert.ok(actions, 'в line-store.mjs не найдена матрица ACTIONS');
  assert.match(actions[1], /reset:\s*'line_timer_reset'/,
    'сброс таймера должен проверяться правом line_timer_reset, а не admin_only');
  assert.doesNotMatch(actions[1], /reset:\s*'admin_only'/);
});

test('миграция права: default deny, затем мастер, прораб и старший прораб', () => {
  const sql = read('server/sql/033_line_timer_reset.sql');
  assert.match(sql, /INSERT INTO role_permissions[\s\S]*'line_timer_reset',\s*false/,
    'строка права создаётся выключенной (default deny)');
  assert.match(sql, /SET allowed = true[\s\S]*role IN \('senior_foreman','foreman','master'\)/,
    'право включается мастеру, прорабу и старшему прорабу');
  assert.match(sql, /INSERT INTO role_permission_versions/,
    'версия прав для матрицы админки обновляется');
  assert.match(sql, /BEGIN;[\s\S]*COMMIT;/);
});
