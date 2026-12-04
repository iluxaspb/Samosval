#!/usr/bin/env node
// Ручной запуск пачки готовых жалоб одной сессией (решение владельца
// 04.12.2026, спецификация
// docs/superpowers/specs/2026-12-04-bug-pack-run-design.md).
//
// Что делает: раз в минуту смотрит заявку в bug_runs (её создаёт кнопка
// «Запустить в работу» в админке). Заявки нет — проход заканчивается сразу,
// без сессии и без расхода моделей. Заявка есть — собирает все проверенные
// жалобы в ОДНУ сессию OpenCode в общей рабочей копии, следит за ней и пишет
// итог всем жалобам пачки. Если владелец поставил галочку «сразу выпускать»,
// сессия после зелёных проверок публикует тестовую версию.
//
// Почему отдельная служба, а не сервер API: сервер живёт в контейнере и не
// имеет доступа ни к OpenCode, ни к рабочей копии проекта. Параметры базы
// читаются так же, как у соседних служб (tools/bug-work.mjs,
// tools/bug-batch.mjs): из окружения контейнера через docker inspect, пароль
// не пишется ни в файлы, ни в лог.
//
// Запуск: systemd-таймер раз в минуту, `node tools/bug-pack.mjs --once`.
// Проверка без действий: `node tools/bug-pack.mjs --once --dry`.

import path from 'node:path';

import {
  createSession, promptSession, sessionState, sessionMessages, answerFrom, oc,
  reportBrief, parseCandidate, closeReadyReports, readRelease,
  publishTask, publishDecision, finishWork, failReport, liveRelease, closeReleasedRequests,
  NO_QUESTIONS, RESULT_FORMAT, isFinalAnswer, runStale,
} from './bug-work.mjs';

// Тесты пачки импортируют эти правила из bug-pack.mjs: держим один источник.
export {isFinalAnswer, runStale};
import {readConnection, loadPg} from './bug-batch.mjs';
import {readBugServiceState, readWorkSession, writeWorkSession} from '../server/src/bug-service-state.mjs';
import {
  claimTask, setTaskSession, releaseTask, readTaskLease, isLeaseActive,
} from './bug-task-lease.mjs';
import {recordBugEvent} from '../server/src/bug-events.mjs';
import {queueBugPush} from '../server/src/bug-push.mjs';
import {runRollbackPass} from './rollback-release.mjs';

const DRY = process.argv.includes('--dry');
const SERVICE_UID = 'service';
const SERVICE_NAME = 'Служба';
const WORK_SKILLS = ['systematic-debugging', 'test-driven-development', 'verification-before-completion'];
// Один чат на все жалобы и действия (жалоба №15, 04.12.2026). Имя постоянное:
// по нему владелец находит работу в списке сессий OpenCode.
export const BUG_CHAT_TITLE = 'Жалобы самосвалы';
// Итоговый ответ сессии может быть длинным: в карточку кладём только сводку,
// полный текст остаётся в сессии.
const NOTE_LIMIT = 1000;

function log(message) {
  const stamp = new Date().toLocaleTimeString('ru-RU', {hour12: false});
  console.log(`[${stamp}] ${message}`);
}

function firstLine(error) {
  const text = String(error?.stderr || error?.message || error || '').trim();
  return text.split('\n')[0].slice(0, 300);
}

// ───────────────────────── один чат и свежий ответ ─────────────────────────

// Сессия для задания: продолжаем сохранённый чат «Жалобы самосвалы», если он
// ещё существует; иначе создаём один новый и запоминаем. Так владелец видит
// одну ленту, а не десяток «Пачка жалоб» (жалоба №15).
export async function ensureWorkSession(pool, workspace, {api = null, create = createSession} = {}) {
  const saved = await readWorkSession(pool, workspace).catch(() => null);
  if (saved) {
    try {
      const get = typeof api === 'function' ? api : oc;
      await get('GET', `/api/session/${saved}`);
      return saved;
    } catch (error) {
      // Сессию удалили/архивировали — это не сбой: поднимем новый чат.
      if (!/HTTP 404/.test(String(error?.message || ''))) log(`чат ${saved} недоступен: ${firstLine(error)}`);
    }
  }
  const sessionId = await create(BUG_CHAT_TITLE);
  await writeWorkSession(pool, workspace, sessionId).catch(error =>
    log(`чат ${sessionId} не запомнен: ${firstLine(error)}`));
  return sessionId;
}

