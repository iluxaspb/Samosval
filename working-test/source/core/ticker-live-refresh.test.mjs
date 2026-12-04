// Жалоба №44 (04.12.2026): «В статус-баре неверно отображается информация:
// бывает, зависает одно уведомление. Анимация дёргается. При погрузке, при
// приехал, при забрал ТТН не меняется ничего».
//
// Причина: уведомления полосы сервер собирает из `line_history`, но журнал
// изменений помечает такую запись видом `line`, а не `auxiliary`. Клиент по
// событию `line` перечитывал только линию, поэтому список уведомлений жил до
// ближайшей страховочной минуты: полоса показывала прежнее действие и
// «зависала». Своё подтверждённое действие при этом сразу исчезало из
// локальной очереди — полоса откатывалась на предыдущую запись, а через
// минуту прыгала вперёд, отсюда «дёргается».
//
// Файл проверяет исходники, которые уходят в сборку: функции полосы и обмена
// живут в общих IIFE без модульного экспорта, поэтому контракт читается по
// тексту (как в ticker-per-shift.test.mjs).
//
// Запуск: node --test working-test/source/core/ticker-live-refresh.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const feedSrc = readFileSync(here + '49-change-feed.js', 'utf8');
const nasSrc = readFileSync(here + '21-nas-runtime.js', 'utf8');
const tickerSrc = readFileSync(here + '../features/ticker-name.js', 'utf8');

