import test from 'node:test';
import assert from 'node:assert/strict';

import {checks, runChecks, toJson, formatLines} from './bug-preflight.mjs';

// Юнит-проверки предварительной проверки рабочего места (план «Жалобы 2.0»,
// задача 3). Сеть, база, docker и OpenCode не нужны: все зависимости
// подменяются заглушками, проверяются только чистые функции проверок.

// Ответ по умолчанию на любую команду: окружение «всё готово». Отдельные тесты
// меняют ровно то, что проверяют.
function defaultExec(command, args = []) {
  if (command === 'git' && args[0] === 'branch') return {ok: true, stdout: 'release/working-test\n'};
  if (command === 'git' && args[0] === 'status') return {ok: true, stdout: ''};
  if (command === 'git' && args[0] === '-C') {
    return {ok: true, stdout: 'git@github.com:iluxaspb/samosval-working-test.git\n'};
  }
  if (args.includes('--version')) return {ok: true, stdout: 'v22.20.0\n'};
  if (command === 'python3') return {ok: true, stdout: ''};
  if (args[0] === 'tools/app-map.mjs') return {ok: true, stdout: 'карта приложения сходится'};
  return {ok: true, stdout: ''};
}

// ctx «всё готово». Переданное в over перекрывает любое поле, включая exec.
function baseCtx(over = {}) {
  return {
    repo: '/repo',
    env: {},
    exists: () => true,
    isDirectory: () => false,
    which: command => `/usr/bin/${command}`,
    exec: async (command, args) => defaultExec(command, args),
    fetch: async () => ({ok: true, status: 200}),
    requireModule: () => ({}),
    readConnection: async () => ({host: 'db-host', port: 5432, database: 'samosval', user: 'u', password: 'secret', workspace: 'ws'}),
    loadPg: async () => ({
      Pool: class {
        async query() { return {rows: []}; }
        async end() {}
      },
    }),
    opencodeUrl: 'http://127.0.0.1:14097',
    opencodeAuth: () => 'Basic test',
    qaHealthUrl: 'http://127.0.0.1:18098/health/ready',
    nodeBin: '/usr/bin/node',
    publishClone: '/tmp/opencode/publish-wt',
    ...over,
  };
}

test('gitBranch: чужая ветка — предупреждение, а не ошибка', async () => {
  const ctx = baseCtx({exec: async () => ({ok: true, stdout: 'main\n'})});
  const result = await checks.gitBranch(ctx);
  assert.equal(result.ok, true, 'предупреждение не валит проверку');
  assert.equal(result.warn, true);
  assert.match(result.text, /main/);
});

test('gitBranch: целевая ветка — чистое «ок» без предупреждения', async () => {
  const result = await checks.gitBranch(baseCtx());
  assert.equal(result.ok, true);
  assert.equal(result.warn, undefined);
  assert.match(result.text, /release\/working-test/);
});

test('nodeVersion: Node моложе 22 — ошибка', async () => {
  const ctx = baseCtx({exec: async () => ({ok: true, stdout: 'v18.19.0\n'})});
  const result = await checks.nodeVersion(ctx);
  assert.equal(result.ok, false);
  assert.match(result.text, /Node 22/);
});

test('nodeVersion: Node 22 — проходит', async () => {
  const result = await checks.nodeVersion(baseCtx());
  assert.equal(result.ok, true);
  assert.match(result.text, /22/);
});

test('appMap: красный app-map --check — ошибка', async () => {
  const ctx = baseCtx({
    exec: async (command, args) => (args[0] === 'tools/app-map.mjs'
      ? {ok: false, stdout: 'КАРТА ПРИЛОЖЕНИЯ: проблемы', stderr: ''}
      : defaultExec(command, args)),
  });
  const result = await checks.appMap(ctx);
  assert.equal(result.ok, false);
  assert.match(result.text, /карт/i);
});

test('runChecks: когда всё готово — общий итог ok', async () => {
  const summary = await runChecks(baseCtx());
  assert.equal(summary.ok, true);
  assert.ok(summary.checks.length >= 10, 'все проверки должны были отработать');
  assert.ok(summary.checks.every(item => item.ok === true));
});

test('runChecks: одна красная проверка валит общий итог', async () => {
  const ctx = baseCtx({
    exec: async (command, args) => (args[0] === 'tools/app-map.mjs'
      ? {ok: false, stdout: 'проблемы'}
      : defaultExec(command, args)),
  });
  const summary = await runChecks(ctx);
  assert.equal(summary.ok, false);
  assert.ok(summary.checks.some(item => item.name === 'appMap' && item.ok === false));
});

test('toJson: сводка содержит ok и список проверок с полями', async () => {
  const summary = await runChecks(baseCtx());
  const parsed = JSON.parse(toJson(summary));
  assert.equal(typeof parsed.ok, 'boolean');
  assert.ok(Array.isArray(parsed.checks));
  for (const item of parsed.checks) {
    assert.equal(typeof item.name, 'string');
    assert.equal(typeof item.label, 'string');
    assert.equal(typeof item.ok, 'boolean');
    assert.equal(typeof item.warn, 'boolean');
    assert.equal(typeof item.text, 'string');
  }
  // Человеческие строки тоже есть и заканчиваются итогом.
  const lines = formatLines(summary);
  assert.equal(lines.length, summary.checks.length + 1);
  assert.match(lines.at(-1), /ИТОГ/);
});