// Ответ только из свежих сообщений. В переиспользуемом чате прошлый итог
// остаётся в истории, и без отсечки служба приняла бы его за новый.
export function answerFromSince(messages, sinceMs) {
  const list = (Array.isArray(messages) ? messages : [])
    .filter(message => Number(message?.time?.created) > Number(sinceMs || 0));
  return answerFrom(list);
}

export function hasFresh(messages, sinceMs) {
  return (Array.isArray(messages) ? messages : [])
    .some(message => Number(message?.time?.created) > Number(sinceMs || 0));
}

// Уведомление о готовности/выпуске (жалоба №14): в тексте обязана быть версия,
// иначе владелец не понимает, что именно вышло и что ждёт его решения.
export async function notifyPackResult(pool, workspace, {eventKey, published, version, count}) {
  const n = Number(count) || 0;
  const v = String(version || '').trim();
  const label = v ? `Версия ${v}` : 'Обновление';
  const title = published ? `${label} выпущена` : `${label} ждёт вашего подтверждения`;
  const body = published
    ? `Жалоб: ${n}. ${v ? 'Версия ' + v + ' уже в тестовой версии.' : 'Обновление уже в тестовой версии.'}`
    : `Жалоб: ${n}. Исправления готовы — нажмите «Выпустить» в разделе «Жалобы».`;
  return queueBugPush(pool, {eventKey, title, body, workspaceId: workspace});
}

// ───────────────────────── тексты и чистые правила ─────────────────────────

// Заголовок сессии: по нему владелец находит работу в списке сессий OpenCode.
export function packTitle(count, at = new Date()) {
  const time = at.toLocaleTimeString('ru-RU', {hour: '2-digit', minute: '2-digit', hour12: false});
  return `Пачка жалоб: ${count} — ${time}`;
}

// Задание на всю пачку. Одна сессия правит все жалобы: список идёт подряд,
// чтобы агент видел общий контекст и не делал по сессии на жалобу.
export function packTask(reports, {release = false} = {}) {
  const list = Array.isArray(reports) ? reports.filter(Boolean) : [];
  const briefs = list.map(reportBrief).join('\n\n');
  const lines = [
    `Ты исправляешь пачку жалоб пользователя тестового канала «Самосвалы». В работе ${list.length} — это одна задача.`,
    '',
    briefs,
    '',
    'Это одна задача: исправь всё перечисленное.',
    '1) найди причину каждой (systematic-debugging), 2) сделай минимальные правки в стиле проекта,',
    '3) добавь тест на каждый исправленный случай (TDD), 4) прогони относящиеся тесты,',
    '5) собери тестовую сборку (tools/build-working-test.py) и прогони проверку (tools/verify-working-test.py).',
  ];
  if (release) {
    lines.push(
      'Владелец разрешил сразу выпустить исправления в тестовую версию.',
      'После зелёных проверок выполни штатную процедуру выпуска тестовой линии по правилам проекта:',
      'сборка, обязательные проверки, публикация в канал, сверка живого index/build-manifest/sw,',
      'отметка в release-history.js. Рабочую (production) версию и рабочую базу не трогай.',
      'Подтверди published:true только если публикация действительно прошла; иначе оставь false и напиши причину.',
    );
  } else {
    lines.push('Публикацию в тестовый канал не выполняй: её запустит владелец кнопкой «Выпустить».');
  }
  lines.push('', NO_QUESTIONS, '', RESULT_FORMAT);
  return lines.join('\n');
}

// Что записать жалобам по итогу сессии. Выпуск подтверждён — released,
// иначе ready («ждёт решения владельца»). Сбой сессии сюда не попадает:
// у него отдельная ветка с причиной.
export function finishPlan(candidate, {release = false} = {}) {
  const published = Boolean(candidate && candidate.published === true);
  if (release && published) return {status: 'released', workState: 'done', note: 'выпущено в тестовую версию', published: true};
  if (release && !published) return {status: 'ready', workState: 'done', note: 'работа готова, выпуск не подтверждён', published: false};
  return {status: 'ready', workState: 'done', note: 'исправление готово, ждёт решения владельца', published: false};
}

// ───────────────────────── база ─────────────────────────

