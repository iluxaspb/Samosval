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
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';

import {
  createSession, promptSession, sessionState, sessionMessages, answerFrom, oc,
  reportBrief, parseCandidate, closeReadyReports, readRelease,
  publishTask, publishDecision, finishWork, failReport, liveRelease, closeReleasedRequests,
  NO_QUESTIONS, RESULT_FORMAT, isFinalAnswer, runStale, attachShot,
} from './bug-work.mjs';

// Тесты пачки импортируют эти правила из bug-pack.mjs: держим один источник.
export {isFinalAnswer, runStale};
import {readConnection, loadPg} from './bug-batch.mjs';
import {readBugServiceState, readWorkSession, writeWorkSession, readBugMode, autoStartDue, BUG_MODE_V2} from '../server/src/bug-service-state.mjs';
import {
  claimTask, setTaskSession, releaseTask, readTaskLease, isLeaseActive,
} from './bug-task-lease.mjs';
import {recordBugEvent} from '../server/src/bug-events.mjs';
import {detectStage, publishEvent} from './bug-stages.mjs';
import {queueBugPush} from '../server/src/bug-push.mjs';
import {runRollbackPass} from './rollback-release.mjs';
import {
  preanalysisTask, parseAnalysis, analysisBrief, analysisReady, analysisFresh,
  analysisFiles, analysisStale, ANALYSIS_MAX_TRIES,
} from './bug-analysis.mjs';
import {
  ANALYSIS_CHATS, ANALYSIS_KEYS, ANALYSIS_SLOTS, chatByKey, ensureAllChats,
} from './bug-chats.mjs';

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

// Время самого свежего сообщения сессии. По нему видно, что чат замолчал:
// ход закончен, а новых строк нет. Нужно, чтобы отличить «агент ещё пишет»
// от «агент закончил и итогового блока не будет».
export function newestMessageAt(messages) {
  return (Array.isArray(messages) ? messages : [])
    .reduce((max, message) => Math.max(max, Number(message?.time?.created) || 0), 0);
}

// Сколько ждать итоговый блок после того, как сессия закончила ход и замолчала.
// Обычно итог приходит в том же сообщении, и заявка закрывается на первом же
// проходе таймера (до минуты). Пауза нужна только для случая, когда агент
// закончил ход без блока: ждать шесть часов нельзя — заявка держит очередь,
// и следующие пачки не запускаются (05.12.2026, владелец: «недопустимо»).
export const FINAL_GRACE_MS = 3 * 60 * 1000;

// Итогового блока нет, а сессия уже замолчала: пора закрывать заявку, а не
// ждать шесть часов. Нет времени сообщений — считаем, что ждать рано.
export function finalGraceOver(messages, now = Date.now()) {
  const newest = newestMessageAt(messages);
  return newest > 0 && Number(now) - newest >= FINAL_GRACE_MS;
}

// Сессию удалили или она недоступна: итога не будет никогда. Ждать её шесть
// часов — значит держать очередь без работы.
export function sessionGone(error) {
  return /HTTP 404/.test(String(error?.message || error || ''));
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
  // Снимок из жалобы сохраняем файлом и называем путь (жалоба №96, 07.12.2026):
  // иначе картинка остаётся только строкой base64 в базе и до агента не доходит.
  const briefs = list.map(report => reportBrief(attachShot(report))).join('\n\n');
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

// ───────────────────── пачка по схеме «Жалобы 2.0» ─────────────────────

// Итоговый блок для схемы 2.0: к общей сводке добавлен список статусов по
// каждой жалобе. Без него служба не знает, какие жалобы пачки исправлены, а
// какие нет, и ставит всем один общий статус.
export const RESULT_FORMAT_V2 = `В самом конце ответа выведи блок ровно в таком виде (без него результат не примут):

\`\`\`json
{"summary":"одна-две фразы: что сделано","reports":[{"number":4,"status":"fixed","note":"что исправлено"}],"files":["путь/файл"],"tests":["что прогнал и с каким итогом"],"version":"1.17.68","build":"хеш сборки","checks":["юнит: зелёные","браузер: зелёные"],"published":false}
\`\`\`

В "reports" перечисли КАЖДУЮ жалобу пачки: status="fixed" — исправлена и проверена,
status="failed" — не удалось (в note причина), status="skipped" — не брался.
Жалобу нельзя молча выкинуть: если её не исправить, это должно быть видно.
Блок — ОДИН объект: "reports" лежит внутри него, отдельным массивом ответ не пиши.
"published":true ставь только если публикация действительно прошла и живая сверка
подтвердила версию; иначе false. Без этого служба не закроет жалобы как выпущенные.`;

// Адрес жалобы из карты приложения: экран → элемент → файлы → тест. Это то,
// ради чего расширена карта (пункт 3 плана): агенту не нужно искать по коду.
// Слова, которые есть почти в каждой жалобе и почти в каждой подсказке карты:
// по ним сопоставлять нельзя — иначе любой элемент «подходит» любой жалобе.
const ADDRESS_STOP = new Set([
  'экран', 'кнопка', 'кнопки', 'кнопку', 'надо', 'также', 'если', 'чтобы', 'очень',
  'сейчас', 'потом', 'когда', 'будет', 'было', 'меня', 'себе', 'этого', 'этому',
  'весь', 'все', 'они', 'она', 'его', 'мне', 'тоже', 'просто', 'можно', 'нужно',
  'должен', 'должна', 'должно', 'должны', 'бывает', 'иногда', 'вместо', 'какой',
  'какая', 'такой', 'такая', 'такие', 'этот', 'эта', 'эти', 'при', 'для', 'без',
  'над', 'под', 'про', 'как', 'или', 'что', 'это', 'уже', 'ещё', 'еще', 'там',
  'тут', 'где', 'есть', 'нет', 'вот', 'если', 'чем', 'тем', 'ее', 'её', 'их',
]);

// Основы слов для сопоставления жалобы с картой. Русская морфология простая:
// первые пять букв — «указательный» и «указать» дают одну основу «указа».
export function addressStems(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-zа-яё0-9]+/)
    .filter(word => word.length >= 4 && !ADDRESS_STOP.has(word))
    .map(word => (word.length > 5 ? word.slice(0, 5) : word));
}

// Насколько жалоба похожа на элемент карты. Вес слова обратен числу элементов,
// где оно встречается: «объект» есть только у окна жалобы и значит много,
// «жалоб»/«стату» — почти везде и почти ничего. Экран даёт небольшой бонус:
// жалоба часто приходит с того экрана, где человек был, а дефект живёт в шапке.
//
// Порог не константа: он растёт с размером карты. Одно уникальное слово в карте
// из 26 элементов — уже вес log(27)≈3,3, а в карте из двух элементов — 1,1.
// Требуем не меньше двух общих слов и вес не ниже «одного уникального слова»:
// одного случайного совпадения для адреса мало.
const ADDRESS_MIN_SHARED = 2;

function addressIndex(map) {
  const elements = Array.isArray(map?.elements) ? map.elements : [];
  const docs = elements.map(element => ({
    element,
    stems: new Set(addressStems(`${element.name || ''} ${element.note || ''}`)),
  }));
  const df = new Map();
  for (const doc of docs) for (const stem of doc.stems) df.set(stem, (df.get(stem) || 0) + 1);
  return {docs, df, total: docs.length};
}

function elementMatch(report, doc, df, total) {
  const reportStems = new Set(addressStems([
    report?.message, report?.expected,
    report?.diagnosis?.cause, report?.diagnosis?.next_step,
  ].filter(Boolean).join(' ')));
  let score = 0;
  let shared = 0;
  for (const stem of reportStems) {
    if (!doc.stems.has(stem)) continue;
    score += Math.log(1 + total / (df.get(stem) || 1));
    shared += 1;
  }
  if (Array.isArray(doc.element.screens) && doc.element.screens.includes(report?.screen)) score += 0.3;
  return {score, shared};
}

// Какие элементы карты подсказать для жалобы. Прицел автопроверки главнее
// всего. Без прицела подбираем по словам жалобы и её разбора: один уверенный
// элемент, при близком втором — два как «возможные места». Ничего похожего —
// адреса нет вовсе. Раньше здесь брались первые элементы экрана, и любая
// жалоба получала один и тот же совет про «Люди онлайн»: подсказка уводила
// агента в чужой файл.
export function addressElements(report, map) {
  const elements = Array.isArray(map?.elements) ? map.elements : [];
  const elementId = report?.diagnosis?.understanding?.element;
  const byId = elementId ? elements.find(element => element.id === elementId) : null;
  if (byId) return [byId];
  if (!elements.length) return [];
  const {docs, df, total} = addressIndex(map);
  const minScore = Math.log(1 + total);
  const scored = docs
    .map(doc => ({element: doc.element, ...elementMatch(report, doc, df, total)}))
    .filter(row => row.shared >= ADDRESS_MIN_SHARED && row.score >= minScore)
    .sort((a, b) => b.score - a.score);
  const top = scored[0];
  if (!top) return [];
  // Второй элемент показываем, только если он почти не уступает первому:
  // два равноправных варианта честнее одной уверенной ошибки.
  const second = scored[1];
  if (second && second.score >= top.score * 0.6) return [top.element, second.element];
  return [top.element];
}