test('№44: изменение линии перечитывает и уведомления полосы', () => {
  // Уведомления собираются из line_history, значит событие `line` обязано
  // обновлять и auxiliary. Иначе полоса не меняется до страховочной минуты.
  assert.match(
    feedSrc,
    /if\(kinds\.line\)\{[\s\S]*?refreshNasAuxiliary/,
    'событие line обновляет список уведомлений (refreshNasAuxiliary)',
  );
});

test('№44: своё подтверждённое действие сначала догоняет уведомления', () => {
  // Локальная запись очереди должна исчезнуть только после того, как серверный
  // снимок уведомлений уже содержит это действие. Иначе полоса на мгновение
  // откатывается на предыдущую запись.
  const replay = nasSrc.slice(nasSrc.indexOf('async function replayNasOfflineJournal'));
  const confirm = replay.indexOf('Object.assign(saved');
  const refresh = replay.indexOf('await refreshNasAuxiliary', confirm);
  const drop = replay.indexOf('offlineJournalWrite(all)', confirm);
  assert.ok(confirm >= 0, 'подтверждение операции на месте');
  assert.ok(refresh > confirm, 'после подтверждения читаются свежие уведомления');
  assert.ok(drop > refresh, 'локальная запись убирается уже после чтения уведомлений');
});

test('№44: одинаковый текст не запускает слайд заново', () => {
  // Локальная запись офлайн-очереди и её серверная копия несут один текст, но
  // разные id. Повторный слайд того же текста и был «дёрганьем» анимации.
  assert.match(
    tickerSrc,
    /const sameText\s*=/,
    'рендер сравнивает новый текст с уже показанным',
  );
  assert.match(
    tickerSrc,
    /action === 'slide' && \(!activeText \|\| !sameText\)/,
    'слайд не запускается, когда текст не изменился',
  );
  assert.match(
    tickerSrc,
    /if \(action !== 'hold'\) \{[\s\S]{0,200}?lastTickerKey = eventKey/,
    'показанное действие запоминается без слайда',
  );
});

// ===== Жалоба №46 (04.12.2026) =====
// «При смене событий анимация должна происходить один раз. Одно уведомление
// выталкивает другое и всё, другого не должно быть. Сейчас оно раз пройдет,
// потом обратно уйдет, потом два пройдет».
//
// Причина: у одного действия в полосе несколько обёрток — локальная запись
// очереди (`op_…`), серверная копия (`nas_op_…`) и копия с подтверждённым
// рейсом. Полоса считала каждую обёртку новым событием и слайдила заново.
// Хуже: пока серверный рейс погрузки не подтверждён, серверная копия для
// полосы не годится, «последним» становится предыдущее действие, и полоса
// уезжала назад, а после подтверждения — снова вперёд. Отсюда «раз пройдет,
// потом обратно уйдет, потом два пройдет».
//
// Правило: слайд — на действие, а не на обёртку; отставшее уведомление не
// откатывает полосу назад. Решение вынесено чистыми функциями, поэтому
// проверяется без браузера (как functionBody в 39-line-calm.test.mjs).

function functionSource(src, name) {
  const start = src.indexOf('function ' + name);
  assert.ok(start >= 0, 'нет функции ' + name);
  const parens = src.indexOf('(', start);
  let parenDepth = 0, bodyOpen = -1;
  for (let i = parens; i < src.length && bodyOpen < 0; i++) {
    if (src[i] === '(') parenDepth++;
    else if (src[i] === ')') { parenDepth--; if (!parenDepth) bodyOpen = src.indexOf('{', i); }
  }
  let depth = 0, end = bodyOpen;
  for (let i = bodyOpen; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (!depth) { end = i; break; } }
  }
  return src.slice(start, end + 1);
}

function tickerRules() {
  const context = vm.createContext({});
  vm.runInContext(functionSource(tickerSrc, 'tickerEventKey') + '\n' +
    functionSource(tickerSrc, 'tickerTransition'), context);
  return context;
}

test('№46: локальная запись и серверная копия — одно действие', () => {
  const { tickerEventKey } = tickerRules();
  assert.equal(tickerEventKey({ id: 'op_1796_abc' }), 'op_1796_abc');
  assert.equal(tickerEventKey({ id: 'nas_op_1796_abc' }), 'op_1796_abc');
  assert.equal(tickerEventKey({ id: 'nas_op_1796_abc', actionId: 'op_1796_abc' }), 'op_1796_abc');
  assert.notEqual(tickerEventKey({ id: 'op_1' }), tickerEventKey({ id: 'op_2' }));
});

test('№46: серверная копия того же действия не запускает слайд', () => {
  const { tickerEventKey, tickerTransition } = tickerRules();
  const local = { id: 'op_1', timestamp: 1000, html: '⚡ Погрузка ☁️ ОФЛАЙН' };
  const server = { id: 'nas_op_1', timestamp: 900, html: '⚡ Погрузка' };
  assert.equal(tickerTransition(server, tickerEventKey(local), [local, server]), 'update');
});

test('№46: полоса не откатывается назад, пока рейс не подтверждён', () => {
  const { tickerEventKey, tickerTransition } = tickerRules();
  const shown = { id: 'op_2', timestamp: 2000 };
  const copy = { id: 'nas_op_2', timestamp: 1900, type: 'load', logId: null };
  const prev = { id: 'nas_1', timestamp: 1000, type: 'arrive' };
  assert.equal(tickerTransition(prev, tickerEventKey(shown), [copy, prev]), 'hold');
});

test('№46: новое действие запускает один слайд', () => {
  const { tickerEventKey, tickerTransition } = tickerRules();
  const shown = { id: 'nas_1', timestamp: 1000 };
  const next = { id: 'nas_2', timestamp: 2000 };
  assert.equal(tickerTransition(next, tickerEventKey(shown), [next, shown]), 'slide');
});

test('№46: отменённое действие не держит полосу', () => {
  const { tickerEventKey, tickerTransition } = tickerRules();
  const shown = { id: 'nas_2', timestamp: 2000 };
  const prev = { id: 'nas_1', timestamp: 1000 };
  assert.equal(tickerTransition(prev, tickerEventKey(shown), [prev], ['nas_2']), 'slide');
});

test('№46: рендер слайдит действие, а не обёртку', () => {
  assert.match(tickerSrc, /const action\s*=\s*tickerTransition\(/,
    'решение о слайде принимает tickerTransition');
  assert.match(tickerSrc, /const eventKey\s*=\s*tickerEventKey\(last\)/,
    'рендер знает ключ показанного действия');
  assert.doesNotMatch(tickerSrc, /const reverse\s*=/,
    'слайд назад по времени убран: полоса не откатывается');
});

