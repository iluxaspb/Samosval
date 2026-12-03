#!/usr/bin/env node
// Общая доска работ Samosval.
// Несколько чатов OpenCode правят приложение в разных worktree: перед правкой
// чат берёт файлы в работу (аренда), чтобы другой чат не перезаписал те же файлы.
// Хранилище лежит вне worktree: /home/iluxa/samosval-team/ (переопределяется
// переменной окружения SAMOSVAL_TEAM_BOARD_DIR).
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const DEFAULT_TTL = 45; // минут
const LOCK_STALE_MS = 30_000; // замок старше 30 секунд считается брошенным
const LOCK_WAIT_MS = 10_000; // сколько ждём освобождения замка
const INITIAL_VERSION = '1.17.24';

function boardDir() {
  return process.env.SAMOSVAL_TEAM_BOARD_DIR || '/home/iluxa/samosval-team';
}

function boardFile() {
  return path.join(boardDir(), 'board.json');
}

function versionsFile() {
  return path.join(boardDir(), 'versions.json');
}

function lockFile() {
  return path.join(boardDir(), '.lock');
}

// ---------------------------------------------------------------- аргументы

function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
        continue;
      }
      const name = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[name] = next;
        i += 1;
      } else {
        flags[name] = true;
      }
    } else {
      rest.push(arg);
    }
  }
  return { command: rest[0], flags };
}

function parseTtl(value) {
  if (value === undefined || value === true) return DEFAULT_TTL;
  const ttl = Number(value);
  if (!Number.isFinite(ttl) || ttl <= 0) {
    throw new Error(`неверный --ttl: ${value} (нужно положительное число минут)`);
  }
  return ttl;
}

// ---------------------------------------------------------------- пути

// Приводим путь к одному виду: прямые слэши, без ./ и двойных слэшей.
// Каталог сохраняет завершающий «/» — он пересекается со всем внутри.
function normalizePath(input) {
  const raw = String(input).trim().replace(/\\/g, '/');
  const isDir = raw.endsWith('/');
  const parts = raw.split('/').filter((seg) => seg !== '' && seg !== '.');
  let out = parts.join('/');
  if (isDir && out !== '') out += '/';
  return out;
}

// Пересечение: равные пути, каталог и всё внутри него, файл и одноимённый каталог.
function filesIntersect(a, b) {
  if (a === b) return true;
  if (a.endsWith('/') && b.startsWith(a)) return true;
  if (b.endsWith('/') && a.startsWith(b)) return true;
  const aBase = a.endsWith('/') ? a.slice(0, -1) : a;
  const bBase = b.endsWith('/') ? b.slice(0, -1) : b;
  return aBase === bBase;
}

function unique(list) {
  return [...new Set(list)];
}

// ---------------------------------------------------------------- блокировка

// Синхронная пауза без внешних зависимостей.
function sleepSync(ms) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(cell, 0, 0, ms);
}

// Выполняем изменение под файловым замком: open с флагом 'wx' атомарен.
function withLock(fn) {
  fs.mkdirSync(boardDir(), { recursive: true });
  const lock = lockFile();
  const started = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      fs.closeSync(fd);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // Замок мог остаться от упавшего процесса — снимаем, если он старый.
      try {
        const stat = fs.statSync(lock);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          try {
            fs.unlinkSync(lock);
          } catch {
            // кто-то уже снял — просто пробуем снова
          }
          continue;
        }
      } catch {
        // замок исчез между проверкой и stat — повторяем
      }
      if (Date.now() - started > LOCK_WAIT_MS) {
        throw new Error('не удалось получить блокировку доски (замок занят)');
      }
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lock);
    } catch {
      // замок уже снят — не мешаем
    }
  }
}

// ---------------------------------------------------------------- чтение/запись

// Битый, пустой или отсутствующий файл не должен ронять команду.
function loadJson(file, fallback) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return fallback;
    const data = JSON.parse(text);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : fallback;
  } catch {
    return fallback;
  }
}

