// Откат тестовой версии без участия нейросети (жалоба №50, решение владельца
// 04.12.2026).
//
// Кнопка «Прошлые версии» в админке пишет заявку в release_rollbacks. Этот
// проход запускает уже существующий таймер пачек (tools/bug-pack.mjs --once),
// поэтому отдельный сервис, отдельный таймер и отдельная установка не нужны.
//
// Что значит «откатить»: канал тестовой версии — обычный git-репозиторий, и
// каждая публикация оставила в нём коммит «Тестовая <версия> — build <build>».
// Откат возвращает файлы прошлого коммита и отправляет их как новый коммит
// «Откат на тестовую <версию> — build <build>». Ни модель, ни сборка не
// участвуют: восстанавливаются ровно те файлы, что уже были проверены.
//
// Проверка результата двухшаговая, потому что GitHub Pages обновляется не
// мгновенно: сразу после push заявка остаётся running с пометкой `pushed:`,
// а следующий проход сверяет живой version.json и закрывает заявку.

import {execFile} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

export const LIVE_URL = 'https://iluxaspb.github.io/samosval-working-test';
// Канал обновляется за минуты. Дольше десяти — что-то не так, и владельцу
// честнее сказать «не подтвердилось», чем вечно показывать «идёт откат».
const VERIFY_LIMIT_MS = 10 * 60 * 1000;
const NOTE_LIMIT = 300;

const defaultRun = (cmd, args, cwd) => new Promise((resolve, reject) => {
  execFile(cmd, args, {cwd, maxBuffer: 4 * 1024 * 1024}, (error, stdout, stderr) => {
    if (error) {
      error.stderr = stderr;
      reject(error);
      return;
    }
    resolve(String(stdout || ''));
  });
});

const firstLine = error => String(error?.stderr || error?.message || error || '')
  .trim().split('\n')[0].slice(0, NOTE_LIMIT);

// Имя коммита отката. Держим одной функцией: по нему владелец видит в
// истории канала, что произошло.
export function rollbackSubject(version, build) {
  return `Откат на тестовую ${version} — build ${build}`;
}

// Строка базы → договор для админки живёт в server/src/release-rollback.mjs:
// один вид ответа и на сервере, и в службе.

async function readActive(pool, workspace) {
  try {
    const {rows} = await pool.query(
      `SELECT * FROM release_rollbacks WHERE workspace_id=$1 AND status IN ('queued','running')
        ORDER BY created_at DESC LIMIT 1`,
      [workspace],
    );
    return rows[0] || null;
  } catch (error) {
    // Нет таблицы — откатов нет: отставшая миграция не должна ронять таймер.
    if (error?.code === '42P01') return null;
    throw error;
  }
}

async function finish(pool, workspace, request, status, note) {
  await pool.query(
    `UPDATE release_rollbacks SET status=$3, note=$4, finished_at=now()
      WHERE workspace_id=$1 AND request_id=$2 AND status IN ('queued','running')`,
    [workspace, request.request_id, status, String(note || '').slice(0, NOTE_LIMIT)],
  );
}

// Найти коммит публикации нужной версии. Только в уже существующей копии
// канала: сеть не нужна, история уже лежит локально. Сборку берём из самого
// коммита — клиент её не знает, а в subject она записана.
async function findCommit(run, dir, version) {
  const out = await run('git', ['log', '--format=%H %s', '--fixed-strings',
    `--grep=Тестовая ${version} — build `], dir);
  const line = String(out).split('\n').map(item => item.trim()).filter(Boolean)[0] || '';
  if (!line) return null;
  const commit = line.split(' ')[0];
  const build = line.split(' ').pop();
  if (!/^[a-f0-9]{7,40}$/.test(commit) || !/^[a-f0-9]{16}$/.test(build)) return null;
  return {commit, build};
}