async function readRun(pool, workspace) {
  try {
    const {rows} = await pool.query(
      `SELECT * FROM bug_runs WHERE workspace_id=$1 AND status IN ('queued','running')
        ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, created_at DESC LIMIT 1`,
      [workspace],
    );
    return rows[0] || null;
  } catch (error) {
    // Нет таблицы — заявок нет: отставшая миграция не должна ронять таймер
    // каждую минуту. Кнопка в админке в это время честно скажет про 056.
    if (error?.code === '42P01') return null;
    throw error;
  }
}

// Жалобы пачки: только те, что ещё живы и всё ещё проверены. Пропавшую или
// архивную жалобу молча пропускаем — она уже не работа.
async function readPackReports(pool, workspace, ids) {
  if (!Array.isArray(ids) || !ids.length) return [];
  const {rows} = await pool.query(
    `SELECT b.report_id, b.status, b.category, b.author_name, b.author_role, b.screen, b.screen_title,
            b.message, b.expected, b.notes, b.tech, b.version, b.build, b.diagnosis, b.candidate,
            b.work_state, b.work_stage,
            (SELECT count(*) FROM bug_reports n WHERE n.workspace_id=b.workspace_id
               AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
       FROM bug_reports b
      WHERE b.workspace_id=$1 AND b.report_id=ANY($2::text[])
        AND b.archived_at IS NULL AND b.quarantined_at IS NULL
      ORDER BY b.created_at, b.report_id`,
    [workspace, ids],
  );
  return rows;
}

async function closeRun(pool, workspace, run, status, note) {
  await pool.query(
    `UPDATE bug_runs SET status=$3, note=$4, finished_at=now()
      WHERE workspace_id=$1 AND run_id=$2 AND status IN ('queued','running')`,
    [workspace, run.run_id, status, String(note || '').slice(0, NOTE_LIMIT)],
  );
}

// Итог работы: всем жалобам пачки один и тот же статус. При подтверждённом
// выпуске дополнительно закрываются прочие готовые жалобы — сборка одна на
// всю копию, отдельно одну жалобу выпустить нельзя.
async function writePackResult(pool, workspace, reports, candidate, {release}) {
  let plan = finishPlan(candidate, {release});
  // Подтверждение агента проверяем живым каналом: «published:true» в ответе
  // ещё не значит, что сборка вышла (жалоба №11, 04.12.2026). Не совпало —
  // жалобы честно остаются «готово, ждёт выпуска» с причиной.
  if (plan.published) {
    const releaseInfo = readRelease();
    const live = await liveRelease({
      version: releaseInfo.version || candidate?.version || null,
      build: releaseInfo.build || candidate?.build || null,
    });
    if (!live.ok) {
      plan = finishPlan({...(candidate || {}), published: false}, {release});
      plan.note = `выпуск не подтверждён живой сверкой: ${live.reason}`.slice(0, 300);
    }
  }
  const at = new Date().toISOString();
  const ids = reports.map(report => report.report_id);
  await pool.query(
    `UPDATE bug_reports
        SET status=$3, work_state=$4, work_note=$5, candidate=$6::jsonb, updated_at=now()
      WHERE workspace_id=$1 AND report_id=ANY($2::text[])`,
    [workspace, ids, plan.status, plan.workState, plan.note, JSON.stringify(candidate || {})],
  );
  for (const report of reports) {
    try {
      await recordBugEvent(pool, {
        workspaceId: workspace,
        reportId: report.report_id,
        reportNumber: report.number,
        reportTitle: String(report.message || '').slice(0, 60),
        kind: plan.published ? 'released' : 'ready',
        title: plan.published ? 'Выпущено в тестовую версию' : 'Ждёт вашего решения',
        detail: String(candidate?.summary || plan.note).slice(0, NOTE_LIMIT),
        actorUid: SERVICE_UID,
        actorName: SERVICE_NAME,
      });
    } catch (error) {
      log(`жалоба №${report.number}: событие не записано — ${firstLine(error)}`);
    }
  }
  let closed = 0;
  if (plan.published) {
    const releaseInfo = readRelease();
    closed = await closeReadyReports(pool, workspace, {
      version: releaseInfo.version || candidate?.version || null,
      build: releaseInfo.build || candidate?.build || null,
      at,
    });
    // Жалобы, по которым владелец уже нажимал «Выпустить», тоже исполнены этой
    // публикацией: сборка одна на копию (жалоба №11).
    await closeReleasedRequests(pool, workspace, {
      version: releaseInfo.version || candidate?.version || null,
      build: releaseInfo.build || candidate?.build || null,
      at,
    });
  }
  return {...plan, closed};
}

