// Аренда файлов между чатами OpenCode — вся логика без самого OpenCode.
//
// Модуль нарочно не импортирует ничего из @opencode/plugin: его можно
// запускать и тестировать обычным node --test. Плагин (index.js) только
// регистрирует хуки и передаёт события сюда.
//
// Формат доски совпадает с tools/team-board.mjs:
//   { "chats": { "<ключ чата>": { chat, name, sessionID, task, files,
//                                 claimedAt, heartbeatAt, ttl } } }
// Ключ чата — идентификатор сессии OpenCode (он уникален), а поле name —
// человекочитаемый заголовок сессии для сообщений и команды status.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

export const DEFAULT_TTL_MINUTES = 45; // столько живёт аренда без продления
export const MAX_CHAT_NAME = 60; // длиннее заголовок чата не показываем

const LOCK_STALE_MS = 30_000; // замок старше 30 секунд считаем брошенным
const LOCK_WAIT_MS = 2_000; // дольше не ждём: лучше пропустить проверку
const TITLE_TIMEOUT_MS = 500; // запрос заголовка сессии не должен тормозить правку
const TASK_TEXT = 'не указана'; // плагин не знает задачу чата
const EDIT_TOOLS = new Set(['edit', 'write', 'patch']);

// ---------------------------------------------------------------- пути

// Приводим путь к одному виду: прямые слэши, без ./ и двойных слэшей.
// Каталог сохраняет завершающий «/» — он пересекается со всем внутри.
export function normalizePath(input) {
  let raw = String(input ?? '').trim();
  if (raw.startsWith('file://')) raw = raw.slice('file://'.length);
  raw = raw.replace(/\\/g, '/');
  const isDir = raw.endsWith('/');
  const parts = raw.split('/').filter((seg) => seg !== '' && seg !== '.');
  let out = parts.join('/');
  if (isDir && out !== '') out += '/';
  // Абсолютный путь начинался со слэша — возвращаем его.
  if (raw.startsWith('/') && out !== '') out = `/${out}`;
  return out;
}

// Путь внутри каталога сессии записываем относительно него: у двух чатов в
// разных worktree одного репозитория тогда совпадает одна и та же запись
// («working-test/src/tabel.js»), и доска ловит пересечение.
export function boardPath(absolute, directory) {
  const file = normalizePath(absolute);
  const base = normalizePath(directory);
  if (!file || !base || !base.startsWith('/')) return file;
  // «/» не считаем каталогом проекта: иначе срежется первый сегмент пути.
  if (base.split('/').filter(Boolean).length < 2) return file;
  const baseDir = base.endsWith('/') ? base : `${base}/`;
  if (!file.startsWith(baseDir)) return file;
  return file.slice(baseDir.length);
}

// Пересечение: равные пути, каталог и всё внутри него, файл и одноимённый каталог.
export function filesIntersect(a, b) {
  if (a === b) return true;
  if (a.endsWith('/') && b.startsWith(a)) return true;
  if (b.endsWith('/') && a.startsWith(b)) return true;
  const aBase = a.endsWith('/') ? a.slice(0, -1) : a;
  const bBase = b.endsWith('/') ? b.slice(0, -1) : b;
  if (aBase === bBase) return true;
  // Один и тот же файл могут записать по-разному: чат через tools/team-board.mjs
  // пишет путь относительно репозитория, плагин — путь сессии. Сопоставляем
  // хвосты, но только если короткий путь содержит хотя бы две части
  // (иначе «index.html» блокировал бы любой index.html в проекте).
  const short = aBase.length <= bBase.length ? aBase : bBase;
  const long = short === aBase ? bBase : aBase;
  if (!short) return false;
  if (short.split('/').filter(Boolean).length < 2) return false;
  return long.endsWith(`/${short}`);
}

// ---------------------------------------------------------------- настройки

// SAMOSVAL_TEAM_LEASE=off полностью выключает проверки.
export function isLeaseDisabled(env = process.env) {
  const value = String(env?.SAMOSVAL_TEAM_LEASE ?? '').trim().toLowerCase();
  return value === 'off' || value === '0' || value === 'false' || value === 'no';
}