// Восстановить файлы коммита в копии канала и отправить их. Возвращает
// заголовок коммита отката.
async function restoreAndPush(run, dir, commit, version, build) {
  const temp = await mkdtemp(path.join(tmpdir(), 'samosval-rollback-'));
  try {
    await run('git', ['worktree', 'add', '--detach', temp, commit], dir);
    // --delete убирает файлы, которых в прошлой сборке не было: иначе в канале
    // остались бы новые файлы рядом со старыми.
    await run('rsync', ['-a', '--delete', '--exclude', '.git', temp + '/', dir + '/'], dir);
    await run('git', ['add', '-A'], dir);
    const subject = rollbackSubject(version, build);
    await run('git', ['commit', '-m', subject], dir);
    await run('git', ['push', 'origin', 'main'], dir);
    return subject;
  } finally {
    await run('git', ['worktree', 'remove', '--force', temp], dir).catch(() => {});
    await rm(temp, {recursive: true, force: true}).catch(() => {});
  }
}

// Живой канал: совпали ли версия и сборка.
async function liveMatches(fetchJson, version, build) {
  try {
    const data = await fetchJson(`${LIVE_URL}/version.json`);
    return Boolean(data) && data.version === version && data.build === build;
  } catch (error) {
    return false;
  }
}

const defaultFetchJson = async url => {
  const response = await fetch(url, {cache: 'no-store'});
  if (!response.ok) return null;
  return response.json();
};

// Один проход: взять заявку, откатить, подтвердить. Возвращает состояние для
// журнала таймера.
export async function runRollbackPass(pool, workspace, options = {}) {
  const dry = options.dry === true;
  const run = options.run || defaultRun;
  const fetchJson = options.fetchJson || defaultFetchJson;
  const dir = options.dir || process.env.SAMOSVAL_CHANNEL_DIR || '/tmp/opencode/publish-wt';
  const now = options.now || (() => Date.now());

  const request = await readActive(pool, workspace);
  if (!request) return {state: 'idle'};
  const version = request.target_version;

  // Уже отправлено — только сверяем канал. Сборка записана в пометке.
  if (request.status === 'running' && String(request.note || '').startsWith('pushed:')) {
    const build = String(request.note).split(/\s+/)[1] || request.target_build || '';
    if (await liveMatches(fetchJson, version, build)) {
      if (!dry) await finish(pool, workspace, request, 'done', `канал на ${version} · build ${build}`);
      return {state: 'done', requestId: request.request_id};
    }
    const age = now() - (request.started_at ? new Date(request.started_at).getTime() : now());
    if (age > VERIFY_LIMIT_MS) {
      if (!dry) await finish(pool, workspace, request, 'failed', 'канал не обновился за 10 минут');
      return {state: 'failed', requestId: request.request_id, reason: 'канал не обновился'};
    }
    return {state: 'verifying', requestId: request.request_id};
  }

  if (dry) return {state: 'dry', requestId: request.request_id, version};

  await pool.query(
    `UPDATE release_rollbacks SET status='running', started_at=coalesce(started_at, now()), note='готовлю откат'
      WHERE workspace_id=$1 AND request_id=$2 AND status IN ('queued','running')`,
    [workspace, request.request_id],
  );
  try {
    const found = await findCommit(run, dir, version);
    if (!found) {
      await finish(pool, workspace, request, 'failed', `в канале нет сборки ${version}`);
      return {state: 'failed', requestId: request.request_id, reason: 'нет сборки'};
    }
    const build = found.build;
    await pool.query(
      `UPDATE release_rollbacks SET target_build=$3 WHERE workspace_id=$1 AND request_id=$2`,
      [workspace, request.request_id, build],
    );
    const subject = await restoreAndPush(run, dir, found.commit, version, build);
    await pool.query(
      `UPDATE release_rollbacks SET note=$3 WHERE workspace_id=$1 AND request_id=$2 AND status='running'`,
      [workspace, request.request_id, `pushed:${version} ${build}`.slice(0, NOTE_LIMIT)],
    );
    return {state: 'pushed', requestId: request.request_id, subject};
  } catch (error) {
    await finish(pool, workspace, request, 'failed', firstLine(error));
    return {state: 'failed', requestId: request.request_id, reason: firstLine(error)};
  }
}