// ───────────────────── выпуск по кнопке «Выпустить» ─────────────────────

// Запрос выпуска ждёт исполнения: владелец нажал «Выпустить», но публикация
// ещё не подтверждена. Раньше такие запросы исполняла служба samosval-bug-work,
// у которой выключен таймер, — и нажатие оставалось без последствий навсегда
// (жалоба №11, 04.12.2026). Теперь их берёт работающая служба пачек.
// Упавший выпуск сами не повторяем: это дорогая сессия, повтор ставит владелец
// кнопкой «Повторить выпуск».
export function publishRequestDue(report) {
  const publish = report && report.decision && typeof report.decision === 'object' ? report.decision.publish : null;
  if (!publish || typeof publish !== 'object') return false;
  if (publish.requested !== true || publish.done === true) return false;
  return publish.state !== 'failed';
}

async function readPublishRequest(pool, workspace) {
  try {
    const {rows} = await pool.query(
      `SELECT b.report_id, b.status, b.message, b.expected, b.notes, b.tech, b.version, b.build,
              b.diagnosis, b.candidate, b.decision, b.work_state, b.work_session_id,
              (SELECT count(*) FROM bug_reports n WHERE n.workspace_id=b.workspace_id
                 AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
         FROM bug_reports b
        WHERE b.workspace_id=$1 AND b.status='released' AND b.archived_at IS NULL
          AND b.kind<>'plan' AND b.quarantined_at IS NULL
          AND (b.decision->'publish'->>'requested')='true'
          AND coalesce(b.decision->'publish'->>'done','false')<>'true'
          AND coalesce(b.decision->'publish'->>'state','')<>'failed'
        ORDER BY b.updated_at
        LIMIT 1`,
      [workspace],
    );
    return rows[0] || null;
  } catch (error) {
    // Нет таблицы — запросов нет: отставшая миграция не должна ронять таймер.
    if (error?.code === '42P01') return null;
    throw error;
  }
}

// Заголовок сессии выпуска: по нему владелец находит её в списке сессий.
export function publishTitle(number, at = new Date()) {
  const time = at.toLocaleTimeString('ru-RU', {hour: '2-digit', minute: '2-digit', hour12: false});
  return `Выпуск по жалобе №${number} — ${time}`;
}

// Слот задачи занимает именно выпуск: публикация правит ту же рабочую копию,
// что и пачка, поэтому две сессии одновременно не запускаются.
async function startPublish(pool, workspace, report, {dry = DRY, api = null} = {}) {
  const service = await readBugServiceState(pool, workspace);
  if (service.paused) {
    log(`выпуск по жалобе №${report.number}: служба на паузе, запуск ждёт Play`);
    return {state: 'paused', reportId: report.report_id};
  }
  const lease = await readTaskLease(pool, workspace);
  if (isLeaseActive(lease)) {
    log(`выпуск по жалобе №${report.number}: слот занят (${lease.state}), жду`);
    return {state: 'busy', reportId: report.report_id};
  }
  if (dry) {
    log(`[dry] поднял бы сессию выпуска по жалобе №${report.number}`);
    return {state: 'would-start-publish', reportId: report.report_id};
  }
  const claim = await claimTask(pool, workspace, {
    taskKey: `publish:${report.report_id}`,
    kind: 'publish',
    reportIds: [report.report_id],
  });
  if (!claim.won) {
    log(`выпуск по жалобе №${report.number}: слот занят другим процессом`);
    return {state: 'busy', reportId: report.report_id};
  }
  let sessionId = null;
  let prompted = false;
  // Время начала задания: в общем чате прошлый ответ не должен стать итогом.
  const mark = Date.now();
  try {
    sessionId = await ensureWorkSession(pool, workspace, {api});
    const saved = await setTaskSession(pool, workspace, claim.fencingToken, sessionId);
    if (!saved.updated) {
      await apiInterrupt(api, sessionId);
      throw new Error('слот задачи уже принадлежит другому процессу');
    }
    await promptSession(sessionId, publishTask(report), ['verification-before-completion']);
    prompted = true;
  } catch (error) {
    const reason = firstLine(error);
    if (sessionId && !prompted) await apiInterrupt(api, sessionId);
    await releaseTask(pool, workspace, claim.fencingToken, `выпуск не запустился: ${reason}`.slice(0, 300))
      .catch(releaseError => log(`выпуск по жалобе №${report.number}: слот не освобождён — ${firstLine(releaseError)}`));
    await failReport(pool, workspace, report, `выпуск не запустился: ${reason}`, 'publish');
    log(`выпуск по жалобе №${report.number}: не запустился — ${reason}`);
    return {state: 'failed', reportId: report.report_id, reason};
  }
  await pool.query(
    `UPDATE bug_reports SET work_state='running', work_session_id=$3, work_note='выпускается',
            decision=$4::jsonb, updated_at=now()
      WHERE workspace_id=$1 AND report_id=$2`,
    [workspace, report.report_id, sessionId,
      JSON.stringify(publishDecision(report, {state: 'building', mark}))],
  );
  try {
    await recordBugEvent(pool, {
      workspaceId: workspace,
      reportId: report.report_id,
      reportNumber: report.number,
      reportTitle: String(report.message || '').slice(0, 60),
      kind: 'release_building',
      title: 'Выпуск идёт',
      detail: 'сборка, проверки и публикация в тестовую версию',
      actorUid: SERVICE_UID,
      actorName: SERVICE_NAME,
    });
  } catch (error) {
    log(`выпуск по жалобе №${report.number}: событие не записано — ${firstLine(error)}`);
  }
  log(`выпуск по жалобе №${report.number}: сессия ${sessionId}`);
  return {state: 'started-publish', reportId: report.report_id, sessionId};
}

