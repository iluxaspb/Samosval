import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// №41. Один исполняемый источник правил материала и направления.
//
// Правила очистки названия материала (пробелы, trim, предел 40) и разбора
// направления (default/local/object) общие для двух потребителей:
//   * Линия — классический скрипт features/direction-ui.js;
//   * Табель — ES-модуль tabel-v2/line-materials.mjs (через workspace.mjs).
// Общий источник — tabel-v2/material-rules.js: синхронный классический скрипт
// с globalThis.SamosvalMaterialRules и module.exports, который Табель
// импортирует тем же путём. Тест проверяет тождество объекта и функций,
// совпадение результатов и сохранение РАЗНЫХ прикладных ключей и подписей.

const root = fileURLToPath(new URL('../..', import.meta.url));
const files = {
  rules: path.join(root, 'working-test', 'tabel-v2', 'material-rules.js'),
  line: path.join(root, 'working-test', 'tabel-v2', 'line-materials.mjs'),
  direction: path.join(root, 'working-test', 'source', 'features', 'direction-ui.js'),
  shell: path.join(root, 'working-test', 'source', 'shell.html'),
};

function read(name) {
  try {
    return readFileSync(files[name], 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

const rulesSource = read('rules');
const lineSource = read('line');
const directionSource = read('direction');
const shellSource = read('shell');

let LM = null;
let lmError = null;
try {
  LM = await import('../../working-test/tabel-v2/line-materials.mjs');
} catch (error) {
  lmError = error;
}

// Загрузка общего источника в отдельный корень: так проверяется и защита от
// повторной инициализации, и то, что файл работает классическим скриптом.
function loadRulesIn(sandbox, source = rulesSource) {
  assert.equal(typeof source, 'string', 'общий источник правил не найден');
  const box = {exports: {}};
  const factory = new Function('window', 'module', 'exports', source);
  factory(sandbox, box, box.exports);
  return {rules: sandbox.SamosvalMaterialRules, exported: box.exports};
}

// Фиктивный документ: direction-ui.js при инициализации ставит перехват
// выгрузки PNG через document.addEventListener. В Node настоящего документа
// нет, но `undefined` давал TypeError внутри installPngHook и прятал
// инициализацию. Ошибки не глушим: сломанный скрипт по-прежнему упадёт.
function stubDocument() {
  const listeners = [];
  return {
    head: null,
    listeners,
    addEventListener(type, handler) { listeners.push({type, handler}); },
    removeEventListener(type, handler) {
      const at = listeners.findIndex((it) => it.type === type && it.handler === handler);
      if (at >= 0) listeners.splice(at, 1);
    },
  };
}

function loadDirection(source = directionSource, rules = null) {
  assert.equal(typeof source, 'string', 'direction-ui.js не найден');
  const fakeWindow = {};
  if (rules) fakeWindow.SamosvalMaterialRules = rules;
  const module = {exports: {}};
  const document = stubDocument();
  const factory = new Function('window', 'document', 'module', 'exports', source);
  factory(fakeWindow, document, module, module.exports);
  return {api: module.exports, fakeWindow, document};
}

const MATERIALS = [
  null,
  undefined,
  '',
  '   ',
  '\t\n ',
  'Песок',
  '  Песок   мытый ',
  'Песок\t\tмытый',
  'Песок\nмытый',
  'Песок\r\nмытый',
  '\u00a0Песок\u00a0мытый\u00a0',
  'x'.repeat(39),
  'x'.repeat(40),
  'x'.repeat(41),
  'x'.repeat(60),
  '  ' + 'x'.repeat(60) + '  ',
  'Гравий — кириллица',
  'Щебень\u0000фракция',
  0,
  123,
  true,
  [],
  {},
];

const DESTINATIONS = [
  undefined,
  null,
  {},
  'local',
  'object',
  'default',
  {mode: 'default'},
  {mode: 'local'},
  {mode: 'local', label: 'игнорируется'},
  {mode: 'object', label: ' Карьер '},
  {mode: 'object', label: ''},
  {mode: 'object', label: '   '},
  {mode: 'object'},
  {mode: 'object', label: 'Новгородский пр.', material: ' Песок '},
  {mode: 'нестандартный'},
  {mode: 0},
  {label: 'Без режима'},
  {mode: 'local', scope: 'shift'},
];

test('общий источник правил существует и загружается синхронно как классический скрипт', () => {
  const {rules, exported} = loadRulesIn({});
  assert.equal(typeof rules, 'object', 'material-rules.js не выставил SamosvalMaterialRules');
  assert.equal(exported, rules, 'module.exports должен быть тем же объектом');
  assert.equal(rules.MATERIAL_MAX, 40, 'предел материала остаётся 40');
  for (const name of ['normalizeMaterialName', 'normalizeDestination']) {
    assert.equal(typeof rules[name], 'function', name + ' отсутствует в общем источнике');
  }
});

test('line-materials.mjs получает тот же объект при импорте (вход Табеля)', () => {
  assert.equal(lmError, null, 'line-materials.mjs не загрузился: ' + (lmError && lmError.message));
  assert.equal(typeof globalThis.SamosvalMaterialRules, 'object',
    'импорт Табеля должен сам поднять общий источник');
  assert.equal(typeof LM.normalizeMaterialName, 'function');
  assert.equal(typeof LM.lineMaterialKey, 'function');
});

test('в потребителях нет своей очистки и своего предела — только общий источник', () => {
  assert.equal(typeof lineSource, 'string', 'line-materials.mjs не найден');
  assert.equal(typeof directionSource, 'string', 'direction-ui.js не найден');
  const whitespace = /replace\(\/\\s\+\/g/;
  assert.equal(whitespace.test(directionSource), false,
    'в direction-ui.js осталась своя очистка пробелов');
  assert.equal(whitespace.test(lineSource), false,
    'в line-materials.mjs осталась своя очистка пробелов');
  assert.equal(/MATERIAL_MAX\s*=\s*40/.test(directionSource), false,
    'в direction-ui.js остался свой предел материала');
  assert.equal(/MATERIAL_MAX\s*=\s*40/.test(lineSource), false,
    'в line-materials.mjs остался свой предел материала');
  assert.equal((rulesSource.match(/replace\(\/\\s\+\/g/g) || []).length, 1,
    'очистка материала должна быть в одном месте');
  assert.match(lineSource, /import\s+['"]\.\/material-rules\.js['"]/,
    'Табель обязан импортировать тот же файл правил');
  assert.match(directionSource, /RULES\.normalizeMaterialName/,
    'Линия обязана брать очистку из общего источника');
  assert.match(directionSource, /RULES\.normalizeDestination/,
    'Линия обязана брать разбор направления из общего источника');
  assert.match(directionSource, /MATERIAL_MAX\s*=\s*RULES\.MATERIAL_MAX/,
    'maxlength поля материала берётся из общего предела');
});

test('Линия и Табель используют одни и те же функции общего объекта', () => {
  assert.equal(lmError, null, 'line-materials.mjs не загрузился: ' + (lmError && lmError.message));
  const rules = globalThis.SamosvalMaterialRules;
  const {api} = loadDirection(directionSource, rules);
  assert.equal(api.normalizeMaterialName, rules.normalizeMaterialName,
    'Линия экспортирует не ту функцию очистки');
  assert.equal(api.normalizeDestination, rules.normalizeDestination,
    'Линия экспортирует не ту функцию разбора направления');
  assert.equal(LM.normalizeMaterialName, rules.normalizeMaterialName,
    'Табель экспортирует не ту функцию очистки (ожидается тот же function-object)');
  assert.equal(LM.normalizeMaterialName(null), rules.normalizeMaterialName(null));
});

test('очистка названия совпадает у Линии и Табеля на всех границах', () => {
  assert.equal(lmError, null, 'line-materials.mjs не загрузился: ' + (lmError && lmError.message));
  const {api} = loadDirection(directionSource, globalThis.SamosvalMaterialRules);
  for (const value of MATERIALS) {
    const expected = api.normalizeMaterialName(value);
    assert.equal(LM.normalizeMaterialName(value), expected,
      'расхождение очистки для ' + JSON.stringify(value));
    assert.equal(expected.length > 40, false, 'длина больше 40 для ' + JSON.stringify(value));
    assert.equal(/\s{2,}/.test(expected), false, 'двойные пробелы для ' + JSON.stringify(value));
    assert.equal(expected, expected.trim(), 'не обрезано по краям: ' + JSON.stringify(value));
  }
  const {api: fresh} = loadDirection(directionSource, globalThis.SamosvalMaterialRules);
  assert.equal(fresh.normalizeMaterialName('  Песок   мытый '), 'Песок мытый');
  assert.equal(fresh.normalizeMaterialName('x'.repeat(41)).length, 40);
  assert.equal(fresh.normalizeMaterialName('\tПесок\nмытый '), 'Песок мытый');
});

test('разбор направления совпадает, а прикладные ключи и подписи остаются разными', () => {
  assert.equal(lmError, null, 'line-materials.mjs не загрузился: ' + (lmError && lmError.message));
  const {api} = loadDirection(directionSource, globalThis.SamosvalMaterialRules);
  const labels = {material: 'Гранулят', direction: 'Пушкин АБЗ-1', local: 'По месту'};
  const mapping = {default: labels.direction, local: labels.local, object: null};
  for (const destination of DESTINATIONS) {
    const parsed = api.normalizeDestination(destination);
    assert.deepEqual(Object.keys(parsed).sort(), ['label', 'mode'],
      'разбор направления вернул лишние поля для ' + JSON.stringify(destination));
    const key = LM.lineMaterialKey({volume: 0, material: '', destination}, labels);
    const expected = parsed.mode === 'object' ? parsed.label : mapping[parsed.mode];
    assert.equal(key.direction, expected,
      'Табель иначе понял направление ' + JSON.stringify(destination));
    assert.deepEqual(Object.keys(key).sort(), ['direction', 'material'],
      'пара Табеля остаётся {material,direction}');
  }

  // Линия: пустой object хранит ключ 'object:' и подпись «другой объект».
  assert.equal(api.directionKey({mode: 'object', label: ''}), 'object:');
  assert.equal(api.directionLabel({mode: 'object', label: ''}), 'другой объект');
  assert.equal(api.directionKey({mode: 'local'}), 'local');
  assert.equal(api.directionLabel({mode: 'local'}), 'по месту');
  assert.equal(api.directionLabel({mode: 'default'}), 'по умолчанию');

  // Табель: пустой object оставляет направление пустым и подставляет
  // сохранённое значение только там, где это дело вызывающего.
  assert.deepEqual(
    LM.lineMaterialKey({volume: 5, material: 'Обочина', destination: {mode: 'object', label: '  '}}, {}),
    {material: 'Обочина', direction: ''});
  assert.deepEqual(
    LM.lineMaterialKey({volume: 5, material: '', destination: {mode: 'local'}}, {}),
    {material: '', direction: 'По месту'});
  assert.deepEqual(
    LM.lineMaterialKey({volume: 5, material: '', destination: {mode: 'local'}}, {local: 'Местный'}),
    {material: '', direction: 'Местный'});
  assert.deepEqual(
    LM.lineMaterialKey({volume: 5, material: '', destination: {mode: 'default'}}, labels),
    {material: 'Гранулят', direction: 'Пушкин АБЗ-1'});
});

test('каждый вызов разбора направления независим: Object.assign не протекает', () => {
  assert.equal(lmError, null, 'line-materials.mjs не загрузился: ' + (lmError && lmError.message));
  const {api} = loadDirection(directionSource, globalThis.SamosvalMaterialRules);
  const first = api.normalizeDestination({mode: 'object', label: 'Карьер'});
  const second = api.normalizeDestination({mode: 'object', label: 'Карьер'});
  assert.notEqual(first, second, 'разбор вернул один и тот же объект');
  first.label = 'изменено';
  assert.equal(second.label, 'Карьер');

  // Как в direction-ui.js:735,739 — результат дополняется полем material.
  const status = {pendingDirection: {mode: 'object', label: 'Карьер', material: '  Песок '}};
  const withMaterial = Object.assign(api.normalizeDestination(status.pendingDirection),
    {material: api.normalizeMaterialName(status.pendingDirection.material)});
  assert.deepEqual(withMaterial, {mode: 'object', label: 'Карьер', material: 'Песок'});
  const clean = api.normalizeDestination(status.pendingDirection);
  assert.equal('material' in clean, false, 'поле material протекло в разбор направления');
  assert.deepEqual(clean, {mode: 'object', label: 'Карьер'});
});

test('повторная инициализация не подменяет объект правил', () => {
  const sandbox = {};
  const first = loadRulesIn(sandbox);
  const second = loadRulesIn(sandbox);
  assert.equal(second.rules, first.rules, 'повторная загрузка создала второй объект правил');
  assert.equal(second.rules.normalizeMaterialName, first.rules.normalizeMaterialName);
  assert.equal(second.exported, first.rules, 'module.exports расходится с глобальным объектом');

  // Тот же объект приходит в Линию, даже если классический скрипт уже отработал.
  const {api, fakeWindow, document} = loadDirection(directionSource, first.rules);
  assert.equal(fakeWindow.SamosvalMaterialRules, first.rules);
  assert.equal(api.normalizeMaterialName, first.rules.normalizeMaterialName);
  // Фиктивный документ принял перехват PNG: инициализация дошла до него и не
  // упала на undefined (иначе TypeError прятался в console.warn).
  assert.ok(document.listeners.some((item) => item.type === 'wt-lazy-loaded'),
    'installPngHook не установил перехват: фиктивный документ не подошёл');
});

test('отдельный вход в Табель: только импорт, без открытой Линии', () => {
  const script = [
    "const before = typeof globalThis.SamosvalMaterialRules;",
    "const LM = await import('./working-test/tabel-v2/line-materials.mjs');",
    "const rules = globalThis.SamosvalMaterialRules;",
    "console.log(JSON.stringify({",
    "  before,",
    "  rules: typeof rules,",
    "  max: rules && rules.MATERIAL_MAX,",
    "  identity: typeof rules === 'object'",
    "    && LM.normalizeMaterialName === rules.normalizeMaterialName",
    "    && rules.normalizeDestination({mode: 'local'}).mode === 'local',",
    "  name: LM.normalizeMaterialName('  Песок\\t\\tмытый '),",
    "  long: LM.normalizeMaterialName('y'.repeat(60)).length,",
    "  key: LM.lineMaterialKey({volume: 1, material: '', destination: {mode: 'object', label: ''}}, {}),",
    "}));",
  ].join('\n');
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root,
    encoding: 'utf8',
    env: {...process.env, NODE_OPTIONS: ''},
    timeout: 60000,
  });
  assert.equal(run.status, 0, 'дочерний Node завершился с ошибкой: ' + (run.stderr || '').slice(0, 800));
  const out = JSON.parse(run.stdout.trim().split('\n').pop());
  assert.deepEqual(out, {
    before: 'undefined',
    rules: 'object',
    max: 40,
    identity: true,
    name: 'Песок мытый',
    long: 40,
    key: {material: '', direction: ''},
  });
});

test('контроль чувствителен: своя копия правил в одном потребителе ломает равенство', () => {
  assert.equal(lmError, null, 'line-materials.mjs не загрузился: ' + (lmError && lmError.message));
  const delegate = 'var normalizeMaterialName = RULES.normalizeMaterialName;';
  assert.equal(directionSource.includes(delegate), true,
    'в direction-ui.js нет ожидаемого присваивания из общего источника');
  const diverged = directionSource.replace(delegate,
    'var normalizeMaterialName = function (value) {'
    + " return String(value == null ? '' : value).replace(/\\s+/g, ' ').trim(); };");
  assert.notEqual(diverged, directionSource, 'подмена копии не применилась');
  const {api} = loadDirection(diverged, globalThis.SamosvalMaterialRules);
  const probe = 'z'.repeat(60);
  const expected = LM.normalizeMaterialName(probe);
  assert.notEqual(api.normalizeMaterialName(probe), expected,
    'подменённая копия дала тот же результат — проверка не поймает расхождение');
  const {api: real} = loadDirection(directionSource, globalThis.SamosvalMaterialRules);
  assert.equal(real.normalizeMaterialName(probe), expected,
    'настоящий потребитель должен совпадать с Табелем');
});

test('формат итога смены не изменился: округление, порядок, ГАИ и отменённые', () => {
  assert.equal(lmError, null, 'line-materials.mjs не загрузился: ' + (lmError && lmError.message));
  const labels = {material: 'Гранулят', direction: 'Пушкин АБЗ-1', local: 'По месту'};
  const trips = [
    {volume: 0.1, material: 'Песок\t\tмытый', destination: {mode: 'local'}},
    {volume: 0.2, material: ' Песок  мытый ', destination: {mode: 'local'}},
    {volume: 0.0004, material: 'Песок мытый', destination: {mode: 'local'}},
    {volume: 30, material: 'Обочина', destination: {mode: 'object', label: 'Карьер'}},
    {volume: 10, material: '', destination: {mode: 'default'}, isGAI: true},
    {volume: 23, material: 'Песок мытый', destination: {mode: 'local'}, cancelled: true},
  ];
  assert.deepEqual(LM.aggregateLineMaterials(trips, labels), [
    {material: 'Обочина', direction: 'Карьер', volume: 30},
    {material: 'Песок мытый', direction: 'По месту', volume: 0.3},
  ]);
});

test('группировка держит пару: один материал с разными направлениями и разные материалы с одним', () => {
  assert.equal(lmError, null, 'line-materials.mjs не загрузился: ' + (lmError && lmError.message));
  const labels = {material: 'Гранулят', direction: 'Пушкин АБЗ-1', local: 'По месту'};
  // Один материал, два разных направления: слить их в одну строку нельзя.
  const oneMaterial = [
    {volume: 5, material: 'Песок', destination: {mode: 'object', label: 'Карьер'}},
    {volume: 7, material: 'Песок', destination: {mode: 'object', label: 'Полигон'}},
  ];
  // Разные материалы, одно направление: тоже две строки, материал не теряется.
  const oneDirection = [
    {volume: 5, material: 'Песок', destination: {mode: 'object', label: 'Карьер'}},
    {volume: 3, material: 'Щебень', destination: {mode: 'object', label: 'Карьер'}},
  ];
  assert.deepEqual(LM.aggregateLineMaterials(oneMaterial, labels), [
    {material: 'Песок', direction: 'Карьер', volume: 5},
    {material: 'Песок', direction: 'Полигон', volume: 7},
  ]);
  assert.deepEqual(LM.aggregateLineMaterials(oneDirection, labels), [
    {material: 'Песок', direction: 'Карьер', volume: 5},
    {material: 'Щебень', direction: 'Карьер', volume: 3},
  ]);
});

// Контрольный счётчик: заведомо неверная группировка только по одному полю.
function aggregateLossy(trips, labels, field) {
  const groups = new Map();
  for (const trip of trips) {
    const pair = LM.lineMaterialKey(trip, labels);
    const key = field === 'material' ? pair.material : pair.direction;
    const group = groups.get(key) || (field === 'material'
      ? {material: pair.material, direction: '*', volume: 0}
      : {material: '*', direction: pair.direction, volume: 0});
    group.volume += Number(trip.volume) || 0;
    groups.set(key, group);
  }
  return [...groups.values()];
}

test('негативный контроль: потеря направления или материала ломает ожидаемый итог', () => {
  assert.equal(lmError, null, 'line-materials.mjs не загрузился: ' + (lmError && lmError.message));
  const labels = {material: 'Гранулят', direction: 'Пушкин АБЗ-1', local: 'По месту'};
  const oneMaterial = [
    {volume: 5, material: 'Песок', destination: {mode: 'object', label: 'Карьер'}},
    {volume: 7, material: 'Песок', destination: {mode: 'object', label: 'Полигон'}},
  ];
  const oneDirection = [
    {volume: 5, material: 'Песок', destination: {mode: 'object', label: 'Карьер'}},
    {volume: 3, material: 'Щебень', destination: {mode: 'object', label: 'Карьер'}},
  ];
  // Потеря направления сливает два рейса в одну строку — проверка выше это ловит.
  const byMaterial = aggregateLossy(oneMaterial, labels, 'material');
  assert.equal(byMaterial.length, 1, 'контроль не потерял направление — он не контроль');
  assert.notDeepEqual(byMaterial, LM.aggregateLineMaterials(oneMaterial, labels));
  // Потеря материала сливает два разных материала с одним направлением.
  const byDirection = aggregateLossy(oneDirection, labels, 'direction');
  assert.equal(byDirection.length, 1, 'контроль не потерял материал — он не контроль');
  assert.notDeepEqual(byDirection, LM.aggregateLineMaterials(oneDirection, labels));
});

test('правила подключены в shell.html до модуля Линии', () => {
  assert.equal(typeof shellSource, 'string', 'shell.html не найден');
  const tag = '<script src="./working-test/tabel-v2/material-rules.js"></script>';
  const at = shellSource.indexOf(tag);
  assert.notEqual(at, -1, 'в shell.html нет тега общего источника правил');
  const marker = shellSource.indexOf('<!-- TEST-MODULE:direction-ui -->');
  assert.notEqual(marker, -1, 'в shell.html нет маркера модуля Линии');
  assert.ok(at < marker, 'правила обязаны загрузиться раньше модуля Линии');
  assert.equal(shellSource.split(tag).length - 1, 1, 'тег общего источника должен быть один');
  assert.equal(/material-rules\.js"\s+type="module"/.test(shellSource), false,
    'правила подключаются классическим скриптом');
});