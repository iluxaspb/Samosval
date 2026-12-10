// Жалоба №101 (10.12.2026): «Когда работают два разных оператора (админ и
// мастер), зелёная полоса «последнее действие» показывает действия сразу, а
// карточки самосвалов не обновляются вообще».
//
// Причина: у карточек и у полосы разные пути обновления. Полоса читается прямо
// из снимка уведомлений (refreshNasAuxiliary), а карточки — только через
// расписание scheduleRenderLine (core/04): событие снимка смены проецируется в
// state и просит перерисовку. В этом расписании стоял односторонний замок:
// `renderLinePending = true` снимался лишь ПОСЛЕ успешного renderLine(). Любая
// ошибка внутри renderLine (а он собирает разметку карточек через innerHTML и
// зовёт анимацию) оставляла флаг поднятым навсегда — и дальше каждое чужое
// действие молча отбрасывалось: `if (renderLinePending) return;`. Своё действие
// при этом дорисовывалось другим путём (acceptLineResult → refreshLineViews →
// renderLine напрямую), поэтому «у меня работает, а у второго оператора нет».
//
// Файл держит правило: сбой одной перерисовки не запирает расписание. Замок
// снимается всегда (try/finally), ошибка пишется в журнал один раз, а следующее
// событие снова доходит до карточек.
//
// Запуск: node --test working-test/source/core/line-refresh-latch.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const subsSrc = readFileSync(path.join(here, '04-subscriptions.js'), 'utf8');

// ===== Реальный фрагмент core/04-subscriptions.js (расписание перерисовки) =====
function extractScheduleFragment() {
  const start = subsSrc.indexOf('  let renderLineDeferredByHold = false;');
  const end = subsSrc.indexOf('  function scheduleRenderForTab', start);
  assert.ok(start > 0 && end > start, 'фрагмент расписания линии найден в 04-subscriptions.js');
  return subsSrc.slice(start, end);
}

function setupScheduler(options = {}) {
  const hold = { v: false };
  const win = { __lineHoldActive: () => hold.v };
  const timers = [];
  const logged = [];
  let renderCalls = 0;
  let failNext = Number(options.failTimes) || 0;
  const renderLine = () => {
    renderCalls += 1;
    if (failNext > 0) {
      failNext -= 1;
      throw new Error('renderLine: снимок карточки не собрался');
    }
  };
  const factory = new Function(
    'window', 'renderLinePending', 'renderLine', 'setTimeout', 'requestAnimationFrame', 'console',
    extractScheduleFragment() + '\nreturn { schedule: scheduleRenderLine, flush: window.__lineFlushDeferred, pending: () => renderLinePending };',
  );
  const api = factory(
    win, false, renderLine,
    fn => { timers.push(fn); return timers.length; },
    cb => cb(),
    { error: (...args) => logged.push(args) },
  );
  return {
    ...api,
    hold,
    logged,
    renderCalls: () => renderCalls,
    runTimer: () => { const fn = timers.shift(); if (fn) fn(); },
  };
}

test('№101: ошибка перерисовки не запирает расписание линии', () => {
  const s = setupScheduler({ failTimes: 1 });
  s.schedule();
  s.runTimer();
  assert.equal(s.renderCalls(), 1, 'первая перерисовка была и упала');
  assert.equal(s.pending(), false, 'замок снят даже при ошибке: следующий вызов не отбрасывается');
  // Второе событие (действие другого оператора) обязано дойти до карточек.
  s.schedule();
  s.runTimer();
  assert.equal(s.renderCalls(), 2, 'после сбоя следующее событие снова рисует карточки');
});

test('№101: ошибка перерисовки видна в журнале, но не повторяется на каждое событие', () => {
  const s = setupScheduler({ failTimes: 3 });
  for (let i = 0; i < 3; i += 1) { s.schedule(); s.runTimer(); }
  assert.equal(s.renderCalls(), 3, 'каждое событие доходит до renderLine');
  assert.equal(s.logged.length, 1, 'в журнал ушла одна запись, а не три подряд');
});

test('№101: повторные события во время одной перерисовки по-прежнему склеиваются', () => {
  const s = setupScheduler();
  s.schedule();
  s.schedule();
  s.schedule();
  s.runTimer();
  assert.equal(s.renderCalls(), 1, 'дебаунс 50 мс + rAF сохранён');
});

test('№101: удержание по-прежнему откладывает перерисовку, а не теряет её', () => {
  const s = setupScheduler();
  s.hold.v = true;
  s.schedule();
  assert.equal(s.renderCalls(), 0, 'во время удержания карточки не пересобираются');
  s.hold.v = false;
  s.flush();
  s.runTimer();
  assert.equal(s.renderCalls(), 1, 'отложенная перерисовка выполнена после снятия удержания');
});

// ===== Второй замок того же симптома: анимация карточек (features/anim-speeds) =====
// Перерисовку линии в сборке выполняет анимированная версия renderLine из
// features/anim-speeds.js. Она первой строкой откладывает вызов, пока поднят
// window.__lineAnimating. Флаг снимался только в конце setTimeout анимации,
// поэтому ошибка в её подготовке запирала линию так же, как замок расписания.
const animSrc = readFileSync(path.join(here, '../features/anim-speeds.js'), 'utf8');

test('№101: ошибка анимации снимает __lineAnimating, а не запирает линию', () => {
  const block = animSrc.slice(animSrc.indexOf('if (animList.length) {'));
  assert.match(
    block,
    /try \{/,
    'подготовка анимации обёрнута в try',
  );
  assert.match(
    block,
    /catch \(error\) \{[\s\S]{0,300}?window\.__lineAnimating = false;/,
    'при ошибке флаг анимации снимается',
  );
});

// Сбой анимации не должен съедать и отложенную перерисовку: пока шла анимация,
// чужое действие ставило __linePendingRender, и после снятия флага оно обязано
// дойти до карточек, а не ждать следующего события.
test('№101: ошибка анимации выполняет отложенную перерисовку карточек', () => {
  const block = animSrc.slice(animSrc.indexOf('if (animList.length) {'));
  const catchAt = block.indexOf('} catch (error) {');
  assert.ok(catchAt > 0, 'блок обработки ошибки анимации найден');
  const catchBlock = block.slice(catchAt, catchAt + 600);
  assert.match(catchBlock, /window\.__linePendingRender = false;/, 'отложенная перерисовка снимается с очереди');
  assert.match(catchBlock, /window\.renderLine\(\)/, 'отложенная перерисовка выполняется, а не теряется');
});

