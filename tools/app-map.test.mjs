import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseNotes, parseTabs, parseModules, buildMap, validateMap, indexMap, mapsMatch, EXTRA_SCREENS,
} from './app-map.mjs';

test('parseNotes: экраны и элементы, списки через запятую', () => {
  const notes = parseNotes([
    '# Карта',
    '',
    '## Экран line',
    'title: Линия',
    'purpose: Лента смены',
    'modules: core, direction-ui',
    '',
    '## Элемент presence-online-counter',
    'name: Счётчик «Люди онлайн»',
    'screens: line, report',
    'modules: core',
    'files: working-test/source/core/51-online.js, working-test/source/core/19-navigation.js',
    'data_source: GET /api/v2/presence/overview',
    'note: Виден на любой вкладке',
    '',
    '## Что-то ещё',
    'не поле: значение',
  ].join('\n'));

  assert.deepEqual(notes.screens, [
    {id: 'line', title: 'Линия', purpose: 'Лента смены', modules: ['core', 'direction-ui']},
  ]);
  assert.deepEqual(notes.elements, [{
    id: 'presence-online-counter',
    name: 'Счётчик «Люди онлайн»',
    screens: ['line', 'report'],
    modules: ['core'],
    files: ['working-test/source/core/51-online.js', 'working-test/source/core/19-navigation.js'],
    data_source: 'GET /api/v2/presence/overview',
    note: 'Виден на любой вкладке',
  }]);
});

test('parseNotes: пробелы и пустые значения не ломают карту', () => {
  const notes = parseNotes('## Элемент x\nfiles:  a.js ,  b.js ,\nmodules:\n');
  assert.deepEqual(notes.elements[0].files, ['a.js', 'b.js']);
  assert.deepEqual(notes.elements[0].modules, []);
});

test('parseTabs: реальные id="tab-*" по порядку, без повторов', () => {
  const html = '<div id="tab-line"></div><div id="tab-report"></div><div id="tab-line"></div>';
  assert.deepEqual(parseTabs(html), ['line', 'report']);
  assert.deepEqual(parseTabs(''), []);
});

test('parseModules: стили не идут в карту, пути от корня репозитория', () => {
  const modules = parseModules({modules: [
    {name: 'style-04', kind: 'style', sources: ['styles/style-04.css']},
    {name: 'core', kind: 'script', sources: ['core/51-online.js']},
  ]});
  assert.deepEqual(modules, [{name: 'core', files: ['working-test/source/core/51-online.js']}]);
});

test('buildMap: известные экстра-экраны добавляются к вкладкам', () => {
  const map = buildMap({
    notes: {screens: [], elements: []},
    modules: [],
    tabs: ['line', 'report'],
    baseline: 'abc',
    generatedAt: '2026-12-02T00:00:00Z',
  });
  assert.equal(map.schema, 1);
  assert.equal(map.baseline_commit, 'abc');
  assert.equal(map.generated_at, '2026-12-02T00:00:00Z');
  assert.deepEqual(map.tabs, ['line', 'report', ...EXTRA_SCREENS]);
});

test('validateMap: ловит неописанный экран, чужой экран, пустые файлы', () => {
  const problems = validateMap(
    {
      screens: [{id: 'line', modules: []}],
      elements: [{id: 'x', modules: [], files: []}, {id: 'y', modules: ['нет-такого'], files: ['нет-файла.js']}],
    },
    {modules: [{name: 'core'}], tabs: ['line', 'report'], repo: process.cwd()},
  );
  assert.ok(problems.some((p) => p.includes('экран «report»')));
  assert.ok(problems.some((p) => p.includes('экран «x»') === false));
  assert.ok(problems.some((p) => p.includes('нет файлов')));
  assert.ok(problems.some((p) => p.includes('не существует: нет-файла.js')));
  assert.ok(problems.some((p) => p.includes('неизвестный модуль: нет-такого')));
});

test('validateMap: настоящая карта репозитория сходится', async () => {
  const {readFile} = await import('node:fs/promises');
  const map = JSON.parse(await readFile(new URL('../working-test/app-map.json', import.meta.url), 'utf8'));
  const modules = parseModules(JSON.parse(await readFile(new URL('../working-test/modules.json', import.meta.url), 'utf8')));
  const tabs = parseTabs(await readFile(new URL('../working-test/source/shell.html', import.meta.url), 'utf8'));
  assert.deepEqual(validateMap(map, {modules, tabs, repo: new URL('..', import.meta.url).pathname}), []);
});

test('indexMap: элемент по id, элементы по экрану', () => {
  const index = indexMap({
    elements: [
      {id: 'a', screens: ['line']},
      {id: 'b', screens: ['line', 'report']},
    ],
  });
  assert.equal(index.element('a').id, 'a');
  assert.equal(index.element('нет'), null);
  assert.deepEqual(index.byScreen('line').map((e) => e.id), ['a', 'b']);
  assert.deepEqual(index.byScreen('report').map((e) => e.id), ['b']);
  assert.deepEqual(index.ids(), ['a', 'b']);
});

test('mapsMatch: время и commit сборки не считаются расхождением', () => {
  const base = {
    schema: 1, generated_at: '2026-12-02T00:00:00Z', baseline_commit: 'aaa',
    tabs: ['line'], screens: [], elements: [], modules: [],
  };
  // Сразу после коммита карта получает новые отметки — это не рассинхрон.
  assert.equal(mapsMatch(base, {...base, generated_at: '2026-12-02T10:00:00Z', baseline_commit: 'bbb'}), true);
  // А настоящее изменение содержимого — рассинхрон.
  assert.equal(mapsMatch(base, {...base, tabs: ['line', 'report']}), false);
  assert.equal(mapsMatch(base, {...base, screens: [{id: 'line'}]}), false);
});