export function reportAddress(report, map) {
  const picked = addressElements(report, map);
  if (!picked.length) return null;
  const lines = [];
  if (picked.length > 1) lines.push('  возможные места, начни с первого:');
  for (const element of picked) {
    const files = Array.isArray(element.files) ? element.files.slice(0, 4) : [];
    lines.push(`  • ${element.name || element.id}: ${files.join(', ') || 'файлы не указаны'}`);
    if (element.note) lines.push(`    подсказка: ${element.note}`);
  }
  const tests = picked
    .map(element => String(element.note || '').match(/tests\/[\w./-]+\.py/g) || [])
    .flat();
  const uniqueTests = [...new Set(tests)];
  if (uniqueTests.length) lines.push(`  тесты: ${uniqueTests.join(', ')}`);
  return lines.join('\n');
}

// Задание пачки по схеме «Жалобы 2.0» (05.12.2026). Отличие от packTask:
// 1) у каждой жалобы есть адрес из карты приложения — меньше поиска по коду;
// 2) дорогая часть (поиск причины) идёт параллельно в субагентах — это и есть
//    ускорение без риска: субагенты только читают и возвращают причину, файлы
//    правит один агент по очереди, поэтому общие файлы не конфликтуют;
// 3) итог — статус по каждой жалобе, а не один общий.
// Шаги задания пачки. Жалобы делятся на три группы (05.12.2026, жалобы №68–69):
//   • «ПРАВКИ СРАЗУ» — разбор готов и файлы его кода не менялись;
//   • «ПРОВЕРЬ МЕСТО» — причина найдена, но файлы менялись: прочитать строки
//     самому и поднять explore только если причина не подтвердилась;
//   • «ПОИСК ПРИЧИН» — разбора нет, искать заново.
// Раньше любые изменения кода отправляли жалобу в полный поиск, и пачка платила
// за разбор второй раз.
function analysisHint(report) {
  return Boolean(report && report.analysis && report.analysis.cause);
}

function workSteps(list, {limit, sha, hashes}) {
  const ready = list.filter(report => analysisReady(report, sha, hashes));
  const verify = list.filter(report => !analysisReady(report, sha, hashes) && analysisHint(report));
  const unknown = list.filter(report => !analysisHint(report));
  const numbers = reports => reports.map(report => '№' + report.number).join(', ');
  const steps = [];
  if (ready.length) {
    steps.push([
      `ПРАВКИ СРАЗУ — ${numbers(ready)}: причина уже найдена заранее, файлы её кода с тех пор не менялись.`,
      'Полный разбор кода уже сделан в фоне: заново причину не ищи и субагентов-разборщиков не запускай —',
      'начинай с правки по плану из разбора выше. Если по коду видно, что разбор ошибся, правь по настоящей',
      'причине и напиши об этом в итоге.',
    ]);
  }
  if (verify.length) {
    steps.push([
      `ПРОВЕРЬ МЕСТО — ${numbers(verify)}: причина уже найдена заранее, но файлы её кода с тех пор менялись.`,
      'Прочитай указанные строки сам, без субагента: если причина на месте — правь сразу по плану разбора;',
      'если причина не подтвердилась — запусти explore только на эту жалобу и найди настоящую причину.',
    ]);
  }
  if (unknown.length) {
    steps.push([
      `ПОИСК ПРИЧИН — параллельно${ready.length || verify.length ? ', только по ' + numbers(unknown) : ''}. На каждую жалобу нужно найти КОРНЕВУЮ причину,`,
      'точное место в коде (файл и строки), чем подтверждено и какие тесты закрывают случай.',
      'Субагентов (agent: "explore") запускай ВНУТРИ этого чата, без sessionID: они — дети твоей сессии.',
      'Постоянные чаты разбора («Разбор номер один»…«Разбор номер пять») — это авторазбор из приложения,',
      'их не трогай и sessionID оттуда не передавай: инструмент принимает только детей своего чата.',
      'Новых чатов не создавай: причину ищешь в этом чате.',
      'Субагент НИЧЕГО не меняет: только читает код и возвращает вывод.',
    ]);
  }
  steps.push([
    'ПРАВКИ — по очереди, сам. По каждому выводу сделай минимальную правку в стиле проекта (systematic-debugging),',
    'добавь тест на исправленный случай (TDD). Файлы правит только ты: так общие файлы не конфликтуют.',
    'Если две жалобы ведут в один файл — правь их подряд, не параллельно.',
  ]);
  steps.push(['ПРОВЕРКИ — по одной области: сначала быстрый тест изменённого участка, потом полный набор.']);
  steps.push(['СБОРКА И ВЫПУСК — одна на всю пачку: tools/build-working-test.py, tools/verify-working-test.py.']);
  return steps
    .map((group, index) => group.map((line, i) => (i === 0 ? `${index + 1}) ${line}` : `   ${line}`)))
    .flat();
}

export function packTask2(reports, {release = false, cap = 3, map = null, sha = '', hashes = null} = {}) {
  const list = Array.isArray(reports) ? reports.filter(Boolean) : [];
  const limit = Math.min(5, Math.max(1, Math.floor(Number(cap) || 3)));
  // Заранее сделанный разбор (05.12.2026): если причина уже найдена, она идёт
  // сразу под жалобой — пачка начинает с правки, а не с поиска. Разбор с
  // изменившимся кодом честно помечен как «перепроверь».
  const briefs = list.map(report => {
    const brief = reportBrief(attachShot(report));
    const pre = analysisBrief(report, sha, hashes);
    return pre ? `${brief}\n${pre}` : brief;
  }).join('\n\n');
  const addresses = list.map(report => {
    const address = reportAddress(report, map);
    if (!address) return `Жалоба №${report.number}: адрес не найден в карте — искать по тексту жалобы.`;
    return `Жалоба №${report.number} (экран «${report.screen_title || report.screen || '—'}»):\n${address}`;
  }).join('\n\n');
  const lines = [
    `Ты исправляешь пачку жалоб пользователя тестового канала «Самосвалы» по схеме «Жалобы 2.0». В работе ${list.length} — это одна пачка.`,
    '',
    briefs,
    '',
    'Адреса из карты приложения (working-test/app-map.json) — начинай с них, а не с поиска по всему коду:',
    addresses,
    '',
    'Адрес — подсказка, а не приговор: если по тексту жалобы видно, что элемент другой, ищи по коду сам и в итоге назови настоящий файл.',
    '',
    `Порядок работы (жалоб ${list.length}, одновременно не больше ${limit} субагентов):`,
    ...workSteps(list, {limit, sha, hashes}),
  ];
  if (release) {
    lines.push(
      'Владелец разрешил сразу выпустить исправления в тестовую версию.',
      'После зелёных проверок выпусти одной командой: node tools/bug-release.mjs (сборка уже сделана, скрипт сам',
      'пушит, ждёт CI, публикует и сверяет живой канал). Рабочую (production) версию и рабочую базу не трогай.',
      'Подтверди published:true только если публикация действительно прошла; иначе оставь false и напиши причину.',
    );
  } else {
    lines.push('Публикацию в тестовый канал не выполняй: её запустит владелец кнопкой «Выпустить».');
  }
  lines.push('', NO_QUESTIONS, '', RESULT_FORMAT_V2);
  return lines.join('\n');
}

// Статусы жалоб из итогового блока 2.0. Возвращает Map номер → {status, note}.
// Нет блока или он битый — пустая карта, и итог считается общим, как в 1.0.
export function parseReportStatuses(candidate) {
  const map = new Map();
  const list = candidate && Array.isArray(candidate.reports) ? candidate.reports : [];
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const number = Number(row.number);
    if (!Number.isFinite(number)) continue;
    const status = ['fixed', 'failed', 'skipped'].includes(String(row.status)) ? String(row.status) : 'fixed';
    map.set(number, {status, note: typeof row.note === 'string' ? row.note : ''});
  }
  return map;
}

// Карта приложения: адреса элементов для задания 2.0. Нет файла или он битый —
// задание строится без адресов, но служба не встаёт.
const APP_MAP_FILE = process.env.SAMOSVAL_APP_MAP || path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'working-test', 'app-map.json');
export function readAppMap(file = APP_MAP_FILE) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch (error) {
    log(`карта приложения не прочитана (${firstLine(error)}): задание без адресов`);
    return null;
  }
}

// ───────────────────── автозапуск понятых жалоб ─────────────────────

// Сколько жалоб готово к работе. Тот же отбор, что у кнопки «Запустить»
// (bug-runs.mjs READY_SQL), плюс не берём те, что в прошлый раз не исправились:
// иначе автозапуск крутил бы одну и ту же нерешаемую жалобу каждую минуту.
const READY_COUNT_SQL = `
  SELECT count(*)::int AS n FROM bug_reports
   WHERE workspace_id=$1 AND status='checked' AND archived_at IS NULL
     AND batch_id IS NULL AND quarantined_at IS NULL AND kind<>'plan'
     AND work_state IS DISTINCT FROM 'failed'`;

const READY_IDS_SQL = `
  SELECT report_id FROM bug_reports
   WHERE workspace_id=$1 AND status='checked' AND archived_at IS NULL
     AND batch_id IS NULL AND quarantined_at IS NULL AND kind<>'plan'
     AND work_state IS DISTINCT FROM 'failed'
   ORDER BY created_at, report_id
   LIMIT 5`;

