// Предварительный разбор жалоб (05.12.2026): чистые функции без базы и сети.
//
// Зачем: разбор причины идёт в фоне, пока жалоба ждёт запуска. Здесь
// проверяется то, что не требует OpenCode и Postgres: текст задания, разбор
// ответа, «свежий ли разбор» и поиск зависшего разбора.
//
// Запуск: node --test tools/bug-analysis.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  preanalysisTask, parseAnalysis, analysisFresh, analysisBrief, analysisReady,
  analysisStale, ANALYSIS_MAX_TRIES, ANALYSIS_STALE_MS,
} from './bug-analysis.mjs';

const report = () => ({
  number: 66,
  screen_title: 'Табель',
  screen: 'tabel',
  author_name: 'Владелец',
  version: '1.17.74',
  build: '5fbcc7262b1a834c',
  message: 'В табеле не сохраняется смена',
  expected: 'Смена сохраняется',
  notes: [{ text: 'проверь кнопку Сохранить' }],
  diagnosis: { verdict: 'confirmed', cause: 'обработчик не вызван' },
});

test('задание на разбор: жалоба, адрес, запрет вопросов и формат ответа', () => {
  const text = preanalysisTask(report(), { address: '  • Табель: features/tabel.js', sha: 'abc123' });
  assert.match(text, /жалобы №66/);
  assert.match(text, /В табеле не сохраняется смена/);
  assert.match(text, /Смена сохраняется/);
  assert.match(text, /проверь кнопку Сохранить/);
  assert.match(text, /Адрес из карты приложения/);
  assert.match(text, /features\/tabel\.js/);
  assert.match(text, /не вызывай инструмент question/);
  assert.match(text, /НЕ меняй/i, 'код менять запрещено');
  assert.match(text, /abc123/);
  assert.match(text, /```json/);
});

// Владелец 05.12.2026: фоновый разбор должен быть таким же, как при запуске
// пачки — субагент explore находит причину по коду, а не «предварительный»
// короткий разбор одной сессией.
test('задание на разбор требует субагента explore, как в пачке', () => {
  const text = preanalysisTask(report(), { address: '• Табель', sha: 'abc' });
  assert.match(text, /subagent \(agent: "explore"\)/, 'разбор идёт субагентом explore');
  assert.match(text, /КОРНЕВУЮ причину/);
  assert.match(text, /файл и строки/);
  assert.match(text, /какие тесты закрывают случай/);
  assert.match(text, /Проверь вывод субагента сам/, 'бригадир проверяет субагента');
  assert.doesNotMatch(text, /предварительный разбор/i, 'это полный разбор, а не предварительный');
});

test('задание на разбор говорит, сколько разборов идёт параллельно', () => {
  const text = preanalysisTask(report(), { agents: 5 });
  assert.match(text, /параллельно идут ещё 4/);
  const single = preanalysisTask(report(), { agents: 1 });
  assert.doesNotMatch(single, /параллельно идут ещё/);
});

// Ответ на вопрос владельца «при запуске сразу правки»: разбор годится, только
// если он есть и код с тех пор не менялся.
test('analysisReady: готовность к правке без повторного разбора', () => {
  const analysis = { cause: 'обработчик', sha: 'abc' };
  assert.equal(analysisReady({ analysis }, 'abc'), true, 'разбор свежий — сразу правки');
  assert.equal(analysisReady({ analysis }, 'def'), false, 'код менялся — нужен повторный поиск');
  assert.equal(analysisReady({}, 'abc'), false, 'без разбора готовности нет');
  assert.equal(analysisReady({ analysis }, ''), true, 'HEAD неизвестен — не блокируем правку');
});

test('задание без адреса не оставляет пустой подсказки', () => {
  const text = preanalysisTask(report(), { address: '', sha: '' });
  assert.doesNotMatch(text, /Адрес из карты приложения/);
  assert.doesNotMatch(text, /Код на момент разбора/);
  assert.match(text, /жалобы №66/);
});

test('parseAnalysis берёт последний json-блок', () => {
  const answer = [
    'Коротко о ходе: посмотрел tabel.js.',
    '```json',
    '{"cause":"старый блок","files":["a.js"],"plan":"старое","tests":["t1"],"confidence":"low"}',
    '```',
    'Итог: причина найдена.',
    '```json',
    '{"cause":"обработчик не привязан","files":["features/tabel.js:120"],"plan":"привязать обработчик","tests":["tests/tabel.test.mjs"],"confidence":"high"}',
    '```',
  ].join('\n');
  const parsed = parseAnalysis(answer);
  assert.equal(parsed.cause, 'обработчик не привязан');
  assert.deepEqual(parsed.files, ['features/tabel.js:120']);
  assert.equal(parsed.plan, 'привязать обработчик');
  assert.deepEqual(parsed.tests, ['tests/tabel.test.mjs']);
  assert.equal(parsed.confidence, 'high');
});

test('parseAnalysis без блока возвращает null, а не выдуманный план', () => {
  assert.equal(parseAnalysis('Причина не найдена'), null);
  assert.equal(parseAnalysis('{"files":["a.js"]}'), null, 'без cause разбор не годен');
});

test('analysisFresh: разбор свеж, пока HEAD не менялся', () => {
  const analysis = { cause: 'x', sha: 'abc' };
  assert.equal(analysisFresh(analysis, 'abc'), true);
  assert.equal(analysisFresh(analysis, 'def'), false);
  assert.equal(analysisFresh(analysis, ''), true, 'без HEAD не считаем устаревшим');
  assert.equal(analysisFresh(null, 'abc'), false);
});

test('analysisBrief: план и честная пометка об устаревании', () => {
  const fresh = analysisBrief({ analysis: { cause: 'обработчик', files: ['a.js'], plan: 'привязать', tests: ['t'], sha: 'abc' } }, 'abc');
  assert.match(fresh, /Заранее найденная причина: обработчик/);
  assert.match(fresh, /привязать/);
  assert.match(fresh, /Код с тех пор не менялся/);
  const stale = analysisBrief({ analysis: { cause: 'обработчик', sha: 'abc' } }, 'def');
  assert.match(stale, /Код с момента разбора изменился/);
  assert.equal(analysisBrief({}, 'abc'), '', 'без разбора подсказки нет');
});

test('зависший разбор закрывается по времени, а не держится вечно', () => {
  assert.equal(ANALYSIS_MAX_TRIES, 2);
  const started = 1_000_000;
  assert.equal(analysisStale(started, started + 1000), false);
  assert.equal(analysisStale(started, started + ANALYSIS_STALE_MS + 1), true);
  assert.equal(analysisStale(0, Date.now()), false, 'нет времени старта — не зависание');
});
