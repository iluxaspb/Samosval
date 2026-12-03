// Тесты общей доски работ. Запуск:
//   node --test tools/team-board.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOL = fileURLToPath(new URL('./team-board.mjs', import.meta.url));

function makeDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-board-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(dir, ...args) {
  const result = spawnSync(process.execPath, [TOOL, ...args], {
    env: { ...process.env, SAMOSVAL_TEAM_BOARD_DIR: dir },
    encoding: 'utf8',
  });
  return {
    code: result.status,
    out: result.stdout,
    err: result.stderr,
    all: `${result.stdout}${result.stderr}`,
  };
}

function readBoard(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'board.json'), 'utf8'));
}

test('взятие и освобождение файлов', (t) => {
  const dir = makeDir(t);

  const claim = run(dir, 'claim', '--chat', 'chat-a', '--task', 'правка таблицы', '--files', 'src/a.js, ./src//b.js');
  assert.equal(claim.code, 0, claim.all);

  const status = run(dir, 'status', '--json');
  assert.equal(status.code, 0, status.all);
  const board = JSON.parse(status.out);
  assert.equal(board.chats.length, 1);
  assert.deepEqual(board.chats[0].files, ['src/a.js', 'src/b.js']);
  assert.equal(board.chats[0].alive, true);

  const release = run(dir, 'release', '--chat', 'chat-a');
  assert.equal(release.code, 0, release.all);

  const after = JSON.parse(run(dir, 'status', '--json').out);
  assert.equal(after.chats.length, 0);
});

test('claim с --session-id использует стабильный ключ сессии', (t) => {
  const dir = makeDir(t);
  const claim = run(dir, 'claim', '--chat', 'читаемое имя', '--session-id', 'ses-a', '--task', 'задача', '--files', 'src/a.js');
  assert.equal(claim.code, 0, claim.all);
  const board = readBoard(dir);
  assert.ok(board.chats['ses-a']);
  assert.equal(board.chats['ses-a'].chat, 'читаемое имя');
  assert.equal(board.chats['ses-a'].sessionID, 'ses-a');
  assert.equal(board.chats['читаемое имя'], undefined);
});

test('отказ при пересечении одинакового файла', (t) => {
  const dir = makeDir(t);
  assert.equal(run(dir, 'claim', '--chat', 'chat-a', '--task', 'таблица', '--files', 'src/a.js').code, 0);

  const denied = run(dir, 'claim', '--chat', 'chat-b', '--task', 'другое', '--files', 'src/a.js');
  assert.equal(denied.code, 2);
  assert.match(denied.all, /chat-a/);
  assert.match(denied.all, /таблица/);
  assert.match(denied.all, /src\/a\.js/);

  const board = readBoard(dir);
  assert.deepEqual(Object.keys(board.chats), ['chat-a']);
});

test('аренда каталога пересекается со всем внутри', (t) => {
  const dir = makeDir(t);
  assert.equal(
    run(dir, 'claim', '--chat', 'chat-a', '--task', 'фичи', '--files', 'working-test/source/features/').code,
    0,
  );

  const inside = run(dir, 'claim', '--chat', 'chat-b', '--task', 'одна фича', '--files', 'working-test/source/features/app.js');
  assert.equal(inside.code, 2);
  assert.match(inside.all, /working-test\/source\/features\//);

  const outside = run(dir, 'claim', '--chat', 'chat-b', '--task', 'другая фича', '--files', 'working-test/source/other/app.js');
  assert.equal(outside.code, 0, outside.all);
});

test('просроченная аренда не блокирует', (t) => {
  const dir = makeDir(t);
  assert.equal(run(dir, 'claim', '--chat', 'chat-a', '--task', 'старое', '--files', 'src/a.js', '--ttl', '1').code, 0);

  // Состариваем отметку жизни: аренда старше TTL.
  const board = readBoard(dir);
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  board.chats['chat-a'].claimedAt = old;
  board.chats['chat-a'].heartbeatAt = old;
  fs.writeFileSync(path.join(dir, 'board.json'), JSON.stringify(board));

  const expiredStatus = JSON.parse(run(dir, 'status', '--json').out);
  assert.equal(expiredStatus.chats[0].alive, false);

  const claim = run(dir, 'claim', '--chat', 'chat-b', '--task', 'новое', '--files', 'src/a.js');
  assert.equal(claim.code, 0, claim.all);
  const after = readBoard(dir);
  assert.deepEqual(Object.keys(after.chats), ['chat-b']);
});

test('версия резервируется один раз, следующему чату выдаётся следующая', (t) => {
  const dir = makeDir(t);

  assert.equal(run(dir, 'version', '--peek').out.trim(), '1.17.25');
  // --peek ничего не резервирует.
  assert.equal(run(dir, 'version', '--peek').out.trim(), '1.17.25');

  assert.equal(run(dir, 'version', '--chat', 'chat-a').out.trim(), '1.17.25');
  assert.equal(run(dir, 'version', '--chat', 'chat-a').out.trim(), '1.17.25');
  assert.equal(run(dir, 'version', '--chat', 'chat-b').out.trim(), '1.17.26');
  assert.equal(run(dir, 'version', '--peek').out.trim(), '1.17.27');

  const versions = JSON.parse(fs.readFileSync(path.join(dir, 'versions.json'), 'utf8'));
  assert.equal(versions.reserved['1.17.25'], 'chat-a');
  assert.equal(versions.reserved['1.17.26'], 'chat-b');
});

test('битый или пустой board.json не роняет команду', (t) => {
  const dir = makeDir(t);
  fs.writeFileSync(path.join(dir, 'board.json'), '{ это не json');

  const status = run(dir, 'status');
  assert.equal(status.code, 0, status.all);
  assert.match(status.out, /Доска пуста/);

  const claim = run(dir, 'claim', '--chat', 'chat-a', '--task', 'после сбоя', '--files', 'src/a.js');
  assert.equal(claim.code, 0, claim.all);
  assert.deepEqual(Object.keys(readBoard(dir).chats), ['chat-a']);

  fs.writeFileSync(path.join(dir, 'board.json'), '');
  const empty = run(dir, 'status', '--json');
  assert.equal(empty.code, 0, empty.all);
  assert.deepEqual(JSON.parse(empty.out).chats, []);
});