// Слот выпуска освобождает только тот, кто его занял: чужие задачи не трогаем.
async function releasePublishLease(pool, workspace) {
  const lease = await readTaskLease(pool, workspace).catch(() => null);
  if (lease && lease.kind === 'publish' && isLeaseActive(lease)) {
    await releaseTask(pool, workspace, lease.fencing_token, 'выпуск завершён').catch(() => {});
  }
}

async function pollPublish(pool, workspace, report, {dry = DRY, api = null} = {}) {
  let state;
  try {
    state = await sessionState(report.work_session_id);
  } catch (error) {
    log(`выпуск по жалобе №${report.number}: состояние сессии недоступно — ${firstLine(error)}`);
    return {state: 'unreachable', reportId: report.report_id};
  }
  if (state.busy) {
    log(`выпуск по жалобе №${report.number}: сессия работает`);
    return {state: 'publishing', reportId: report.report_id};
  }
  // Исхода нет — не выдумываем ни «выпущено», ни провал.
  if (state.terminal !== true) {
    log(`выпуск по жалобе №${report.number}: исход не подтверждён, жду`);
    return {state: 'waiting', reportId: report.report_id};
  }
  let text;
  const mark = Number(report && report.decision && report.decision.publish && report.decision.publish.mark) || 0;
  try {
    const messages = await sessionMessages(report.work_session_id);
    // В общем чате прошлый ответ остаётся в истории: без свежего сообщения
    // исход нового задания ещё не наступил, даже если сессия уже завершалась.
    if (mark && !hasFresh(messages, mark)) {
      log(`выпуск по жалобе №${report.number}: нового ответа пока нет, жду`);
      return {state: 'waiting', reportId: report.report_id};
    }
    text = answerFromSince(messages, mark);
  } catch (error) {
    log(`выпуск по жалобе №${report.number}: сообщения не прочитаны — ${firstLine(error)}`);
    return {state: 'waiting', reportId: report.report_id};
  }
  if (state.succeeded !== true) {
    const reason = `сессия выпуска завершилась с исходом ${state.outcome || 'неизвестно'}`;
    if (!dry) {
      await failReport(pool, workspace, report, reason, 'publish');
      await releasePublishLease(pool, workspace);
    }
    log(`выпуск по жалобе №${report.number}: ${reason}`);
    return {state: 'failed', reportId: report.report_id, reason};
  }
  // Жалоба №30–31: без итогового блока выпуск не подтверждён — ждём, а не
  // объявляем провал по тексту середины работы.
  if (!isFinalAnswer(text)) {
    log(`выпуск по жалобе №${report.number}: итогового ответа пока нет, жду`);
    return {state: 'waiting', reportId: report.report_id};
  }
  if (dry) {
    log(`[dry] записал бы итог выпуска по жалобе №${report.number}`);
    return {state: 'would-finish-publish', reportId: report.report_id};
  }
  // finishWork сам проверяет живую сборку канала и ставит done только по факту.
  const result = await finishWork(pool, workspace, report, text, 'publish');
  await releasePublishLease(pool, workspace);
  const outcome = result.released ? 'released' : result.failed ? 'failed' : 'waiting';
  log(`выпуск по жалобе №${report.number}: ${outcome}`);
  return {state: outcome, reportId: report.report_id};
}

