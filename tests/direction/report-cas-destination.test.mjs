import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// Дефект 1.7.28: nasReportAction() в собранном core.js собирал CAS-версию рейса
// (expected) без направления, а серверный reportVersion() сравнивает
// destination наравне с объёмом. Из-за этого правка и удаление рейса, у
// которого задано направление, отклонялись сервером 409 report-changed.
// Здесь проверяется сам контракт: состав полей клиентской версии совпадает с
// серверной, а версия рейса без направления уходит как {mode:'default'}.
const root = fileURLToPath(new URL('../..', import.meta.url));
// Каталог сборки берём из version.json (как остальные тесты канала):
// после пересборки номер build меняется, и жёсткий путь проверял бы устаревшую копию.
const build = JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8')).build;
const buildDir = path.join(root, 'working-test', 'build', build);
const coreSource = readFileSync(path.join(buildDir, 'core.js'), 'utf8');

// ---------- 1. Клиентская CAS-версия из собранного core.js ----------

function extractExpectedLiteral(source) {
  const match = source.match(/async function nasReportAction\([^)]*\)\{[\s\S]*?const expected=(\{[^;]*\});/);
  assert.ok(match, 'в nasReportAction() собранного core.js должна быть сборка const expected={...}');
  return match[1];
}

const expectedLiteral = extractExpectedLiteral(coreSource);
// Тот же самый код, что исполняет браузер: объект вычисляется на реальном log.
const buildClientVersion = new Function('log', `return (${expectedLiteral});`);

// ---------- 2. Серверный reportVersion ----------

// Серверная часть направления теперь лежит в репозитории: выражение берём
// прямо из server/src/report-store.mjs, чтобы клиент и сервер сверялись по
// настоящему коду, а не по модели.
const candidateStore = path.join(root, 'server', 'src', 'report-store.mjs');
const candidateAvailable = existsSync(candidateStore);
const SERVER_MODEL_LITERAL =
  "{volume:x.volume,timestamp:x.timestamp,timeStr:x.timeStr,comment:x.comment||'',truckId:x.truckId,shiftId:x.shiftId,destination:normalizeDestination(x.destination)||{mode:'default'},material:normalizeMaterial(x.material||'')||''}";

function extractServerLiteral(source) {
  const match = source.match(/export const reportVersion\s*=\s*x\s*=>\s*x\?(\{[^;]*\})\s*:\s*null/);
  assert.ok(match, 'в report-store.mjs должна быть строка export const reportVersion=...');
  return match[1];
}

const serverLiteral = candidateAvailable
  ? extractServerLiteral(readFileSync(candidateStore, 'utf8'))
  : SERVER_MODEL_LITERAL;

// Копия серверного normalizeDestination (server/src/line-rules.mjs): отсутствие
// поля — «по месту», объект — только с непустым названием.
const DESTINATION_MODES = ['default', 'local', 'object'];
function normalizeDestination(input) {
  if (input == null) return {mode: 'default'};
  if (typeof input !== 'object' || Array.isArray(input) || !DESTINATION_MODES.includes(input.mode)) return null;
  if (input.mode !== 'object') return {mode: input.mode};
  if (typeof input.label !== 'string') return null;
  const label = input.label.trim();
  return label && label.length <= 64 ? {mode: 'object', label} : null;
}
// Материал: свободная подпись, пусто — материал по умолчанию (как на сервере).
function normalizeMaterial(input) {
  if (input == null) return '';
  if (typeof input !== 'string') return null;
  const name = input.trim().replace(/\s+/g, ' ');
  return name.length <= 40 ? name : null;
}
const buildServerVersion = new Function('normalizeDestination', 'normalizeMaterial', 'x', `return x ? (${serverLiteral}) : null;`);

function serverVersion(log) {
  return buildServerVersion(normalizeDestination, normalizeMaterial, log);
}
function clientVersion(log) {
  return buildClientVersion(log);
}