// Какие пути вообще трогаем. По умолчанию — только те, где в пути есть
// «samosval», чтобы не блокировать чужие проекты. Рабочие копии Samosval
// живут ещё и в каталоге worktree самого OpenCode, поэтому второй маркер —
// «opencode/worktree». Свои маркеры можно перечислить через запятую в
// SAMOSVAL_TEAM_PATH_MARKERS (они добавляются к этим двум).
export function pathMarkers(env = process.env) {
  const extra = String(env?.SAMOSVAL_TEAM_PATH_MARKERS ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return ['samosval', 'opencode/worktree', ...extra];
}

// Путь ресурса может быть относительным (внутри проекта OpenCode отдаёт
// пути относительно каталога сессии). Сначала приклеиваем каталог, потом
// проверяем маркеры.
export function resolveResourcePath(resource, directory) {
  const raw = normalizePath(resource);
  if (!raw) return '';
  if (raw.startsWith('/') || !directory) return raw;
  return normalizePath(`${normalizePath(directory)}/${raw}`);
}

export function isTrackedPath(input, env = process.env) {
  const normalized = normalizePath(input).toLowerCase();
  if (!normalized) return false;
  return pathMarkers(env).some((marker) => normalized.includes(marker));
}

export function boardDirectory(env = process.env, override) {
  if (typeof override === 'string' && override.trim()) return override.trim();
  const fromEnv = String(env?.SAMOSVAL_TEAM_BOARD_DIR ?? '').trim();
  return fromEnv || '/home/iluxa/samosval-team';
}

// ---------------------------------------------------------------- чат и текст

export function chatName(title, sessionID) {
  const text = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return String(sessionID ?? '');
  return text.slice(0, MAX_CHAT_NAME);
}

function clock(stamp) {
  const date = new Date(stamp);
  if (!stamp || Number.isNaN(date.getTime())) return '—';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

// Текст отказа: что занято, кем, с какой задачей и когда взято.
export function conflictMessage(conflict) {
  const who = conflict?.name || 'другой чат';
  const task = conflict?.task || TASK_TEXT;
  const at = clock(conflict?.claimedAt);
  const file = conflict?.path || 'файл';
  return `Файл ${file} сейчас правит чат ${who} (задача: ${task}, взял в ${at}). Подожди или возьми другую задачу.`;
}

// ---------------------------------------------------------------- доска

function boardFile(dir) {
  return path.join(dir, 'board.json');
}

function lockFile(dir) {
  return path.join(dir, '.lock');
}

// Битый, пустой или отсутствующий файл не должен ронять проверку.
export function loadBoard(dir) {
  let data = null;
  try {
    const text = fs.readFileSync(boardFile(dir), 'utf8');
    if (text.trim()) data = JSON.parse(text);
  } catch {
    data = null;
  }
  const board = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  if (!board.chats || typeof board.chats !== 'object' || Array.isArray(board.chats)) {
    board.chats = {};
  }
  for (const lease of Object.values(board.chats)) {
    if (!lease || typeof lease !== 'object') continue;
    if (!Array.isArray(lease.files)) lease.files = [];
    lease.files = lease.files.map(normalizePath).filter(Boolean);
  }
  return board;
}

export function saveBoard(dir, board) {
  fs.mkdirSync(dir, { recursive: true });
  const file = boardFile(dir);
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(board, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

// Синхронная пауза без внешних зависимостей (как в tools/team-board.mjs).
function sleepSync(ms) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(cell, 0, 0, ms);
}

// Изменение доски под файловым замком: open с флагом 'wx' атомарен.
function withLock(dir, fn) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = lockFile(dir);
  const started = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      fs.closeSync(fd);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const stat = fs.statSync(lock);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          try {
            fs.unlinkSync(lock);
          } catch {
            // замок уже снял кто-то другой — просто пробуем снова
          }
          continue;
        }
      } catch {
        // замок исчез между проверкой и stat — повторяем
      }
      if (Date.now() - started > LOCK_WAIT_MS) {
        throw new Error('замок доски занят');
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

function leaseTtl(lease) {
  const ttl = Number(lease?.ttl);
  return Number.isFinite(ttl) && ttl > 0 ? ttl : DEFAULT_TTL_MINUTES;
}

function leaseAliveAt(lease) {
  const stamp = Date.parse(lease?.heartbeatAt || lease?.claimedAt || '');
  return Number.isFinite(stamp) ? stamp : 0;
}

export function leaseExpired(lease, now = Date.now()) {
  return now - leaseAliveAt(lease) > leaseTtl(lease) * 60_000;
}

function unique(list) {
  return [...new Set(list)];
}

// ---------------------------------------------------------------- аренда

// Запись пути в аренде: строка либо { path, display }.
// path — по нему ищем пересечение, display — что показать в сообщении.
function entryPath(entry) {
  return normalizePath(typeof entry === 'string' ? entry : entry?.path);
}

function entryDisplay(entry) {
  if (typeof entry === 'string') return normalizePath(entry);
  return normalizePath(entry?.display || entry?.path);
}

// Проверяем пути и, если они свободны, молча берём их на этот чат.
// Возвращаем { conflict: null, claimed } либо { conflict: {...}, claimed: [] }.
export function checkAndClaim(options) {
  const {
    dir,
    sessionID,
    name,
    task,
    paths,
    now = Date.now(),
    ttlMinutes = DEFAULT_TTL_MINUTES,
  } = options;

  const wanted = [];
  const displays = new Map();
  for (const entry of paths) {
    const key = entryPath(entry);
    if (!key) continue;
    if (!displays.has(key)) {
      wanted.push(key);
      displays.set(key, entryDisplay(entry) || key);
    }
  }
  if (!wanted.length) return { conflict: null, claimed: [] };

  return withLock(dir, () => {
    const board = loadBoard(dir);

    // Просроченные аренды не блокируют — убираем их сразу.
    for (const [key, lease] of Object.entries(board.chats)) {
      const ownerSessionID = lease.sessionID || key;
      if (ownerSessionID !== sessionID && leaseExpired(lease, now)) delete board.chats[key];
    }

    for (const [key, lease] of Object.entries(board.chats)) {
      const ownerSessionID = lease.sessionID || key;
      if (ownerSessionID === sessionID) continue;
      for (const want of wanted) {
        const held = lease.files.find((file) => filesIntersect(want, file));
        if (!held) continue;
        return {
          claimed: [],
          conflict: {
            path: displays.get(want) || want,
            held,
            chat: key,
            name: lease.name || lease.chat || key,
            task: lease.task || '',
            claimedAt: lease.claimedAt || lease.heartbeatAt || '',
          },
        };
      }
    }

    const stamp = new Date(now).toISOString();
    const existing = board.chats[sessionID];
    if (existing) {
      existing.files = unique([...existing.files, ...wanted]);
      existing.chat = name;
      existing.name = name;
      existing.sessionID = sessionID;
      if (task) existing.task = task;
      existing.ttl = ttlMinutes;
      existing.heartbeatAt = stamp;
      existing.claimedAt = existing.claimedAt || stamp;
    } else {
      board.chats[sessionID] = {
        chat: name,
        name,
        sessionID,
        task: task || '',
        files: wanted,
        claimedAt: stamp,
        heartbeatAt: stamp,
        ttl: ttlMinutes,
      };
    }
    saveBoard(dir, board);
    return { conflict: null, claimed: wanted };
  });
}

// Продлить аренду чата: обновляем отметку времени. Нет аренды — не беда.
export function heartbeatLease(options) {
  const { dir, sessionID, now = Date.now() } = options;
  if (!sessionID) return false;
  return withLock(dir, () => {
    const board = loadBoard(dir);
    const lease = board.chats[sessionID];
    if (!lease) return false;
    lease.heartbeatAt = new Date(now).toISOString();
    saveBoard(dir, board);
    return true;
  });
}

// ---------------------------------------------------------------- плагин

// Ограничиваем ожидание ответа OpenCode, чтобы не тормозить правку файла.
export function withTimeout(promise, timeoutMs) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('таймаут')), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Собираем страж аренды: два обработчика — перед правкой и после инструмента.
// Любая ошибка (нет каталога, битый JSON, нет прав) не блокирует работу:
// effect не меняем, ошибку пишем в stderr один раз.
export function createLeaseGuard(options = {}) {
  const env = options.env ?? process.env;
  const fixedDir = options.boardDir;
  const now = options.now ?? (() => Date.now());
  const getSession = options.getSession; // async (sessionID) => { title, directory }
  const warn = options.warn ?? ((text) => process.stderr.write(`${text}\n`));
  let warned = false;

  const report = (error) => {
    if (warned) return;
    warned = true;
    try {
      warn(`[team-lease] доска аренды недоступна, проверки отключены: ${error?.message || error}`);
    } catch {
      // даже запись в stderr не должна ломать работу
    }
  };

  const describeSession = async (sessionID) => {
    try {
      if (typeof getSession !== 'function') return { title: undefined, directory: undefined };
      const info = await withTimeout(getSession(sessionID), TITLE_TIMEOUT_MS);
      return {
        title: typeof info?.title === 'string' ? info.title : undefined,
        directory: typeof info?.directory === 'string' ? info.directory : undefined,
      };
    } catch {
      return { title: undefined, directory: undefined };
    }
  };

  return {
    // Хук разрешений: чужой живой чат держит файл — отказ с понятным текстом.
    async evaluate(event) {
      if (isLeaseDisabled(env)) return;
      if (!event || (event.action !== 'edit' && event.action !== 'write')) return;
      if (typeof event.sessionID !== 'string' || !event.sessionID) return;

      const resources = Array.isArray(event.resources) ? event.resources : [];
      if (!resources.length) return;

      try {
        const session = await describeSession(event.sessionID);
        const entries = [];
        for (const resource of resources) {
          if (typeof resource !== 'string') continue;
          const absolute = resolveResourcePath(resource, session.directory);
          if (!absolute || !isTrackedPath(absolute, env)) continue;
          // В доске путь храним относительно каталога сессии: тогда записи
          // чатов из разных worktree одного репозитория совпадают.
          entries.push({ path: boardPath(absolute, session.directory), display: absolute });
        }
        if (!entries.length) return;

        const result = checkAndClaim({
          dir: boardDirectory(env, fixedDir),
          sessionID: event.sessionID,
          name: chatName(session.title, event.sessionID),
          task: TASK_TEXT,
          paths: entries,
          now: now(),
        });
        if (result.conflict) {
          event.effect = 'deny';
          event.message = conflictMessage(result.conflict);
        }
      } catch (error) {
        report(error);
      }
    },

    // Хук инструментов: успешная правка продлевает аренду чата.
    async afterTool(event) {
      if (isLeaseDisabled(env)) return;
      if (!event || !EDIT_TOOLS.has(event.tool)) return;
      if (typeof event.sessionID !== 'string' || !event.sessionID) return;
      try {
        heartbeatLease({
          dir: boardDirectory(env, fixedDir),
          sessionID: event.sessionID,
          now: now(),
        });
      } catch (error) {
        report(error);
      }
    },
  };
}