// Проход без пачки: если владелец нажимал «Выпустить», запрос исполняется,
// а не ждёт выключенной службы.
export async function runPublishPass(pool, workspace, {dry = DRY, api = null} = {}) {
  const request = await readPublishRequest(pool, workspace);
  if (!request || !publishRequestDue(request)) return {state: 'idle'};
  if (request.work_state === 'running' && request.work_session_id) {
    return pollPublish(pool, workspace, request, {dry, api});
  }
  return startPublish(pool, workspace, request, {dry, api});
}

// ───────────────────────── один проход ─────────────────────────

export async function runPass(pool, workspace, {dry = DRY, api = null} = {}) {
  const run = await readRun(pool, workspace);
  if (!run) return runPublishPass(pool, workspace, {dry, api});

  // Выпуск, занявший слот, доводим первым (жалобы №20–22, 04.12.2026). Иначе
  // заявка пачки видит занятый слот и возвращает busy, результат выпуска никто
  // не забирает: слот не освобождается, а очередь ждёт вечно.
  const activeLease = await readTaskLease(pool, workspace);
  if (activeLease && activeLease.kind === 'publish' && isLeaseActive(activeLease)) {
    const published = await runPublishPass(pool, workspace, {dry, api});
    if (published.state !== 'idle') return published;
  }

  const reports = await readPackReports(pool, workspace, run.report_ids);
  // Пауза службы: заявка ждёт, сессия не поднимается. Уже идущую сессию
  // доводим — пауза останавливает новую работу, а не начатую.
  if (run.status === 'queued') {
    const service = await readBugServiceState(pool, workspace);
    if (service.paused) {
      log(`заявка ${run.run_id}: служба жалоб на паузе, запуск ждёт Play`);
      return {state: 'paused', runId: run.run_id};
    }
  }

  if (run.status === 'queued') {
    if (!reports.length) {
      if (!dry) await closeRun(pool, workspace, run, 'done', 'готовых жалоб не осталось');
      log(`заявка ${run.run_id}: готовых жалоб не осталось`);
      return {state: 'empty', runId: run.run_id};
    }
    // Общий слот задачи: если им занят одиночный проход, пачка ждёт
    // следующего тика. Две сессии в одной копии правили бы одни файлы.
    const lease = await readTaskLease(pool, workspace);
    if (isLeaseActive(lease)) {
      log(`заявка ${run.run_id}: слот занят (${lease.state}), жду`);
      return {state: 'busy', runId: run.run_id};
    }
    if (dry) {
      log(`[dry] заявка ${run.run_id}: поднял бы одну сессию на ${reports.length} жалоб, выпуск ${run.release_after ? 'сразу' : 'по кнопке'}`);
      return {state: 'would-start', runId: run.run_id, count: reports.length};
    }
    const claim = await claimTask(pool, workspace, {
      taskKey: `pack:${run.run_id}`,
      kind: 'pack',
      reportIds: reports.map(report => report.report_id),
    });
    if (!claim.won) {
      log(`заявка ${run.run_id}: слот занят другим процессом (${claim.reason || 'busy'})`);
      return {state: 'busy', runId: run.run_id};
    }
    // Пауза могла включиться между проверкой и claim: слот возвращаем, заявка
    // остаётся в очереди до Play.
    const pausedNow = await readBugServiceState(pool, workspace);
    if (pausedNow.paused) {
      await releaseTask(pool, workspace, claim.fencingToken, 'служба жалоб на паузе')
        .catch(error => log(`заявка ${run.run_id}: слот не освобождён — ${firstLine(error)}`));
      log(`заявка ${run.run_id}: пауза включена, запуск ждёт Play`);
      return {state: 'paused', runId: run.run_id};
    }
    let sessionId = null;
    let prompted = false;
    // Время начала задания в общем чате: прошлый ответ не должен стать итогом.
    const mark = Date.now();
    try {
      sessionId = await ensureWorkSession(pool, workspace, {api});
      const saved = await setTaskSession(pool, workspace, claim.fencingToken, sessionId);
      if (!saved.updated) {
        await apiInterrupt(api, sessionId);
        throw new Error('слот задачи уже принадлежит другому процессу');
      }
      await promptSession(sessionId, packTask(reports, {release: run.release_after === true}), WORK_SKILLS);
      prompted = true;
    } catch (error) {
      const reason = firstLine(error);
      if (sessionId && !prompted) await apiInterrupt(api, sessionId);
      if (!prompted) {
        await releaseTask(pool, workspace, claim.fencingToken, `запуск не удался: ${reason}`.slice(0, 300))
          .catch(releaseError => log(`заявка ${run.run_id}: слот не освобождён — ${firstLine(releaseError)}`));
        await pool.query(
          `UPDATE bug_reports SET work_state='failed', work_note=$3, updated_at=now()
            WHERE workspace_id=$1 AND report_id=ANY($2::text[])`,
          [workspace, reports.map(report => report.report_id), `запуск не удался: ${reason}`.slice(0, 300)],
        ).catch(() => {});
      }
      await closeRun(pool, workspace, run, 'failed', `запуск не удался: ${reason}`);
      log(`заявка ${run.run_id}: запуск не удался — ${reason}`);
      return {state: 'failed', runId: run.run_id, reason};
    }
    await pool.query(
      `UPDATE bug_runs SET status='running', session_id=$3, lease_token=$4, started_at=now(),
              session_mark=$6, note=$5
        WHERE workspace_id=$1 AND run_id=$2`,
      [workspace, run.run_id, sessionId, claim.fencingToken, `в работе ${reports.length}`, mark],
    );
    await pool.query(
      `UPDATE bug_reports SET status='working', work_state='running', work_session_id=$3,
              work_stage=NULL, work_note='работает', updated_at=now()
        WHERE workspace_id=$1 AND report_id=ANY($2::text[])`,
      [workspace, reports.map(report => report.report_id), sessionId],
    );
    log(`заявка ${run.run_id}: одна сессия ${sessionId} на ${reports.length} жалоб, выпуск ${run.release_after ? 'сразу' : 'по кнопке'}`);
    return {state: 'started', runId: run.run_id, sessionId, count: reports.length};
  }

  // running: опрашиваем сессию.
  if (!run.session_id) {
    await closeRun(pool, workspace, run, 'failed', 'у заявки нет сессии');
    return {state: 'failed', runId: run.run_id, reason: 'нет session_id'};
  }
  let state;
  try {
    state = await sessionState(run.session_id);
  } catch (error) {
    log(`заявка ${run.run_id}: состояние сессии недоступно — ${firstLine(error)}`);
    return {state: 'unreachable', runId: run.run_id};
  }
  if (state.busy) {
    log(`заявка ${run.run_id}: сессия работает`);
    return {state: 'running', runId: run.run_id};
  }
  // Слишком долго без итога: видимый провал лучше вечного «в работе».
  if (runStale(run)) {
    const reason = 'сессия не дала итоговый ответ за 6 часов';
    if (!dry) {
      await pool.query(
        `UPDATE bug_reports SET work_state='failed', work_note=$3, updated_at=now()
          WHERE workspace_id=$1 AND report_id=ANY($2::text[])`,
        [workspace, reports.map(report => report.report_id), reason],
      ).catch(() => {});
      await closeRun(pool, workspace, run, 'failed', reason);
      await releaseTask(pool, workspace, run.lease_token, reason).catch(() => {});
    }
    log(`заявка ${run.run_id}: ${reason}`);
    return {state: 'failed', runId: run.run_id, reason};
  }
  // Исхода нет — не выдумываем ни готово, ни провал: ждём следующего тика.
  if (state.terminal !== true) {
    log(`заявка ${run.run_id}: исход сессии не подтверждён, жду`);
    return {state: 'waiting', runId: run.run_id};
  }
  let messages;
  try {
    messages = await sessionMessages(run.session_id);
  } catch (error) {
    log(`заявка ${run.run_id}: сообщения не прочитаны — ${firstLine(error)}`);
    return {state: 'waiting', runId: run.run_id};
  }
  // Общий чат: сессия уже завершалась в прошлый раз, поэтому её outcome сам по
  // себе не итог. Ждём сообщение, созданное после начала этого задания.
  const mark = Number(run.session_mark) || new Date(run.created_at).getTime();
  if (!hasFresh(messages, mark)) {
    log(`заявка ${run.run_id}: нового ответа в чате пока нет, жду`);
    return {state: 'waiting', runId: run.run_id};
  }
  const text = answerFromSince(messages, mark);
  if (state.succeeded !== true) {
    const reason = `сессия завершилась с исходом ${state.outcome || 'неизвестно'}`;
    if (!dry) {
      await pool.query(
        `UPDATE bug_reports SET work_state='failed', work_note=$3, updated_at=now()
          WHERE workspace_id=$1 AND report_id=ANY($2::text[])`,
        [workspace, reports.map(report => report.report_id), reason.slice(0, 300)],
      ).catch(() => {});
      await closeRun(pool, workspace, run, 'failed', reason);
      await releaseTask(pool, workspace, run.lease_token, reason).catch(() => {});
    }
    log(`заявка ${run.run_id}: ${reason}`);
    return {state: 'failed', runId: run.run_id, reason};
  }
  if (!text.trim()) {
    log(`заявка ${run.run_id}: пустой ответ сессии, жду следующего прохода`);
    return {state: 'waiting', runId: run.run_id};
  }
  // Жалоба №30–31: текст середины работы — не итог. Без итогового блока заявка
  // ждёт, иначе жалоба получала «ждёт выпуска», пока её ещё правили.
  if (!isFinalAnswer(text)) {
    log(`заявка ${run.run_id}: итогового ответа в чате пока нет, жду`);
    return {state: 'waiting', runId: run.run_id};
  }
  const candidate = parseCandidate(text);
  if (dry) {
    log(`[dry] заявка ${run.run_id}: записал бы итог ${finishPlan(candidate, {release: run.release_after === true}).status}`);
    return {state: 'would-finish', runId: run.run_id};
  }
  const result = await writePackResult(pool, workspace, reports, candidate, {release: run.release_after === true});
  // Жалоба №14: владелец должен понимать по уведомлению, что вышло, а что ждёт
  // его решения. Версия берётся из собранной линии, а не из ответа агента.
  const releaseInfo = readRelease();
  await notifyPackResult(pool, workspace, {
    eventKey: `pack:${run.run_id}`,
    published: result.published === true,
    version: releaseInfo.version || candidate?.version || '',
    count: reports.length,
  }).catch(error => log(`заявка ${run.run_id}: уведомление о версии не поставлено — ${firstLine(error)}`));
  await closeRun(pool, workspace, run, 'done',
    result.published ? `выпущено${candidate?.version ? ' ' + candidate.version : ''}`
      : result.note + (result.closed ? `; закрыто готовых: ${result.closed}` : ''));
  await releaseTask(pool, workspace, run.lease_token, 'пачка завершена').catch(() => {});
  log(`заявка ${run.run_id}: готово — ${result.status}${result.published ? ', выпущено' : ''}`);
  return {state: 'done', runId: run.run_id, status: result.status, published: result.published};
}

