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
    /sameText[\s\S]{0,2000}?lastTickerId = last\.id/,
    'при совпадении текста запись запоминается без слайда',
  );
});