function saveJson(file, data) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function loadBoard() {
  const board = loadJson(boardFile(), { chats: {} });
  if (!board.chats || typeof board.chats !== 'object' || Array.isArray(board.chats)) {
    board.chats = {};
  }
  for (const lease of Object.values(board.chats)) {
    if (!Array.isArray(lease.files)) lease.files = [];
    lease.files = lease.files.map(normalizePath).filter(Boolean);
  }
  return board;
}

function loadVersions() {
  const data = loadJson(versionsFile(), {});
  if (!/^\d+\.\d+\.\d+$/.test(String(data.last || ''))) data.last = INITIAL_VERSION;
  if (!data.reserved || typeof data.reserved !== 'object' || Array.isArray(data.reserved)) {
    data.reserved = {};
  }
  return data;
}

function leaseTtl(lease) {
  const ttl = Number(lease.ttl);
  return Number.isFinite(ttl) && ttl > 0 ? ttl : DEFAULT_TTL;
}

function leaseAliveAt(lease) {
  const stamp = Date.parse(lease.heartbeatAt || lease.claimedAt || '');
  return Number.isFinite(stamp) ? stamp : 0;
}

function leaseExpired(lease, now = Date.now()) {
  return now - leaseAliveAt(lease) > leaseTtl(lease) * 60_000;
}

function minutesAgo(stamp, now = Date.now()) {
  if (!stamp) return '—';
  return `${Math.max(0, Math.floor((now - stamp) / 60_000))} мин`;
}