// Автозапуск (пункт 1 плана): не ждать, пока владелец нажмёт «Запустить».
// Включается только в режиме 2.0, только при выключенной паузе и только когда
// готовых жалоб набралось не меньше порога. Заявка создаётся от имени службы и
// сразу с выпуском: это тестовая линия, «да» владельца на неё не нужно.
export async function maybeAutoStart(pool, workspace, {dry = false} = {}) {
  const service = await readBugServiceState(pool, workspace);
  if (service.paused) return {state: 'paused'};
  const mode = await readBugMode(pool, workspace);
  if (mode.mode !== BUG_MODE_V2) return {state: 'off'};
  if (mode.autoStart <= 0) return {state: 'off'};
  const active = await readRun(pool, workspace);
  if (active) return {state: 'busy', runId: active.run_id};
  let ready = 0;
  try {
    ready = Number((await pool.query(READY_COUNT_SQL, [workspace])).rows[0]?.n) || 0;
  } catch (error) {
    if (error?.code === '42P01') return {state: 'off'};
    throw error;
  }
  if (!autoStartDue({mode: mode.mode, autoStart: mode.autoStart, ready, active})) {
    return {state: 'waiting', ready, need: mode.autoStart};
  }
  if (dry) {
    log(`[dry] автозапуск: готово ${ready}, порог ${mode.autoStart} — создал бы заявку `
      + `(${mode.autoRelease ? 'с выпуском' : 'без выпуска'})`);
    return {state: 'would-start', ready};
  }
  const ids = (await pool.query(READY_IDS_SQL, [workspace])).rows.map(row => row.report_id);
  if (!ids.length) return {state: 'waiting', ready};
  const runId = 'run_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  try {
    await pool.query(
      // Жалоба №75 (06.12.2026): выпуск берётся из постоянной настройки
      // службы «выпускать тестовую версию сразу», а не из памяти браузера.
      // Включена — автозаявка тоже выпускает после зелёных проверок;
      // выключена — ждёт подтверждения владельца.
      `INSERT INTO bug_runs(run_id, workspace_id, requested_by, release_after, status, report_ids, note)
       VALUES ($1,$2,$3,$4,'queued',$5::jsonb,$6)`,
      [runId, workspace, SERVICE_UID, mode.autoRelease === true, JSON.stringify(ids),
        'автозапуск: накопилось готовых'],
    );
  } catch (error) {
    // Уникальный индекс не дал вставить вторую заявку — её уже создал кто-то.
    if (error?.code === '23505') return {state: 'busy'};
    throw error;
  }
  log(`автозапуск: создана заявка ${runId} на ${ids.length} жалоб (порог ${mode.autoStart})`);
  return {state: 'started', runId, count: ids.length};
}

// ───────────────────── фоновый разбор жалоб ─────────────────────
//
// Владелец попросил (05.12.2026): как только жалоба проверена и ещё ждёт
// запуска, причина ищется в фоне, чтобы пачка тратила время только на правку.
// Разбор ничего не меняет в коде: агент читает и отвечает планом.
//
// Разбор полный — такой же, как при запуске пачки: на каждую жалобу сессия
// поднимает субагента explore, тот читает код и находит корневую причину, а
// сессия проверяет его вывод. Разборов идёт столько, сколько разрешено
// настройкой службы (до 5) — столько же субагентов работает и в пачке.
//
// Пока пачка правит файлы, новые разборы не начинаются: разбор должен видеть
// устойчивый код. Готовый разбор сверяется с HEAD — если код с тех пор менялся,
// пачка перепроверяет место, а не доверяет слепо.

// Сколько разборов идёт одновременно. Разбор теперь полный (субагент explore
// на каждую жалобу), поэтому предел берётся из настройки службы — то же число,
// что и число субагентов пачки (по умолчанию 3, максимум 5).
export const ANALYSIS_CAP_MAX = 5;

export function analysisCapacity(service) {
  const cap = Math.floor(Number(service && service.agentCap));
  // Жалоба №78 (05.12.2026): по умолчанию пять слотов — столько постоянных
  // чатов разбора. Настройка службы может уменьшить это число.
  if (!Number.isFinite(cap) || cap < 1) return ANALYSIS_SLOTS;
  return Math.min(ANALYSIS_CAP_MAX, cap);
}

// Разбор идёт агентом «plan»: OpenCode не даёт ему править файлы, поэтому
// «ничего не менять» — свойство агента, а не только просьба в задании.
// Субагентов explore он запускать умеет — проверено 05.12.2026.
export const ANALYSIS_AGENT = 'plan';

// Сколько раз одному разбору разрешено обновляться вслед за коммитами. Без
// предела активная разработка обновляла бы один и тот же разбор каждый коммит.
export const ANALYSIS_REFRESH_MAX = 3;

// Корень рабочей копии: git-команды службы выполняются здесь.
const REPO_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

// HEAD рабочей копии: по нему видно, устарел ли готовый разбор без отпечатков.
export function readHeadSha(cwd = REPO_DIR) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {cwd, encoding: 'utf8'}).trim().slice(0, 40);
  } catch {
    return '';
  }
}