const trip = (overrides = {}) => ({
  id: 'load_1',
  shiftId: 'shift-1',
  truckId: 'truck-1',
  volume: 12,
  timestamp: 1795000000000,
  timeStr: '10:35',
  comment: '',
  createdBy: 'Прораб',
  ...overrides
});

// ---------- Тесты ----------

test('CAS-версия рейса содержит destination и совпадает с серверным reportVersion по составу полей', () => {
  const withDirection = trip({destination: {mode: 'object', label: 'Новгородский пр.'}});
  const clientKeys = Object.keys(clientVersion(withDirection)).sort();
  const serverKeys = Object.keys(serverVersion(withDirection)).sort();

  assert.deepEqual(clientKeys, serverKeys, 'клиент и сервер обязаны сравнивать одинаковый набор полей');
  assert.ok(clientKeys.includes('destination'), 'destination обязан входить в CAS-версию рейса');
  assert.ok(clientKeys.includes('material'), 'material обязан входить в CAS-версию рейса');
  assert.equal(candidateAvailable, true, 'серверный кандидат с направлением должен быть доступен для сверки');
});

test('рейс с направлением: клиентская версия совпадает с серверной (правка не даёт 409 report-changed)', () => {
  const cases = [
    {mode: 'object', label: 'Новгородский пр.'},
    {mode: 'local'},
    {mode: 'default'},
    // Название с пробелами по краям сервер нормализует сам — CAS обязан сойтись.
    {mode: 'object', label: '  Пушкин  '}
  ];
  for (const destination of cases) {
    const log = trip({destination});
    const expected = clientVersion(log);
    assert.deepEqual(
      serverVersion(expected),
      serverVersion(log),
      `версия рейса с направлением ${JSON.stringify(destination)} обязана совпасть с серверной`
    );
  }
});

test('рейс без направления уходит как {mode:\'default\'}', () => {
  for (const log of [trip(), trip({destination: null})]) {
    const expected = clientVersion(log);
    assert.deepEqual(expected.destination, {mode: 'default'});
    assert.deepEqual(serverVersion(expected), serverVersion(log));
  }
});

test('удаление рейса с направлением опирается на ту же версию (общий nasReportAction)', () => {
  // report.delete и report.update идут через одну сборку expected: проверяем,
  // что удаление рейса с направлением не расходится с серверной версией.
  const log = trip({destination: {mode: 'object', label: 'Новгородский пр.'}, comment: 'без ТТН'});
  assert.deepEqual(serverVersion(clientVersion(log)), serverVersion(log));
});

test('в собранном комплекте нет другой сборки CAS-версии рейса без destination', () => {
  const offenders = [];
  for (const name of readdirSync(buildDir)) {
    if (!name.endsWith('.js')) continue;
    const source = readFileSync(path.join(buildDir, name), 'utf8');
    for (const line of source.split('\n')) {
      if (!/\bexpected\s*=\s*\{/.test(line)) continue;
      if (!/volume:/.test(line)) continue;
      if (!/destination:/.test(line)) offenders.push(`${name}: ${line.trim().slice(0, 200)}`);
    }
  }
  assert.deepEqual(offenders, [], 'каждая сборка expected для рейса обязана содержать destination');
});

test('рейс с материалом: клиентская версия совпадает с серверной', () => {
  for (const material of ['Обочина', '  Песок  карьерный ', '', undefined]) {
    const log = trip({material, destination: {mode: 'local'}});
    const expected = clientVersion(log);
    assert.deepEqual(serverVersion(expected), serverVersion(log),
      `версия рейса с материалом ${JSON.stringify(material)} обязана совпасть с серверной`);
    if (material === undefined || material === '') assert.equal(serverVersion(expected).material, '');
  }
  // Материал участвует в CAS: версии, отличающиеся только им, не равны.
  assert.notDeepEqual(serverVersion(trip({material: 'Песок'})), serverVersion(trip({material: 'Обочина'})));
});