function clock(stamp) {
  if (!stamp) return '—';
  const d = new Date(stamp);
  if (Number.isNaN(d.getTime())) return '—';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

// ---------------------------------------------------------------- команды

function cmdStatus(flags) {
  const board = loadBoard();
  const now = Date.now();
  const leases = Object.values(board.chats).sort(
    (a, b) => leaseAliveAt(a) - leaseAliveAt(b),
  );

  if (flags.json) {
    const payload = leases.map((lease) => ({
      chat: lease.chat,
      task: lease.task || '',
      files: lease.files,
      claimedAt: lease.claimedAt || null,
      heartbeatAt: lease.heartbeatAt || null,
      ttl: leaseTtl(lease),
      alive: !leaseExpired(lease, now),
    }));
    console.log(JSON.stringify({ now: new Date(now).toISOString(), chats: payload }, null, 2));
    return 0;
  }

  if (!leases.length) {
    console.log('Доска пуста.');
    return 0;
  }

  const rows = leases.map((lease) => {
    const expired = leaseExpired(lease, now);
    return [
      lease.chat || '—',
      lease.task || '—',
      lease.files.join(', ') || '—',
      clock(lease.claimedAt),
      minutesAgo(leaseAliveAt(lease), now),
      expired ? 'просрочено' : 'работает',
    ];
  });
  const headers = ['ЧАТ', 'ЗАДАЧА', 'ФАЙЛЫ', 'ВЗЯТО', 'ЖИЗНЬ', 'СОСТОЯНИЕ'];
  const widths = headers.map((header, i) => Math.max(
    header.length,
    ...rows.map((row) => String(row[i]).length),
  ));
  const line = (cells) => cells
    .map((cell, i) => String(cell).padEnd(widths[i]))
    .join('  ')
    .trimEnd();
  console.log(line(headers));
  for (const row of rows) console.log(line(row));
  return 0;
}

function printConflict(conflict) {
  const lease = conflict.lease;
  const alive = minutesAgo(leaseAliveAt(lease));
  console.error(`Файл уже в работе: ${conflict.want}`);
  console.error(`  держит чат: ${conflict.name}`);
  console.error(`  задача: ${lease.task || '—'}`);
  console.error(`  взято: ${clock(lease.claimedAt)} (${alive} назад)`);
  console.error(`  TTL: ${leaseTtl(lease)} мин`);
  console.error('Если это ваша работа — продлите аренду:');
  console.error(`  node tools/team-board.mjs heartbeat --chat ${conflict.name}`);
  console.error('Если чат освободил файлы — повторите claim или используйте --force.');
}

function cmdClaim(flags) {
  const chat = typeof flags.chat === 'string' ? flags.chat.trim() : '';
  const sessionID = typeof flags['session-id'] === 'string' ? flags['session-id'].trim() : '';
  const key = sessionID || chat;
  const task = typeof flags.task === 'string' ? flags.task.trim() : '';
  if (!chat) throw new Error('нужен --chat NAME');
  if (!task) throw new Error('нужен --task "что делаем"');
  const files = unique(
    String(flags.files || '')
      .split(',')
      .map(normalizePath)
      .filter(Boolean),
  );
  if (!files.length) throw new Error('нужен --files "путь1,путь2"');
  const ttl = parseTtl(flags.ttl);

  return withLock(() => {
    const board = loadBoard();
    const now = Date.now();

    // Просроченные аренды не блокируют и убираются при следующем claim.
    for (const [name, lease] of Object.entries(board.chats)) {
      if (leaseExpired(lease, now)) delete board.chats[name];
    }

    const conflicts = [];
    for (const [name, lease] of Object.entries(board.chats)) {
      if (name === key || lease.sessionID === sessionID) continue;
      for (const want of files) {
        const hit = lease.files.find((held) => filesIntersect(want, held));
        if (hit) conflicts.push({ name, lease, want, hit });
      }
    }

    if (conflicts.length && !flags.force) {
      for (const conflict of conflicts) printConflict(conflict);
      return 2;
    }

    if (conflicts.length && flags.force) {
      for (const conflict of conflicts) {
        const lease = board.chats[conflict.name];
        if (!lease) continue;
        lease.files = lease.files.filter((held) => !filesIntersect(conflict.want, held));
        if (!lease.files.length) delete board.chats[conflict.name];
      }
      console.error(`--force: файлы перехвачены у ${unique(conflicts.map((c) => c.name)).join(', ')}`);
    }

    const stamp = new Date(now).toISOString();
    const existing = board.chats[key];
    if (existing) {
      existing.chat = chat;
      existing.name = chat;
      existing.sessionID = sessionID || existing.sessionID;
      existing.files = unique([...existing.files, ...files]);
      existing.task = task;
      existing.ttl = ttl;
      existing.heartbeatAt = stamp;
      existing.claimedAt = existing.claimedAt || stamp;
    } else {
      board.chats[key] = {
        chat,
        name: chat,
        ...(sessionID ? { sessionID } : {}),
        task,
        files,
        claimedAt: stamp,
        heartbeatAt: stamp,
        ttl,
      };
    }
    saveJson(boardFile(), board);
    console.log(`Взято: ${files.join(', ')} (чат ${chat}, TTL ${ttl} мин)`);
    return 0;
  });
}

function cmdHeartbeat(flags) {
  const chat = typeof flags.chat === 'string' ? flags.chat.trim() : '';
  if (!chat) throw new Error('нужен --chat NAME');
  const ttl = flags.ttl === undefined ? null : parseTtl(flags.ttl);

  return withLock(() => {
    const board = loadBoard();
    const lease = board.chats[chat];
    if (!lease) {
      console.error(`Нет аренды у чата ${chat}. Сначала: claim --chat ${chat} ...`);
      return 1;
    }
    if (ttl !== null) lease.ttl = ttl;
    lease.heartbeatAt = new Date().toISOString();
    saveJson(boardFile(), board);
    console.log(`Продлено: ${chat}, файлов ${lease.files.length}, TTL ${leaseTtl(lease)} мин`);
    return 0;
  });
}

function cmdRelease(flags) {
  const chat = typeof flags.chat === 'string' ? flags.chat.trim() : '';
  if (!chat) throw new Error('нужен --chat NAME');
  const files = flags.files === undefined
    ? null
    : unique(String(flags.files).split(',').map(normalizePath).filter(Boolean));

  return withLock(() => {
    const board = loadBoard();
    const lease = board.chats[chat];
    if (!lease) {
      console.log(`Аренды у чата ${chat} нет — освобождать нечего.`);
      return 0;
    }
    if (!files) {
      delete board.chats[chat];
      saveJson(boardFile(), board);
      console.log(`Освобождено всё: ${chat}`);
      return 0;
    }
    const before = lease.files.length;
    lease.files = lease.files.filter(
      (held) => !files.some((want) => filesIntersect(want, held)),
    );
    if (!lease.files.length) delete board.chats[chat];
    saveJson(boardFile(), board);
    console.log(`Освобождено: ${before - (board.chats[chat]?.files.length || 0)} из ${before} (чат ${chat})`);
    return 0;
  });
}

function nextFreeVersion(last, reserved) {
  const [major, minor, patch] = last.split('.').map(Number);
  let candidate = patch;
  for (;;) {
    candidate += 1;
    const version = `${major}.${minor}.${candidate}`;
    if (!(version in reserved)) return version;
  }
}

function cmdVersion(flags) {
  const peek = Boolean(flags.peek);
  const chat = typeof flags.chat === 'string' ? flags.chat.trim() : '';
  if (!peek && !chat) throw new Error('нужен --chat NAME (или --peek, чтобы только посмотреть)');

  return withLock(() => {
    const data = loadVersions();
    if (peek) {
      console.log(nextFreeVersion(data.last, data.reserved));
      return 0;
    }
    // Один чат получает один и тот же зарезервированный номер повторно.
    for (const [version, holder] of Object.entries(data.reserved)) {
      if (holder === chat) {
        console.log(version);
        return 0;
      }
    }
    const version = nextFreeVersion(data.last, data.reserved);
    data.last = version;
    data.reserved[version] = chat;
    saveJson(versionsFile(), data);
    console.log(version);
    return 0;
  });
}

function cmdBoard() {
  const board = loadBoard();
  const data = loadVersions();
  const now = Date.now();
  const leases = Object.values(board.chats);
  const live = leases.filter((lease) => !leaseExpired(lease, now));
  const expired = leases.filter((lease) => leaseExpired(lease, now));

  const lines = ['## Доска работ'];
  if (!leases.length) {
    lines.push('', 'Свободно — активных аренд нет.');
  }
  if (live.length) {
    lines.push('');
    for (const lease of live) {
      lines.push(
        `- **${lease.chat}** — ${lease.task || '—'} · файлы: \`${lease.files.join('`, `')}\``
        + ` · жив ${minutesAgo(leaseAliveAt(lease), now)} · TTL ${leaseTtl(lease)} мин`,
      );
    }
  }
  if (expired.length) {
    lines.push('', 'Просрочено (не блокирует, снимется при следующем claim):');
    for (const lease of expired) {
      lines.push(`- ~~${lease.chat}~~ — ${lease.task || '—'} · \`${lease.files.join('`, `')}\``);
    }
  }
  const reserved = Object.entries(data.reserved);
  if (reserved.length) {
    lines.push('', `Версии: ${reserved.map(([version, chat]) => `${version} (${chat})`).join(', ')}`);
  }
  console.log(lines.join('\n'));
  return 0;
}

// ---------------------------------------------------------------- запуск

function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  switch (command) {
    case 'status':
      return cmdStatus(flags);
    case 'claim':
      return cmdClaim(flags);
    case 'heartbeat':
      return cmdHeartbeat(flags);
    case 'release':
      return cmdRelease(flags);
    case 'version':
      return cmdVersion(flags);
    case 'board':
      return cmdBoard();
    case undefined:
    case 'help':
    case '--help':
      console.log('Команды: status [--json] | claim | heartbeat | release | version [--peek] | board');
      return 0;
    default:
      console.error(`Неизвестная команда: ${command}`);
      return 1;
  }
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(error.message || String(error));
  process.exitCode = 1;
}