// Отпечатки файлов разбора (жалобы №68–69, 05.12.2026). git rev-parse HEAD:<файл>
// даёт отпечаток версии из коммита: он не зависит от момента чтения и честно
// сравнивается с таким же отпечатком при проверке свежести. Файла нет — пустая
// строка, то есть «изменился».
export function readFileHashes(paths, cwd = REPO_DIR) {
  const map = {};
  const unique = [...new Set((paths || []).map(String).map(file => file.trim()).filter(Boolean))];
  for (const file of unique) {
    map[file] = '';
    try {
      map[file] = execFileSync('git', ['rev-parse', `HEAD:${file}`],
        {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
      continue;
    } catch {}
    try {
      map[file] = execFileSync('git', ['hash-object', '--', file],
        {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
    } catch {}
  }
  return map;
}

// Жалобы, которым нужен разбор: проверены, ещё не в пачке, без свежего разбора.
// Провал повторяем, но не больше ANALYSIS_MAX_TRIES раз.
const ANALYSIS_PENDING_SQL = `
  SELECT b.report_id, b.category, b.author_name, b.author_role, b.screen, b.screen_title,
         b.message, b.expected, b.notes, b.tech, b.version, b.build, b.diagnosis,
         b.analysis_state, b.analysis, b.analysis_started_at, b.analysis_tries, b.analysis_session_id,
         (SELECT count(*) FROM bug_reports n WHERE n.workspace_id=b.workspace_id
            AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
    FROM bug_reports b
   WHERE b.workspace_id=$1 AND b.status='checked' AND b.archived_at IS NULL
     AND b.quarantined_at IS NULL AND b.kind<>'plan' AND b.batch_id IS NULL
     AND b.work_state IS DISTINCT FROM 'stopping'
     AND (b.analysis_state IS NULL
          OR (b.analysis_state='failed' AND b.analysis_tries < $2)
          OR b.analysis_state='running')
   ORDER BY b.created_at, b.report_id
   LIMIT 40`;

// Готовые разборы: их файлы могли измениться, и тогда причину надо обновить.
// Пометку refresh_failed не трогаем — одна неудачная попытка не повторяется.
const ANALYSIS_READY_SQL = `
  SELECT b.report_id, b.category, b.author_name, b.author_role, b.screen, b.screen_title,
         b.message, b.expected, b.notes, b.tech, b.version, b.build, b.diagnosis,
         b.analysis_state, b.analysis, b.analysis_started_at, b.analysis_tries, b.analysis_session_id,
         (SELECT count(*) FROM bug_reports n WHERE n.workspace_id=b.workspace_id
            AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
    FROM bug_reports b
   WHERE b.workspace_id=$1 AND b.status='checked' AND b.archived_at IS NULL
     AND b.quarantined_at IS NULL AND b.kind<>'plan' AND b.batch_id IS NULL
     AND b.analysis_state='ready' AND b.analysis IS NOT NULL
     AND NOT (b.analysis ? 'refresh_failed')
     AND coalesce((b.analysis->>'refresh_count')::int, 0) < $2
   ORDER BY b.analysis_at NULLS FIRST
   LIMIT 20`;

// Событие в ленте жалобы по разбору. Причина запуска видна владельцу: раньше
// журнал молчал, и повторный разбор выглядел немотивированным (05.12.2026).
async function analysisEvent(pool, workspace, report, title, detail = null) {
  await recordBugEvent(pool, {
    workspaceId: workspace,
    reportId: report.report_id,
    reportNumber: Number(report.number) || null,
    reportTitle: String(report.message || '').slice(0, 120) || null,
    kind: 'analysis',
    title,
    detail,
  }).catch(error => log(`разбор №${report.number}: событие не записано — ${firstLine(error)}`));
}

export async function finishAnalysis(pool, workspace, report, {state, analysis = null, sha = null, reason = ''}) {
  const previous = report && report.analysis && typeof report.analysis === 'object' ? report.analysis : null;
  const wasRefresh = Boolean(previous && previous.refresh_at);
  if (state === 'failed' && wasRefresh) {
    // Обновление устаревшего разбора не удалось. Старую причину не выбрасываем:
    // она ещё годится как подсказка «проверь место». Пометка refresh_failed не
    // даёт обновлять её бесконечно — повтор будет только после нового разбора.
    const kept = {
      ...previous,
      refresh_failed: String(reason || '').slice(0, 300),
      refresh_failed_at: new Date().toISOString(),
    };
    await pool.query(
      `UPDATE bug_reports SET analysis_state='ready', analysis=$3::jsonb, analysis_at=now(),
              analysis_sha=$4, analysis_session_id=NULL, updated_at=now()
        WHERE workspace_id=$1 AND report_id=$2`,
      [workspace, report.report_id, JSON.stringify(kept), sha || null],
    );
    await analysisEvent(pool, workspace, report, 'Разбор устарел, обновить не удалось',
      String(reason || '').slice(0, 300));
    return;
  }
  await pool.query(
    `UPDATE bug_reports SET analysis_state=$3, analysis=$4::jsonb, analysis_at=now(),
            analysis_sha=$5, analysis_session_id=NULL, updated_at=now()
      WHERE workspace_id=$1 AND report_id=$2`,
    [workspace, report.report_id, state, analysis ? JSON.stringify(analysis) : null, sha || null],
  );
  const title = state === 'ready' ? 'Разбор готов' : 'Разбор не удался';
  const detail = state === 'ready' ? (analysis?.cause || '') : String(reason || '').slice(0, 300);
  await analysisEvent(pool, workspace, report, title, detail);
  // Жалоба №76 (05.12.2026): «Хочу получать пуш-уведомления, когда авторазбор
  // жалобы закончен». Уведомляем только первый готовый разбор: провал и
  // обновление устаревшего разбора молчат, иначе телефон получал бы пуш на
  // каждый коммит. Ключ analysis:<id> не даёт повторному проходу продублировать
  // уведомление, а своя метка не затирает «Нужно обновление» по той же жалобе.
  if (state === 'ready' && !wasRefresh) {
    const number = Number(report.number) || null;
    const cause = String(analysis?.cause || '').trim();
    await queueBugPush(pool, {
      eventKey: `analysis:${report.report_id}`,
      title: number ? `Разбор готов: №${number}` : 'Разбор готов',
      body: cause.slice(0, 300) || 'Причина найдена — откройте жалобу в разделе «Жалобы».',
      workspaceId: workspace,
    }).catch(error => log(`разбор №${report.number}: push не поставлен — ${firstLine(error)}`));
  }
}

// Пачка важнее разбора: когда начинается правка, все идущие разборы
// прерываются, а их жалобы возвращаются в очередь разбора (analysis_state=NULL,
// попытки не тратятся — это не провал). Готовые разборы не трогаем: их свежесть
// проверит analysisBrief по новому HEAD.
export async function interruptAnalyses(pool, workspace, {api = null} = {}) {
  let rows;
  try {
    ({rows} = await pool.query(
      `SELECT report_id, analysis_session_id FROM bug_reports
        WHERE workspace_id=$1 AND analysis_state='running'`,
      [workspace],
    ));
  } catch (error) {
    if (error?.code === '42P01' || error?.code === '42703') return {interrupted: 0};
    throw error;
  }
  for (const row of rows) {
    if (row.analysis_session_id) await apiInterrupt(api, row.analysis_session_id);
  }
  if (rows.length) {
    await pool.query(
      `UPDATE bug_reports SET analysis_state=NULL, analysis_started_at=NULL,
              analysis_session_id=NULL, analysis_tries=0, updated_at=now()
        WHERE workspace_id=$1 AND analysis_state='running'`,
      [workspace],
    );
  }
  return {interrupted: rows.length};
}

// Осиротевшие сессии разбора: заявку сбросили (например, комментарий владельца
// вернул жалобу в очередь), а сессия осталась работать. Гасим её на ближайшем
// проходе, чтобы модель не тратилась впустую (05.12.2026).
export async function stopOrphanAnalyses(pool, workspace, {api = null} = {}) {
  let rows;
  try {
    ({rows} = await pool.query(
      `SELECT report_id, analysis_session_id FROM bug_reports
        WHERE workspace_id=$1 AND analysis_session_id IS NOT NULL
          AND analysis_state IS DISTINCT FROM 'running'`,
      [workspace],
    ));
  } catch (error) {
    if (error?.code === '42P01' || error?.code === '42703') return {interrupted: 0};
    throw error;
  }
  for (const row of rows) await apiInterrupt(api, row.analysis_session_id);
  if (rows.length) {
    await pool.query(
      `UPDATE bug_reports SET analysis_session_id=NULL, updated_at=now()
        WHERE workspace_id=$1 AND analysis_session_id IS NOT NULL
          AND analysis_state IS DISTINCT FROM 'running'`,
      [workspace],
    );
  }
  return {interrupted: rows.length};
}

// ───────── разбор в пяти постоянных чатах (05.12.2026) ─────────
//
// Владелец: «агенты по разбору каждый раз начинают новый разбор в новом чате…
// хочу, чтобы было 5 чатов». Пять постоянных чатов и их роли — в
// tools/bug-chats.mjs. Служба больше НЕ создаёт чат на каждую жалобу: она
// продолжает готовый чат новым заданием.
//
// Разбор одной жалобы идёт в два шага:
//   1) помощник (explore) ищет причину и присылает краткий отчёт;
//   2) бригадир (plan) проверяет отчёт по коду и выдаёт json-блок.
// Стадия хранится в bug_reports.analysis: {stage:'explore'|'chief', since,
// findings, refresh_at…}. По ней проход понимает, что делать дальше, и
// переживает перезапуск службы.
function analysisInfo(row) {
  const analysis = row && row.analysis && typeof row.analysis === 'object' ? row.analysis : {};
  return {
    stage: typeof analysis.stage === 'string' ? analysis.stage : null,
    since: typeof analysis.since === 'string' ? analysis.since : null,
    findings: typeof analysis.findings === 'string' ? analysis.findings : '',
    raw: analysis,
  };
}

async function saveAnalysisJson(pool, workspace, reportId, analysis) {
  await pool.query(
    `UPDATE bug_reports SET analysis=$3::jsonb, updated_at=now()
      WHERE workspace_id=$1 AND report_id=$2`,
    [workspace, reportId, JSON.stringify(analysis)],
  );
}

function chatKeyBySession(chats) {
  const out = new Map();
  for (const [key, id] of Object.entries(chats || {})) if (id) out.set(id, key);
  return out;
}

async function chatBusy(sessionId) {
  try {
    const state = await sessionState(sessionId);
    return Boolean(state.busy);
  } catch (error) {
    if (sessionGone(error)) return false;
    throw error;
  }
}

export async function runAnalysisPass(pool, workspace, {dry = DRY, api = null} = {}) {
  const service = await readBugServiceState(pool, workspace).catch(() => null);
  if (!service || service.paused) return {state: 'paused'};
  if (service.autoAnalysis !== true) return {state: 'off'};
  // Сухой прогон ничего не меняет: осиротевшие сессии гасим только в работе.
  if (!dry) {
    await stopOrphanAnalyses(pool, workspace, {api})
      .catch(error => log(`осиротевшие разборы: ${firstLine(error)}`));
  }
  // Пока есть любая заявка (в очереди или в работе), новые разборы не
  // начинаем: пачка вот-вот займёт копию и всё равно их прервёт.
  const active = await readRun(pool, workspace);
  if (active) return {state: 'busy', runId: active.run_id};
  let rows;
  try {
    ({rows} = await pool.query(ANALYSIS_PENDING_SQL, [workspace, ANALYSIS_MAX_TRIES]));
  } catch (error) {
    // Миграции ещё нет — разбор просто выключен, таймер не падает.
    if (error?.code === '42P01' || error?.code === '42703') return {state: 'off'};
    throw error;
  }
  const sha = readHeadSha();
  const map = readAppMap();
  const cap = analysisCapacity(service);
  let chats = {};
  if (dry) {
    // Сухой прогон: чаты не создаём, но показываем, что было бы сделано.
    chats = Object.fromEntries(ANALYSIS_CHATS.map(chat => [chat.key, `dry:${chat.key}`]));
  } else {
    try {
      chats = await ensureAllChats(pool, workspace, {api: api || oc, create: createSession});
    } catch (error) {
      // Без постоянных чатов разбор не начинаем: иначе снова появятся
      // «Разбор жалобы №N». Причина видна в журнале службы.
      log(`постоянные чаты разбора недоступны: ${firstLine(error)}`);
      return {state: 'off'};
    }
  }
  const byId = chatKeyBySession(chats);
  const now = Date.now();
  let started = 0;
  let finished = 0;

  // 1) Дочитываем разборы, начатые по прежней схеме (chief/explore) или в
  //    отдельной сессии: их чатов в новом наборе нет. Работу не выбрасываем.
  for (const report of rows.filter(row => row.analysis_state === 'running')) {
    const sessionId = report.analysis_session_id;
    // Разбор в новом постоянном чате обрабатывается ниже, в шагах 4–5.
    if (!sessionId || byId.has(sessionId)) continue;
    const info = analysisInfo(report);
    const startedAt = report.analysis_started_at ? new Date(report.analysis_started_at).getTime() : 0;
    let busy = false;
    if (!dry) {
      try {
        busy = await chatBusy(sessionId);
      } catch (error) {
        log(`разбор №${report.number}: состояние старого чата недоступно — ${firstLine(error)}`);
        continue;
      }
    }
    if (busy) {
      if (!dry && analysisStale(startedAt, now)) {
        await apiInterrupt(api, sessionId);
        await finishAnalysis(pool, workspace, report, {state: 'failed', reason: 'разбор завис больше 20 минут'});
        finished += 1;
      }
      continue;
    }
    let messages;
    try {
      messages = await sessionMessages(sessionId);
    } catch (error) {
      log(`разбор №${report.number}: сообщения старого чата не прочитаны — ${firstLine(error)}`);
      continue;
    }
    if (dry) {
      log(`[dry] разбор №${report.number}: дочитал бы старый чат`);
      continue;
    }
    if (info.stage === 'explore') {
      // Старый помощник нашёл причину, но итог выдавал бригадир. Отчёт
      // сохраняем подсказкой и ставим жалобу в очередь нового чата plan:
      // он проверит отчёт по коду и выдаст итог целиком.
      const findings = answerFromSince(messages, info.since).trim();
      if (findings) {
        await saveAnalysisJson(pool, workspace, report.report_id, {
          ...info.raw, stage: 'plan', since: null, findings: findings.slice(0, 8000),
        });
        await pool.query(
          `UPDATE bug_reports SET analysis_session_id=NULL, updated_at=now()
            WHERE workspace_id=$1 AND report_id=$2`,
          [workspace, report.report_id],
        );
      } else if (analysisStale(startedAt, now)) {
        await apiInterrupt(api, sessionId);
        await finishAnalysis(pool, workspace, report, {state: 'failed', reason: 'помощник не дал отчёт'});
        finished += 1;
      }
      continue;
    }
    // Старый бригадир (chief) или отдельная сессия: ответ — уже готовый разбор.
    const answer = info.since ? answerFromSince(messages, info.since) : answerFrom(messages);
    const parsed = parseAnalysis(answer);
    if (parsed) {
      await saveReadyAnalysis(pool, workspace, report, parsed, sha);
      finished += 1;
    } else if (analysisStale(startedAt, now)) {
      await apiInterrupt(api, sessionId);
      await finishAnalysis(pool, workspace, report, {state: 'failed', reason: 'старый разбор не дал итог'});
      finished += 1;
    }
  }

  // 2) Устаревшие готовые разборы: ставим в очередь нового чата plan. Причина
  // остаётся подсказкой, пока обновление не закончится.
  const refreshed = await refreshStaleAnalyses(pool, workspace, {sha, capacity: cap, dry});

  // 3) Свежий список: обновления могли добавить строки.
  let current = [];
  try {
    ({rows: current} = await pool.query(ANALYSIS_PENDING_SQL, [workspace, ANALYSIS_MAX_TRIES]));
  } catch (error) {
    if (!(error?.code === '42P01' || error?.code === '42703')) throw error;
    current = rows;
  }

  // 4) Кто из пяти чатов занят разбором и ждёт ответа.
  const assigned = new Map();
  for (const row of current.filter(item => item.analysis_state === 'running')) {
    const key = row.analysis_session_id ? byId.get(row.analysis_session_id) : null;
    if (key && ANALYSIS_KEYS.includes(key)) assigned.set(key, row);
  }

  // 5) Готовые ответы: чат свободен, у разбора есть since — читаем итог.
  for (const key of ANALYSIS_KEYS) {
    const report = assigned.get(key);
    if (!report) continue;
    const info = analysisInfo(report);
    if (!info.since) continue;
    const id = chats[key];
    if (dry) {
      log(`[dry] разбор №${report.number}: чат «${chatByKey(key).title}» ${info.since ? 'ждёт ответа' : 'свободен'}`);
      continue;
    }
    let busy = false;
    try {
      busy = await chatBusy(id);
    } catch (error) {
      log(`разбор №${report.number}: состояние чата «${chatByKey(key).title}» недоступно — ${firstLine(error)}`);
      continue;
    }
    const startedAt = report.analysis_started_at ? new Date(report.analysis_started_at).getTime() : 0;
    if (busy) {
      if (analysisStale(startedAt, now)) {
        await apiInterrupt(api, id);
        await finishAnalysis(pool, workspace, report, {state: 'failed', reason: 'разбор не дал итог за 20 минут'});
        assigned.delete(key);
        finished += 1;
      }
      continue;
    }
    let messages = [];
    try {
      messages = await sessionMessages(id);
    } catch (error) {
      log(`разбор №${report.number}: ответ чата не прочитан — ${firstLine(error)}`);
      continue;
    }
    const parsed = messages.length ? parseAnalysis(answerFromSince(messages, info.since)) : null;
    if (parsed) {
      await saveReadyAnalysis(pool, workspace, report, parsed, sha);
      assigned.delete(key);
      finished += 1;
    } else if (analysisStale(startedAt, now)) {
      await apiInterrupt(api, id);
      await finishAnalysis(pool, workspace, report, {state: 'failed', reason: 'разбор не дал итог за 20 минут'});
      assigned.delete(key);
      finished += 1;
    }
  }

  // 6) Свободные чаты получают новые разборы. Ёмкость — min(настройка,
  // свободные чаты): пять постоянных чатов агента plan.
  const freeKeys = [];
  for (const key of ANALYSIS_KEYS) {
    if (assigned.has(key)) continue;
    if (!dry) {
      try {
        if (await chatBusy(chats[key])) continue;
      } catch (error) {
        log(`чат «${chatByKey(key).title}»: состояние недоступно — ${firstLine(error)}`);
        continue;
      }
    }
    freeKeys.push(key);
  }
  const waiting = current.filter(row =>
    row.analysis_state === null
    || (row.analysis_state === 'failed' && Number(row.analysis_tries) < ANALYSIS_MAX_TRIES)
    || (row.analysis_state === 'running' && !row.analysis_session_id));
  const slots = Math.min(cap, freeKeys.length);
  for (const report of waiting.slice(0, slots)) {
    const key = freeKeys.shift();
    if (!key) break;
    if (dry) {
      log(`[dry] разбор №${report.number}: дал бы задание чату «${chatByKey(key).title}»`);
      started += 1;
      continue;
    }
    const info = analysisInfo(report);
    const refresh = info.raw && info.raw.refresh_at ? info.raw : null;
    // Атомарный забор: второй тик не должен сделать тот же разбор дважды.
    const claim = await pool.query(
      `UPDATE bug_reports SET analysis_state='running', analysis_started_at=now(),
              analysis_tries=analysis_tries+1, analysis_session_id=$4,
              analysis=jsonb_build_object('stage','plan','since',$5::text,'findings',$6::text),
              updated_at=now()
        WHERE workspace_id=$1 AND report_id=$2
          AND (analysis_state IS NULL OR analysis_state='running'
               OR (analysis_state='failed' AND analysis_tries < $3))
        RETURNING report_id`,
      [workspace, report.report_id, ANALYSIS_MAX_TRIES, chats[key], String(Date.now()), info.findings || ''],
    );
    if (!claim.rowCount) continue;
    try {
      const address = reportAddress(report, map) || '';
      // Снимок прикладываем и к разбору (жалоба №96): по обводке причина
      // находится быстрее, чем по одному тексту.
      await promptSession(chats[key], preanalysisTask(attachShot(report), {
        address, sha, findings: info.findings || '', refresh,
      }), ['systematic-debugging']);
      await analysisEvent(pool, workspace, report, 'Разбор начат',
        refresh ? 'файлы разбора менялись — обновляю причину'
          : (report.analysis_state === 'failed' ? 'прошлый разбор не удался' : 'разбора ещё не было'));
      started += 1;
      log(`разбор №${report.number}: чат «${chatByKey(key).title}»`);
    } catch (error) {
      const reason = firstLine(error);
      await apiInterrupt(api, chats[key]);
      await finishAnalysis(pool, workspace, report, {state: 'failed', reason: `запуск разбора не удался: ${reason}`});
      log(`разбор №${report.number}: запуск не удался — ${reason}`);
    }
  }

  return {
    state: started || finished || refreshed ? 'worked' : 'waiting',
    started, finished, refreshed, running: current.filter(row => row.analysis_state === 'running').length,
  };
}

// Итог бригадира: сохраняем причину и отпечатки её файлов (по ним потом
// решается, устарел ли разбор, не завися от посторонних коммитов).
async function saveReadyAnalysis(pool, workspace, report, parsed, sha) {
  const files = analysisFiles(parsed);
  const fileSha = files.length ? readFileHashes(files) : null;
  await finishAnalysis(pool, workspace, report, {
    state: 'ready',
    analysis: {...parsed, ...(fileSha ? {file_sha: fileSha} : {}), sha},
    sha,
  });
  log(`разбор №${report.number}: готов`);
}

// Обновление готовых разборов, чьи файлы менялись (жалобы №68–69, 05.12.2026).
// Здесь только постановка в очередь бригадира: задание уйдёт в его постоянный
// чат на этом или следующем проходе. Одна попытка на разбор: неудача оставляет
// старую причину подсказкой и помечается refresh_failed.
export async function refreshStaleAnalyses(pool, workspace, {sha, capacity, dry = false}) {
  if (capacity <= 0) return 0;
  let rows;
  try {
    ({rows} = await pool.query(ANALYSIS_READY_SQL, [workspace, ANALYSIS_REFRESH_MAX]));
  } catch (error) {
    if (error?.code === '42P01' || error?.code === '42703') return 0;
    throw error;
  }
  if (!rows.length) return 0;
  const hashes = readFileHashes(rows.flatMap(row => analysisFiles(row.analysis)));
  const stale = rows.filter(row => !analysisFresh(row.analysis, sha, hashes));
  let refreshed = 0;
  for (const report of stale.slice(0, capacity)) {
    if (dry) {
      log(`[dry] разбор №${report.number}: обновил бы устаревший разбор`);
      refreshed += 1;
      continue;
    }
    const previous = report.analysis && typeof report.analysis === 'object' ? report.analysis : {};
    const next = {
      ...previous,
      // Жалоба №78: обновление тоже идёт в чат plan (без отдельного бригадира).
      stage: 'plan',
      since: null,
      findings: '',
      refresh_at: new Date().toISOString(),
      refresh_count: (Number(previous.refresh_count) || 0) + 1,
    };
    const claim = await pool.query(
      `UPDATE bug_reports SET analysis_state='running', analysis_started_at=now(),
              analysis_tries=analysis_tries+1, analysis=$3::jsonb, analysis_session_id=NULL,
              updated_at=now()
        WHERE workspace_id=$1 AND report_id=$2 AND analysis_state='ready'
        RETURNING report_id`,
      [workspace, report.report_id, JSON.stringify(next)],
    );
    if (!claim.rowCount) continue;
    await analysisEvent(pool, workspace, report, 'Разбор начат', 'файлы разбора менялись — обновляю причину');
    refreshed += 1;
    log(`разбор №${report.number}: устаревший разбор в очереди бригадира`);
  }
  return refreshed;
}

// Что записать жалобам по итогу сессии. Выпуск подтверждён — released,
// иначе ready («ждёт решения владельца»). Сбой сессии сюда не попадает:
// у него отдельная ветка с причиной.
// row — статус конкретной жалобы из итогового блока 2.0 ({status, note}).
// Без row (схема 1.0) итог общий, как раньше. Не исправленная жалоба не
// получает «готово»: она честно остаётся в работе с причиной, иначе владелец
// решил бы, что исправлено всё.
export function finishPlan(candidate, {release = false, row = null, noBreakdown = false} = {}) {
  const published = Boolean(candidate && candidate.published === true);
  const status = row && typeof row.status === 'string' ? row.status : 'fixed';
  const reason = row && typeof row.note === 'string' ? row.note.trim() : '';
  // Агент не перечислил жалобы по отдельности: итог общий, и это должно быть
  // видно в карточке, а не выглядеть как проверенный статус каждой жалобы.
  const suffix = noBreakdown ? '; статус по жалобе агент не указал' : '';
  if (status === 'failed') {
    return {
      status: 'checked', workState: 'failed', published: false,
      note: ('не исправлено' + (reason ? ': ' + reason : '')).slice(0, 300),
    };
  }
  if (status === 'skipped') {
    return {
      status: 'checked', workState: 'idle', published: false,
      note: ('в этот раз не бралась' + (reason ? ': ' + reason : '')).slice(0, 300),
    };
  }
  if (release && published) return {status: 'released', workState: 'done', note: ('выпущено в тестовую версию' + suffix).slice(0, 300), published: true};
  if (release && !published) return {status: 'ready', workState: 'done', note: ('работа готова, выпуск не подтверждён' + suffix).slice(0, 300), published: false};
  return {status: 'ready', workState: 'done', note: ('исправление готово, ждёт решения владельца' + suffix).slice(0, 300), published: false};
}

// Вид события итога работы (жалоба №77, 05.12.2026). Раньше провал писался
// видом work_failed, которого нет в закрытом списке видов ленты: запись падала
// и молча терялась. Теперь провал — существующий вид failed.
export function resultEventKind(plan) {
  if (plan && plan.published) return 'released';
  if (plan && plan.workState === 'failed') return 'failed';
  return 'ready';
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
            b.message, b.expected, b.notes, b.tech, b.version, b.build, b.diagnosis, b.analysis,
            b.candidate, b.work_state, b.work_stage,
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

// Провал работы: причина видна в карточке, а жалоба возвращается в «проверено».
// Раньше здесь менялся только work_state, а status оставался 'working' — жалоба
// навсегда висела «в работе» и занимала счётчик, хотя работа давно остановилась
// (жалобы №86–89, 06.12.2026: четыре исполненные жалобы висели как рабочие).
// «Проверено» — честное состояние: у владельца снова есть кнопка «Запустить»,
// и следующая сессия берёт жалобу только по его решению, а не молча.
export function failReportsSql() {
  return `UPDATE bug_reports SET work_state='failed', work_note=$3,
            status=CASE WHEN status IN ('working','analysis') THEN 'checked' ELSE status END,
            work_session_id=NULL, work_stage=NULL, updated_at=now()
      WHERE workspace_id=$1 AND report_id=ANY($2::text[])`;
}

export async function markReportsFailed(pool, workspace, reports, reason) {
  const ids = (Array.isArray(reports) ? reports : []).map(report => report.report_id || report).filter(Boolean);
  if (!ids.length) return 0;
  await pool.query(failReportsSql(), [workspace, ids, String(reason || '').slice(0, 300)]);
  return ids.length;
}

// Уборка зависших: жалоба в работе, но работа уже провалилась (например,
// строка осталась от прежней версии службы). Без этого она висит «в работе»
// вечно: очередь её не берёт, а владелец видит выдуманную занятость.
export async function releaseStuckReports(pool, workspace, {dry = DRY} = {}) {
  const {rows} = await pool.query(
    `SELECT report_id FROM bug_reports
      WHERE workspace_id=$1 AND archived_at IS NULL
        AND status IN ('working','analysis') AND work_state='failed'`,
    [workspace],
  );
  if (!rows.length) return {count: 0};
  if (!dry) {
    await pool.query(
      `UPDATE bug_reports SET status='checked', work_session_id=NULL, work_stage=NULL, updated_at=now()
        WHERE workspace_id=$1 AND report_id=ANY($2::text[]) AND archived_at IS NULL
          AND status IN ('working','analysis') AND work_state='failed'`,
      [workspace, rows.map(row => row.report_id)],
    );
  }
  return {count: rows.length, dry};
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
// Шаг работы пачки по сообщениям сессии (жалоба №77, 05.12.2026). Событие
// пишется только при смене шага: иначе таймер раз в минуту забил бы ленту
// одинаковыми «Шаг: тесты». Служба пачек поднимает одну сессию на несколько
// жалоб, поэтому шаг двигается у каждой жалобы пачки — так её карточка честно
// показывает, где сейчас работа.
export async function trackPackStage(pool, workspace, reports, messages, {dry = DRY} = {}) {
  if (dry) return;
  for (const report of Array.isArray(reports) ? reports : []) {
    const stage = detectStage(messages, report.work_stage || null);
    if (!stage || stage === report.work_stage) continue;
    await pool.query(
      `UPDATE bug_reports SET work_stage=$3, updated_at=now()
        WHERE workspace_id=$1 AND report_id=$2`,
      [workspace, report.report_id, stage],
    ).catch(error => log(`жалоба №${report.number}: шаг не записан — ${firstLine(error)}`));
    const event = publishEvent(report, 'stage', {stage});
    if (!event.title) continue;
    await recordBugEvent(pool, {
      workspaceId: workspace,
      reportId: report.report_id,
      reportNumber: report.number,
      reportTitle: String(report.message || '').slice(0, 60),
      kind: event.kind,
      stage,
      title: event.title,
      detail: event.detail,
      actorUid: SERVICE_UID,
      actorName: SERVICE_NAME,
    }).catch(error => log(`жалоба №${report.number}: событие шага не записано — ${firstLine(error)}`));
  }
}

async function writePackResult(pool, workspace, reports, candidate, {release}) {
  const statuses = parseReportStatuses(candidate);
  // Живая сверка одна на всю пачку: сборка у пачки общая.
  const anyPublished = Boolean(candidate && candidate.published === true);
  let live = null;
  if (anyPublished) {
    const releaseInfo = readRelease();
    live = await liveRelease({
      version: releaseInfo.version || candidate?.version || null,
      build: releaseInfo.build || candidate?.build || null,
    });
  }
  const liveOk = Boolean(live && live.ok);
  const at = new Date().toISOString();
  // Итог каждой жалобы считается отдельно: в схеме 2.0 агент возвращает статус
  // по каждой, и «исправлено» не должно достаться той, которую не брали.
  const plans = reports.map(report => {
    const row = statuses.get(Number(report.number)) || null;
    let plan = finishPlan(candidate, {release, row, noBreakdown: statuses.size === 0 && reports.length > 1});
    if (plan.published && !liveOk) {
      plan = finishPlan({...(candidate || {}), published: false}, {release, row});
      plan.note = `выпуск не подтверждён живой сверкой: ${live?.reason || 'нет данных'}`.slice(0, 300);
    }
    return {report, plan};
  });
  for (const {report, plan} of plans) {
    await pool.query(
      `UPDATE bug_reports
          SET status=$3, work_state=$4, work_note=$5, candidate=$6::jsonb, updated_at=now()
        WHERE workspace_id=$1 AND report_id=$2`,
      [workspace, report.report_id, plan.status, plan.workState, plan.note, JSON.stringify(candidate || {})],
    ).catch(error => log(`жалоба №${report.number}: итог не записан — ${firstLine(error)}`));
  }
  for (const {report, plan} of plans) {
    try {
      await recordBugEvent(pool, {
        workspaceId: workspace,
        reportId: report.report_id,
        reportNumber: report.number,
        reportTitle: String(report.message || '').slice(0, 60),
        kind: resultEventKind(plan),
        title: plan.published ? 'Выпущено в тестовую версию'
          : (plan.workState === 'failed' ? 'Не исправлено в этот раз' : 'Ждёт вашего решения'),
        detail: String(candidate?.summary || plan.note).slice(0, NOTE_LIMIT),
        actorUid: SERVICE_UID,
        actorName: SERVICE_NAME,
      });
    } catch (error) {
      log(`жалоба №${report.number}: событие не записано — ${firstLine(error)}`);
    }
  }
  const published = plans.some(({plan}) => plan.published);
  let closed = 0;
  if (published) {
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
  const failed = plans.filter(({plan}) => plan.workState === 'failed').length;
  const note = failed ? `выпущено ${plans.length - failed} из ${plans.length}, не исправлено ${failed}` : plans[0]?.plan.note || '';
  return {status: published ? 'released' : 'ready', workState: 'done', note, published, closed, failed};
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
    await promptSession(sessionId, publishTask(attachShot(report)), ['verification-before-completion']);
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
    if (sessionGone(error)) {
      const reason = 'сессия не найдена — выпуск не состоялся';
      if (!dry) {
        await failReport(pool, workspace, report, reason, 'publish');
        await releasePublishLease(pool, workspace);
      }
      log(`выпуск по жалобе №${report.number}: ${reason}`);
      return {state: dry ? 'would-fail-publish' : 'failed', reportId: report.report_id, reason};
    }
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
  let messages = [];
  const mark = Number(report && report.decision && report.decision.publish && report.decision.publish.mark) || 0;
  try {
    messages = await sessionMessages(report.work_session_id);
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
  // объявляем провал по тексту середины работы. Но если сессия уже закончила
  // ход и замолчала, ждать нельзя: запрос выпуска держит слот.
  if (!isFinalAnswer(text)) {
    if (!finalGraceOver(messages)) {
      log(`выпуск по жалобе №${report.number}: итогового ответа пока нет, жду`);
      return {state: 'waiting', reportId: report.report_id};
    }
    const reason = 'сессия закончила выпуск без итогового блока — проверьте канал вручную';
    if (dry) {
      log(`[dry] выпуск по жалобе №${report.number}: закрыл бы провалом — ${reason}`);
      return {state: 'would-fail-publish', reportId: report.report_id};
    }
    await failReport(pool, workspace, report, reason, 'publish');
    await releasePublishLease(pool, workspace);
    log(`выпуск по жалобе №${report.number}: ${reason}`);
    return {state: 'failed', reportId: report.report_id, reason};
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

// Жалоба, которая держит слот выпуска. Нужна, когда запросов выпуска
// несколько: слот один, и опрашивать надо именно его владельца, а не самую
// старую заявку. Иначе проход смотрел на чужой запрос, видел занятый слот и
// ждал вечно (жалобы №80–82, 06.12.2026: выпуск по №82 висел 3 часа).
async function readPublishHolder(pool, workspace, lease) {
  const ids = Array.isArray(lease?.report_ids) ? lease.report_ids : [];
  const reportId = ids.length ? String(ids[0]) : '';
  if (!reportId) return null;
  const {rows} = await pool.query(
    `SELECT b.report_id, b.status, b.message, b.expected, b.notes, b.tech, b.version, b.build,
            b.diagnosis, b.candidate, b.decision, b.work_state, b.work_session_id,
            (SELECT count(*) FROM bug_reports n WHERE n.workspace_id=b.workspace_id
               AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
       FROM bug_reports b WHERE b.workspace_id=$1 AND b.report_id=$2`,
    [workspace, reportId],
  );
  return rows[0] || null;
}

// Выпуск, который так и не дал исхода, не должен держать слот сутками. Предел
// щедрый: сборка, проверки и публикация занимают минуты, а не часы. По истечении
// срока запрос закрывается честным провалом с причиной — владелец повторит
// кнопкой «Выпустить», а слот освободится для следующей задачи.
export const PUBLISH_STALE_MS = 45 * 60 * 1000;

export function publishStale(report, now = Date.now()) {
  const publish = report && report.decision && typeof report.decision === 'object'
    ? report.decision.publish : null;
  if (!publish || typeof publish !== 'object') return false;
  const at = Date.parse(String(publish.at || ''));
  if (!Number.isFinite(at)) return false;
  return now - at > PUBLISH_STALE_MS;
}

// Проход без пачки: если владелец нажимал «Выпустить», запрос исполняется,
// а не ждёт выключенной службы.
export async function runPublishPass(pool, workspace, {dry = DRY, api = null} = {}) {
  // Слот занят выпуском — сначала доводим именно его. Слот один, и его
  // владелец должен освободить его сам; начинать второй выпуск бессмысленно.
  const lease = await readTaskLease(pool, workspace).catch(() => null);
  if (isLeaseActive(lease) && String(lease.kind) === 'publish') {
    const holder = await readPublishHolder(pool, workspace, lease);
    if (!holder) {
      if (!dry) await releasePublishLease(pool, workspace);
      return {state: dry ? 'would-release-orphan' : 'released-orphan'};
    }
    if (publishStale(holder) && holder.work_state === 'running') {
      const reason = 'выпуск не завершился за 45 минут — проверьте канал и повторите «Выпустить»';
      if (dry) {
        log(`[dry] закрыл бы провалом застойный выпуск по жалобе №${holder.number}`);
        return {state: 'would-fail-stale', reportId: holder.report_id};
      }
      await failReport(pool, workspace, holder, reason, 'publish');
      await releasePublishLease(pool, workspace);
      log(`выпуск по жалобе №${holder.number}: ${reason}`);
      return {state: 'failed', reportId: holder.report_id, reason};
    }
    return pollPublish(pool, workspace, holder, {dry, api});
  }
  const request = await readPublishRequest(pool, workspace);
  if (!request || !publishRequestDue(request)) return {state: 'idle'};
  if (request.work_state === 'running' && request.work_session_id) {
    return pollPublish(pool, workspace, request, {dry, api});
  }
  return startPublish(pool, workspace, request, {dry, api});
}

// ───────────── жалоба, отправленная в работу по одной карточке ─────────────

// Кнопки «На анализ» и «Запустить работу» по одной карточке только пишут
// намерение в базу (status='working' или 'analysis', work_state='idle'):
// исполняла их одиночная служба samosval-bug-work, у которой таймер выключен.
// Владелец нажал «Запустить работу» по задаче 54 и она простояла 8 часов без
// сессии, а карточка при этом показывала работу (жалоба №55, 05.12.2026).
// Теперь такие жалобы забирает работающая служба пачек — обычной заявкой
// bug_runs, чтобы дальше всё шло проверенным путём: слот, одна сессия, итог.
const LAUNCHED_SQL = `SELECT b.report_id,
         (SELECT count(*) FROM bug_reports n WHERE n.workspace_id=b.workspace_id
            AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
    FROM bug_reports b
   WHERE b.workspace_id=$1 AND b.archived_at IS NULL AND b.quarantined_at IS NULL
     AND b.kind<>'plan' AND b.batch_id IS NULL
     AND b.status IN ('working','analysis')
     AND coalesce(b.work_state,'idle')='idle'
   ORDER BY b.created_at, b.report_id`;

export async function adoptLaunched(pool, workspace, {dry = DRY} = {}) {
  const service = await readBugServiceState(pool, workspace);
  if (service.paused) return {adopted: 0, paused: true};
  let rows = [];
  try {
    ({rows} = await pool.query(LAUNCHED_SQL, [workspace]));
  } catch (error) {
    // Нет таблицы — нечего забирать: отставшая миграция не должна ронять таймер.
    if (error?.code === '42P01') return {adopted: 0};
    throw error;
  }
  if (!rows.length) return {adopted: 0};
  const ids = rows.map(row => row.report_id);
  const numbers = rows.map(row => '№' + row.number).join(', ');
  if (dry) {
    log(`[dry] взял бы в работу по кнопке: ${numbers}`);
    return {adopted: 0, wouldAdopt: ids.length};
  }
  const runId = 'run_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  try {
    await pool.query(
      `INSERT INTO bug_runs(run_id, workspace_id, requested_by, release_after, status, report_ids, note)
       VALUES ($1,$2,$3,false,'queued',$4::jsonb,$5)`,
      [runId, workspace, SERVICE_UID, JSON.stringify(ids), 'взято по кнопке «Запустить работу»'],
    );
  } catch (error) {
    // Уникальный индекс: заявку уже создал другой проход — это не ошибка.
    if (error?.code === '23505') return {adopted: 0};
    throw error;
  }
  log(`взял в работу по кнопке: ${numbers} — заявка ${runId}`);
  return {adopted: ids.length, runId};
}

// ───────────────────────── один проход ─────────────────────────

export async function runPass(pool, workspace, {dry = DRY, api = null} = {}) {
  let run = await readRun(pool, workspace);
  if (!run) {
    // Сначала выпуск: он уже готов и ждёт только публикации. Только если
    // публиковать нечего — забираем жалобы, отправленные по одной карточке.
    const published = await runPublishPass(pool, workspace, {dry, api});
    if (published.state !== 'idle') return published;
    const adopted = await adoptLaunched(pool, workspace, {dry});
    if (!adopted.adopted) {
      return adopted.wouldAdopt ? {state: 'would-start', count: adopted.wouldAdopt} : {state: 'idle'};
    }
    run = await readRun(pool, workspace);
    if (!run) return {state: 'idle'};
  }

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
    // Схема работы выбирается настройкой «Жалобы 2.0 / 1.0» (05.12.2026).
    // 2.0: адреса из карты, параллельный поиск причин субагентами, статус по
    // каждой жалобе. 1.0: прежнее задание одной строкой.
    const serviceMode = await readBugMode(pool, workspace).catch(() => ({mode: '1.0', agentCap: 3, autoStart: 0}));
    const release = run.release_after === true;
    // Субагентов пачка запускает внутри своей сессии (07.12.2026): постоянные
    // чаты разбора принадлежат авторазбору из приложения, а инструмент
    // субагента принимает только детей своего чата. Отдельные чаты-помощники
    // удалены — они только засоряли список сессий.
    const taskText = serviceMode.mode === BUG_MODE_V2
      ? packTask2(reports, {release, cap: serviceMode.agentCap, map: readAppMap(), sha: readHeadSha(),
          hashes: readFileHashes(reports.flatMap(report => analysisFiles(report.analysis)))})
      : packTask(reports, {release});
    if (dry) {
      log(`[dry] заявка ${run.run_id}: поднял бы одну сессию на ${reports.length} жалоб `
        + `(режим ${serviceMode.mode}, задач до ${serviceMode.agentCap}), выпуск ${run.release_after ? 'сразу' : 'по кнопке'}`);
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
    // Пачка правит код — идущие разборы останавливаем: они читали бы файлы,
    // которые меняются под ними. Прерванные вернутся в очередь после пачки.
    const stopped = await interruptAnalyses(pool, workspace, {api}).catch(error => {
      log(`заявка ${run.run_id}: разборы не остановлены — ${firstLine(error)}`);
      return {interrupted: 0};
    });
    if (stopped.interrupted) log(`заявка ${run.run_id}: остановлено разборов ${stopped.interrupted}`);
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
      await promptSession(sessionId, taskText, WORK_SKILLS);
      prompted = true;
    } catch (error) {
      const reason = firstLine(error);
      if (sessionId && !prompted) await apiInterrupt(api, sessionId);
      if (!prompted) {
        await releaseTask(pool, workspace, claim.fencingToken, `запуск не удался: ${reason}`.slice(0, 300))
          .catch(releaseError => log(`заявка ${run.run_id}: слот не освобождён — ${firstLine(releaseError)}`));
        await markReportsFailed(pool, workspace, reports, `запуск не удался: ${reason}`).catch(() => {});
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
    // Жалоба №77: событие старта — в таймлайне видно, что пачка взята в работу.
    for (const report of reports) {
      const event = publishEvent(report, 'launch');
      if (!event.title) continue;
      await recordBugEvent(pool, {
        workspaceId: workspace,
        reportId: report.report_id,
        reportNumber: report.number,
        reportTitle: String(report.message || '').slice(0, 60),
        kind: event.kind,
        title: event.title,
        detail: event.detail,
        actorUid: SERVICE_UID,
        actorName: SERVICE_NAME,
      }).catch(error => log(`жалоба №${report.number}: событие старта не записано — ${firstLine(error)}`));
    }
    log(`заявка ${run.run_id}: одна сессия ${sessionId} на ${reports.length} жалоб, выпуск ${run.release_after ? 'сразу' : 'по кнопке'}`);
    return {state: 'started', runId: run.run_id, sessionId, count: reports.length};
  }

  // running: опрашиваем сессию.
  if (!run.session_id) {
    await closeRun(pool, workspace, run, 'failed', 'у заявки нет сессии');
    return {state: 'failed', runId: run.run_id, reason: 'нет session_id'};
  }
  // Жалобы заявки закрыты владельцем: удалены (архив) или сняты кнопкой
  // «Остановить». Доводить нечего, а держать заявку running нельзя — она
  // блокирует очередь, и новые запуски из админки уходят «в очередь» при
  // пустой работе (05.12.2026, жалоба №54: удалили единственную жалобу
  // идущей заявки, и шесть готовых не запускались).
  const stopping = reports.filter(report => report.work_state === 'stopping');
  if (!reports.length || stopping.length === reports.length) {
    const reason = 'жалобы закрыты владельцем';
    if (!dry) {
      await apiInterrupt(api, run.session_id).catch(error => log(`заявка ${run.run_id}: не остановить сессию — ${firstLine(error)}`));
      if (stopping.length) {
        await pool.query(
          `UPDATE bug_reports SET work_state='idle', work_note='остановлено: жалоба снята владельцем', updated_at=now()
            WHERE workspace_id=$1 AND report_id=ANY($2::text[]) AND work_state='stopping'`,
          [workspace, stopping.map(report => report.report_id)],
        ).catch(() => {});
      }
      await closeRun(pool, workspace, run, 'cancelled', reason);
      await releaseTask(pool, workspace, run.lease_token, reason).catch(() => {});
    }
    log(`заявка ${run.run_id}: ${reason} — заявка снята, очередь свободна`);
    return {state: dry ? 'would-cancel' : 'cancelled', runId: run.run_id};
  }
  let state;
  try {
    state = await sessionState(run.session_id);
  } catch (error) {
    // Сессию удалили: итога не будет, а заявка держала бы очередь до утра.
    if (sessionGone(error)) {
      const reason = 'сессия не найдена — работа не состоялась';
      if (!dry) {
        await markReportsFailed(pool, workspace, reports, reason).catch(() => {});
        await closeRun(pool, workspace, run, 'failed', reason);
        await releaseTask(pool, workspace, run.lease_token, reason).catch(() => {});
      }
      log(`заявка ${run.run_id}: ${reason} — заявка снята, очередь свободна`);
      return {state: dry ? 'would-fail' : 'failed', runId: run.run_id, reason};
    }
    log(`заявка ${run.run_id}: состояние сессии недоступно — ${firstLine(error)}`);
    return {state: 'unreachable', runId: run.run_id};
  }
  if (state.busy) {
    // Жалоба №77: пока сессия работает, пишем шаг в ленту — иначе таймлайн
    // «Ход работы» стоит на старте, хотя агент уже правит и гоняет тесты.
    try {
      const messages = await sessionMessages(run.session_id);
      await trackPackStage(pool, workspace, reports, messages, {dry});
    } catch (error) {
      log(`заявка ${run.run_id}: шаг работы не записан — ${firstLine(error)}`);
    }
    log(`заявка ${run.run_id}: сессия работает`);
    return {state: 'running', runId: run.run_id};
  }
  // Слишком долго без итога: видимый провал лучше вечного «в работе».
  if (runStale(run)) {
    const reason = 'сессия не дала итоговый ответ за 6 часов';
    if (!dry) {
      await markReportsFailed(pool, workspace, reports, reason).catch(() => {});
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
      await markReportsFailed(pool, workspace, reports, reason).catch(() => {});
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
  // ждёт, иначе жалоба получала «ждёт выпуска», пока её ещё правили. Но ждать
  // вечно нельзя: если сессия закончила ход и замолчала, заявка закрывается
  // видимым провалом, иначе она держит очередь и следующие пачки не стартуют.
  if (!isFinalAnswer(text)) {
    if (!finalGraceOver(messages)) {
      log(`заявка ${run.run_id}: итогового ответа в чате пока нет, жду`);
      return {state: 'waiting', runId: run.run_id};
    }
    const reason = 'сессия закончила работу без итогового блока';
    if (dry) {
      log(`[dry] заявка ${run.run_id}: закрыл бы провалом — ${reason}`);
      return {state: 'would-fail', runId: run.run_id};
    }
    await markReportsFailed(pool, workspace, reports, reason).catch(() => {});
    await closeRun(pool, workspace, run, 'failed', reason);
    await releaseTask(pool, workspace, run.lease_token, reason).catch(() => {});
    log(`заявка ${run.run_id}: ${reason} — заявка снята, очередь свободна`);
    return {state: 'failed', runId: run.run_id, reason};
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
    // Предварительный разбор (05.12.2026): пока жалобы ждут запуска, причины
    // ищутся в фоне. Идёт до автозапуска, чтобы успеть разобрать накопленное.
    const analysis = await runAnalysisPass(pool, conn.workspace, {dry: DRY}).catch(error => {
      log(`предварительный разбор не сработал: ${firstLine(error)}`);
      return {state: 'error'};
    });
    if (analysis.state === 'worked') {
      log(`разбор: запущено ${analysis.started || 0}, готово ${analysis.finished || 0}, в работе ${analysis.running || 0}`);
    }
    // Автозапуск (Жалобы 2.0): если готовых жалоб накопилось не меньше порога
    // и заявки ещё нет — создаём её от имени службы. Проверка идёт до разбора
    // заявки: вновь созданная заявка сразу берётся этим же проходом.
    const auto = await maybeAutoStart(pool, conn.workspace, {dry: DRY}).catch(error => {
      log(`автозапуск не сработал: ${firstLine(error)}`);
      return {state: 'error'};
    });
    if (auto.state === 'started' || auto.state === 'would-start') {
      log(`автозапуск: ${auto.state}${auto.count ? ' — ' + auto.count + ' жалоб' : ''}`);
    }
    // Зависшие строки «в работе, но работа провалилась» возвращаем в «проверено»
    // до выбора новой задачи: иначе они навсегда занимают счётчик и очередь.
    const stuck = await releaseStuckReports(pool, conn.workspace, {dry: DRY}).catch(error => {
      log(`уборка зависших жалоб не сработала: ${firstLine(error)}`);
      return {count: 0};
    });
    if (stuck.count) log(`зависших жалоб возвращено в «проверено»: ${stuck.count}${stuck.dry ? ' [dry]' : ''}`);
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