async function apiInterrupt(api, sessionId) {
  if (!sessionId) return;
  if (typeof api === 'function') {
    await api('POST', `/api/session/${sessionId}/interrupt`, {}).catch(() => {});
    return;
  }
  await oc('POST', `/api/session/${sessionId}/interrupt`, {}).catch(() => {});
}

async function main() {
  const conn = await readConnection();
  const {Pool} = await loadPg();
  const pool = new Pool({host: conn.host, port: conn.port, database: conn.database, user: conn.user, password: conn.password, max: 3});
  try {
    // Откат версии (жалоба №50): тот же таймер, отдельного сервиса нет.
    const rolled = await runRollbackPass(pool, conn.workspace, {dry: DRY});
    if (rolled.state !== 'idle') {
      log(`откат: ${rolled.state}${rolled.requestId ? ' — ' + rolled.requestId : ''}${rolled.reason ? ' · ' + rolled.reason : ''}`);
    }
    const result = await runPass(pool, conn.workspace);
    if (result.state === 'idle') log('заявок нет');
    else if (result.state === 'started') log(`итог прохода: пачка ${result.count} жалоб в сессии ${result.sessionId}`);
    else log(`итог прохода: ${result.state}${result.reason ? ' — ' + result.reason : ''}`);
  } finally {
    await pool.end().catch(() => {});
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (invokedDirectly) {
  main().catch(error => {
    log(`ошибка: ${firstLine(error)}`);
    process.exitCode = 1;
  });
}
