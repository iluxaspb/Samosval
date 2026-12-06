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
  preanalysisTask, helperTask, parseAnalysis, analysisFresh, analysisBrief, analysisReady, analysisFiles,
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

// Владелец 05.12.2026: разбор идёт в постоянных чатах, а не в новом чате на
// каждую жалобу. Помощник ищет причину, бригадир проверяет её по коду.
// Субагентов не запускает никто — иначе снова появятся лишние чаты.
test('задание помощнику: найти корневую причину и не создавать чатов', () => {
  const text = helperTask(report(), { address: '• Табель', sha: 'abc' });
  assert.match(text, /помощник/i);
  assert.match(text, /КОРНЕВУЮ причину/);
  assert.match(text, /файл и строки/);
  assert.match(text, /какие тесты закрывают случай/);
  assert.doesNotMatch(text, /Запусти инструмент subagent/i, 'помощник не запускает субагентов');
  assert.match(text, /субагентов не запускай/i);
  assert.match(text, /новых чатов не создавай/i);
});

test('задание бригадиру: проверить отчёт помощника и выдать json', () => {
  const text = preanalysisTask(report(), { findings: 'причина в обработчике кнопки' });
  assert.match(text, /Отчёт помощника/);
  assert.match(text, /причина в обработчике кнопки/);
  assert.match(text, /```json/);
  assert.doesNotMatch(text, /Запусти инструмент subagent/i, 'бригадир не запускает субагентов');
  assert.match(text, /субагентов не запускай/i);
  assert.match(text, /новых чатов не создавай/i);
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

// Жалобы №68–69 (05.12.2026): разбор выбрасывался из-за постороннего коммита.
// Владелец: «система предварительного разбора плохо сработала». Свежесть
// считаем по файлам разбора, а не по HEAD всего репозитория.
test('analysisFiles: путь из разбора без номеров строк, без повторов', () => {
  assert.deepEqual(analysisFiles({files: ['a.js:91-95', 'a.js:10', 'b/c.mjs', '']}), ['a.js', 'b/c.mjs']);
  assert.deepEqual(analysisFiles({}), []);
  assert.deepEqual(analysisFiles(null), []);
});

test('analysisFresh: свежесть по файлам разбора, а не по HEAD репозитория', () => {
  const file = 'working-test/source/features/bug-report.js';
  const analysis = {cause: 'нет обработчика', sha: 'old111', file_sha: {[file]: 'blob1'}};
  assert.equal(analysisFresh(analysis, 'new222', {[file]: 'blob1'}), true,
    'HEAD другой, но файл разбора не менялся — разбор свежий');
  assert.equal(analysisFresh(analysis, 'old111', {[file]: 'blob2'}), false,
    'файл разбора менялся — разбор устарел');
  assert.equal(analysisFresh(analysis, 'old111', {}), false,
    'файла больше нет — считаем изменённым');
  assert.equal(analysisFresh(analysis, 'old111', null), false,
    'без отпечатков текущего кода не доверяем файловому разбору');
  assert.equal(analysisFresh({cause: 'x', sha: 'old111'}, 'old111', {}), true,
    'старый разбор без отпечатков — прежнее сравнение по sha');
  const missing = {cause: 'x', sha: 'old', file_sha: {'нет-такого.js': ''}};
  assert.equal(analysisFresh(missing, 'old', {'нет-такого.js': ''}), false,
    'два пустых отпечатка — неизвестность, а не совпадение');
});

test('analysisFresh: разбор, помеченный устаревшим, не идёт в правку', () => {
  assert.equal(analysisFresh({cause: 'x', sha: 'abc', stale: true}, 'abc'), false,
    'пометка stale сильнее совпадения sha');
});

test('analysisReady: файлы разбора не менялись — правки сразу', () => {
  const file = 'features/a.js';
  const analysis = {cause: 'x', sha: 'old', file_sha: {[file]: 'blob1'}};
  assert.equal(analysisReady({analysis}, 'new', {[file]: 'blob1'}), true);
  assert.equal(analysisReady({analysis}, 'new', {[file]: 'blob2'}), false);
  assert.equal(analysisReady({analysis_state: 'failed', analysis}, 'new', {[file]: 'blob1'}), false,
    'провалившийся разбор не считается готовым');
});

test('analysisBrief: пометка свежести считается по файлам', () => {
  const file = 'features/a.js';
  const report = {analysis: {cause: 'обработчик', files: [file + ':10-20'], plan: 'привязать', sha: 'old', file_sha: {[file]: 'blob1'}}};
  assert.match(analysisBrief(report, 'new', {[file]: 'blob1'}), /Код с тех пор не менялся/,
    'посторонний коммит не делает разбор устаревшим');
  assert.match(analysisBrief(report, 'new', {[file]: 'blob2'}), /Код с момента разбора изменился/);
});

test('задание на обновление разбора: бригадир проверяет место сам', () => {
  const text = preanalysisTask(report(), {
    refresh: {cause: 'нет обработчика на миниатюре', plan: 'добавить обработчик', files: ['features/a.js:10-20']},
  });
  assert.match(text, /обновление уже сделанного разбора/i, 'задание говорит, что это обновление разбора');
  assert.match(text, /нет обработчика на миниатюре/, 'старая причина показана');
  assert.match(text, /добавить обработчик/, 'старый план показан');
  assert.match(text, /Прочитай эти места в текущем коде/, 'проверяет место сам');
  assert.match(text, /новых чатов не создавай/i);
});

// Жалоба №96 (07.12.2026): «Технические данные должны прикладываться всегда».
// Разбор идёт отдельной задачей (бригадир + помощник), и там техданные тоже
// нужны: без маршрута, роли и окна причина ищется вслепую.
test('№96: техданные жалобы есть и в задании на разбор', () => {
  const withTech = {...report(), tech: {
    channel: 'working-test', screen: 'archive', route: '/index-working-test.html', role: 'admin',
    online: true, viewport: '393x852', context: {shift: 'объект «Тест777»', trucks: 45, online: 1},
  }};
  for (const text of [preanalysisTask(withTech, {}), helperTask(withTech, {})]) {
    assert.match(text, /Технические данные: .*маршрут \/index-working-test\.html/, 'маршрут в задании');
    assert.match(text, /окно 393x852/, 'размер окна в задании');
    assert.match(text, /машин 45/, 'контекст экрана в задании');
  }
});

test('№96: разбор жалобы без техданных не печатает пустой блок', () => {
  // Экран у старой жалобы известен и печатается; когда не известно ничего,
  // пустой строки «Технические данные: .» быть не должно.
  const text = preanalysisTask({...report(), screen: '', screen_title: ''}, {});
  assert.doesNotMatch(text, /Технические данные/, 'пустой блок не выдумывается');
});
