import {createHash, randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

// Автоловля ошибок сервера (задача 2026-12-02, часть 2).
//
// Зачем: сбой сервера раньше жил только в journalctl — владелец узнавал о нём,
// когда кто-то из бригады звонил и говорил «не работает». Теперь каждая
// серверная ошибка сама становится обычной жалобой в админке 🐞, но с двумя
// предохранителями:
//
// 1. Дедупликация по отпечатку. Одна и та же ошибка (то же место, тот же код,
//    та же первая строка сообщения) создаёт жалобу один раз. Повторы только
//    увеличивают счётчик в `server_error_marks` — иначе одна упавшая таблица
//    за минуту завалила бы админку сотней одинаковых карточек.
// 2. Потолок 20 новых жалоб в час. Если сломалось сразу много разного,
//    владелец получает двадцать карточек, а не двести; остальное продолжает
//    считаться счётчиками и появится в следующем часе.
//
// Чего здесь нет и не должно быть: тел запросов, токенов, паролей и имён
// людей. В жалобу уходят только место ошибки, код, первые 900 символов
// сообщения и первые 300 символов стека. Секреты вырезаются регулярным
// выражением ещё до записи.
//
// Любая ошибка внутри самого модуля не должна ронять запрос: все исключения
// ловятся, в журнал идёт только код. Сервер продолжает отвечать.

const WS = process.env.WORKSPACE_ID || 'main_workspace';
const HOURLY_CAP = 20;
const MESSAGE_MAX = 900;
const STACK_MAX = 300;
const WHERE_MAX = 60;

const HERE = path.dirname(fileURLToPath(import.meta.url));

// Первая строка сообщения — по ней считается отпечаток и строится текст.
// Отдельная функция, потому что её проверяет тест: от неё зависит, склеятся
// ли две одинаковые ошибки в одну жалобу.
export function firstLine(value) {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
  const line = text.split(/\r?\n/, 1)[0] || '';
  return line.trim();
}

// Секреты и тела запросов в текст жалобы не попадают. Порядок важен: сначала
// явные пары «ключ=значение», потом длинные непрозрачные строки (токены), потом
// query-часть адресов. Числа и обычные слова не трогаем — иначе от ошибки
// ничего не останется.
export function cleanErrorText(value) {
  let text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
  text = text.replace(/\b(bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 ***');
  text = text.replace(
    /\b(password|passwd|pwd|token|secret|authorization|api[_-]?key|refresh[_-]?token|access[_-]?token)\b\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    '$1=***');
  // Длинная строка без пробелов — почти всегда ключ или подпись.
  text = text.replace(/[A-Za-z0-9+/=_-]{40,}/g, '***');
  // Query-часть адреса: в ней бывают токены и личные данные. Чистим и полные
  // адреса, и пути API (`/api/v1/bugs?token=...`), иначе токен остался бы в
  // тексте жалобы просто потому, что адрес относительный.
  text = text.replace(/((?:https?:\/\/|\/)[^\s?#]*)\?[^\s]*/gi, '$1');
  return text;
}

// Текст ошибки для человека: код (если есть) плюс первая строка сообщения,
// очищенная от секретов и обрезанная до 900 символов.
export function errorText(error) {
  if (!error) return 'неизвестная ошибка';
  const code = typeof error.code === 'string' && error.code ? error.code : '';
  const name = typeof error.name === 'string' && error.name && error.name !== 'Error' ? error.name : '';
  const line = firstLine(error.message !== undefined ? error.message : error);
  const head = [code, name].filter(Boolean).join(' ');
  const body = cleanErrorText(line);
  const text = [head, body].filter(Boolean).join(': ') || 'неизвестная ошибка';
  return text.slice(0, MESSAGE_MAX);
}

// Отпечаток: место + код (или имя) + первая строка сообщения. Числа в тексте
// не выкидываем — код ошибки и номер строки как раз и различают причины, — но
// чистим от секретов, чтобы один и тот же отпечаток не зависел от токена.
export function fingerprint(where, error) {
  const place = String(where || '').slice(0, WHERE_MAX);
  const code = String(error?.code || error?.name || '');
  const line = cleanErrorText(firstLine(error?.message !== undefined ? error.message : error)).slice(0, 200);
  return createHash('sha256').update(place + '|' + code + '|' + line).digest('hex');
}

// Текст жалобы: `[авто] сервер: <where>: <сообщение>`. Пометка «[авто]» нужна
// админке и человеку: это не живая жалоба, а автоловля.
export function reportMessage(where, error) {
  const place = String(where || '').slice(0, WHERE_MAX) || 'server';
  return ('[авто] сервер: ' + place + ': ' + errorText(error)).slice(0, MESSAGE_MAX + 60);
}

// Технические данные жалобы. Версия и сборка тестового канала читаются из
// build-manifest.json, если он рядом (в рабочей копии), иначе из окружения.
// В контейнере API файла нет — тогда поля пустые, а не выдуманные.
let cachedBuild = null;
export function buildInfo() {
  if (cachedBuild) return cachedBuild;
  const info = {
    version: String(process.env.WORKING_TEST_VERSION || ''),
    build: String(process.env.WORKING_TEST_BUILD || '')
  };
  if (!info.version || !info.build) {
    try {
      const raw = JSON.parse(readFileSync(path.join(HERE, '..', '..', 'working-test', 'build-manifest.json'), 'utf8'));
      if (!info.version && typeof raw?.channel === 'string') {
        // channel = 'working-<версия>' — версия канала без префикса.
        info.version = raw.channel.replace(/^working-/, '');
      }
      if (!info.build && typeof raw?.version === 'string') info.build = raw.version;
    } catch { /* файла нет — оставляем пусто */ }
  }
  cachedBuild = info;
  return info;
}

// Технические данные в форме договора (bug-rules.normalizeTech): только
// известные поля, консоль из одной записи со стеком, сеть пустая.
export function techFor(error, extra = {}) {
  const info = buildInfo();
  const route = typeof extra.route === 'string' ? cleanErrorText(extra.route).slice(0, 200) : '';
  const stack = cleanErrorText(typeof error?.stack === 'string' ? error.stack : '').slice(0, STACK_MAX);
  return {
    version: info.version || undefined,
    build: info.build || undefined,
    channel: 'working-test',
    route: route || undefined,
    console: stack ? [{t: new Date().toISOString().slice(11, 16), s: 'error', x: stack}] : [],
    net: []
  };
}

// Новая жалоба сервера: та же форма, что у обычной жалобы, но автора-человека
// нет. report_id — 'bug_' + 32 hex, как у клиента (randomUUID без дефисов),
// чтобы админка и операции не различали источники.
export function serverReport(where, error, extra = {}) {
  return {
    reportId: 'bug_' + randomUUID().replace(/-/g, ''),
    uid: 'system',
    authorName: 'Сервер',
    authorRole: 'system',
    screen: 'server',
    screenTitle: 'Сервер',
    kind: 'error',
    message: reportMessage(where, error),
    tech: techFor(error, extra)
  };
}

const INSERT_MARK = `INSERT INTO server_error_marks(workspace_id,mark,"where",first_seen,last_seen,count,report_id)
 VALUES($1,$2,$3,now(),now(),1,NULL)
 ON CONFLICT (workspace_id,mark) DO NOTHING
 RETURNING mark`;
const TOUCH_MARK = `UPDATE server_error_marks SET count=count+1, last_seen=now()
 WHERE workspace_id=$1 AND mark=$2`;
const COUNT_NEW = `SELECT count(*)::int AS n FROM server_error_marks
 WHERE workspace_id=$1 AND first_seen > now() - interval '1 hour'`;
const SET_REPORT = `UPDATE server_error_marks SET report_id=$3 WHERE workspace_id=$1 AND mark=$2`;
const INSERT_REPORT = `INSERT INTO bug_reports(workspace_id,report_id,uid,author_name,author_role,
   screen,screen_title,kind,message,expected,tech,version,build,channel)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14)
 ON CONFLICT (workspace_id,report_id) DO NOTHING`;

// Запись одной ошибки. Возвращает короткий итог для журнала:
// {created:true,reportId} — первая встреча, {counted:true} — повтор,
// {capped:true} — новая, но час уже полон, {failed:true} — сломался сам sink.
export async function serverError(pool, where, error, extra = {}) {
  const place = String(where || 'server').slice(0, WHERE_MAX);
  let mark = '';
  try {
    mark = fingerprint(place, error);
  } catch { mark = ''; }
  if (!mark) return {failed: true};
  let client = null;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const fresh = await client.query(INSERT_MARK, [WS, mark, place]);
    if (!fresh.rowCount) {
      await client.query(TOUCH_MARK, [WS, mark]);
      await client.query('COMMIT');
      return {counted: true, mark};
    }
    // Первая встреча. Потолок считаем вместе с только что вставленной строкой:
    // двадцатая жалоба в час ещё создаётся, двадцать первая — нет.
    const n = Number((await client.query(COUNT_NEW, [WS])).rows?.[0]?.n) || 0;
    if (n > HOURLY_CAP) {
      await client.query('COMMIT');
      return {capped: true, mark};
    }
    const report = serverReport(place, error, extra);
    const tech = report.tech;
    await client.query(INSERT_REPORT, [WS, report.reportId, report.uid, report.authorName, report.authorRole,
      report.screen, report.screenTitle, report.kind, report.message, '', JSON.stringify(tech),
      tech.version || null, tech.build || null, tech.channel || null]);
    await client.query(SET_REPORT, [WS, mark, report.reportId]);
    await client.query('COMMIT');
    return {created: true, reportId: report.reportId, mark};
  } catch (failure) {
    try { if (client) await client.query('ROLLBACK'); } catch { /* соединение уже мертво */ }
    console.error('[error-sink] failed', failure?.code || failure?.name || 'unknown');
    return {failed: true};
  } finally {
    try { if (client) client.release(); } catch { /* пул уже закрыт */ }
  }
}

export const ERROR_SINK_LIMITS = Object.freeze({hourlyCap: HOURLY_CAP, messageMax: MESSAGE_MAX, stackMax: STACK_MAX});
