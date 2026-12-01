// Task 4 плана «Материалы Линии на листке и живой перенос в Табель»:
// Линия сама после каждой успешной операции пишет материалы в смену Табеля.
// Проверка по тексту исходников — как в working-test/source/core/shift-kind-at-start.test.mjs:
// сборка этих файлов не требует DOM, а контракт вызовов виден в исходнике.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

const entry = read('working-test/tabel-v2/entry.mjs');
const runtime = read('working-test/source/core/21-nas-runtime.js');
const shifts = read('working-test/source/core/15-shifts.js');

// Тело функции по её объявлению: до следующего объявления на верхнем уровне.
function body(source, marker) {
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, 'не найдено объявление ' + marker);
  const rest = source.slice(start + marker.length);
  const end = rest.search(/\n  (async )?function /);
  return end < 0 ? rest : rest.slice(0, end);
}

test('entry.mjs: экспортирует syncLineMaterials как тонкую обёртку над рантаймом', () => {
  assert.match(entry, /export async function syncLineMaterials\(host, request = \{\}\)/, 'есть экспорт syncLineMaterials(host, request)');
  assert.match(entry, /instance\.syncLineMaterials\(request\)/, 'обёртка вызывает instance.syncLineMaterials(request)');
  assert.match(entry, /syncLineMaterials: \(request\) => runtime\.syncLineMaterials\(request\)/, 'рантайм открыт как instance.syncLineMaterials');
  const wrapper = body(entry, 'export async function syncLineMaterials(host, request = {}) {');
  assert.match(wrapper, /open\(host, false, \{ backgroundMode: true \}\)/, 'как ensureDay: открывает instance в фоне');
  assert.match(wrapper, /instance\.scope !== storageScope\(initial\)/, 'сверяет scope сеанса');
  assert.match(wrapper, /instance\.runtimeId !== initial\.runtimeId/, 'сверяет runtimeId сеанса');
});

test('21-nas-runtime.js: queueLineMaterialsSync с защитой от наложения и задержкой 800 мс', () => {
  assert.match(runtime, /function queueLineMaterialsSync\(\)\{/, 'есть функция queueLineMaterialsSync()');
  assert.match(runtime, /let lineMaterialsSyncPending=false,lineMaterialsSyncTimer=null;/, 'есть модульные lineMaterialsSyncPending/lineMaterialsSyncTimer');
  const queue = body(runtime, 'function queueLineMaterialsSync(){');
  assert.match(queue, /if\(!state\.shift\)return;/, 'без открытой смены — выход');
  assert.match(queue, /clearTimeout\(lineMaterialsSyncTimer\)/, 'повторный вызов снимает прежний таймер');
  assert.match(queue, /setTimeout\([\s\S]{0,120}?800\)/, 'задержка 800 мс схлопывает серию вызовов');
  const run = body(runtime, 'async function runLineMaterialsSync(){');
  assert.match(run, /if\(lineMaterialsSyncPending\)/, 'вторая запись не накладывается на текущую');
  assert.match(run, /new URL\('\.\/working-test\/tabel-v2\/entry\.mjs',document\.baseURI\)/, 'импорт entry.mjs — как loadNasMaterialTransfer');
  assert.match(run, /module\.syncLineMaterials\(tabelV2Host\(\),\{objectId:shift\.objectId/, 'вызов syncLineMaterials с objectId смены');
  assert.match(run, /date:lineDateIso\(shift\.startDate\|\|nowDateStr\(\)\)/, 'дата смены в ISO');
  assert.match(run, /kind:shift\.workShift\|\|'day'/, 'тип смены day/night');
  assert.match(run, /trips:getLogs\(\)/, 'рейсы — getLogs() текущей смены (без архивных восстановленных)');
  assert.match(run, /sourceId:shift\.id/, 'источник — id смены линии');
  assert.match(run, /directionMaterialLabelFor/, 'материал по умолчанию — из настроек объекта (direction-ui.js)');
  assert.match(run, /local:'По месту'/, 'направление «по месту»');
  assert.match(run, /catch\(error\)\{console\.warn\('\[line-materials\]',error\);\}/, 'ошибка Табеля только в консоль');
});

test('21-nas-runtime.js: синк вызывается после nasRefreshLine в путях операции линии', () => {
  const report = body(runtime, 'async function nasReportAction(type,log,data){');
  assert.match(report, /await nasRefreshLine\(\);\s*queueLineMaterialsSync\(\);/,
    'правка/удаление рейса: queueLineMaterialsSync после nasRefreshLine');
  const membership = body(runtime, 'async function nasChangeMembership(id,adding){');
  assert.match(membership, /await nasRefreshLine\(\);\s*queueLineMaterialsSync\(\);/,
    'состав линии: queueLineMaterialsSync после nasRefreshLine');
  const replay = body(runtime, 'async function replayNasOfflineJournal() {');
  assert.match(replay, /offlineAdoptResult\(op,result\)[\s\S]{0,400}?queueLineMaterialsSync\(\)/,
    'погрузка/ТТН/направление: подтверждённая операция очереди запускает синк');
});

test('21-nas-runtime.js: закрытие смены не запускает живой синк (там свой перенос)', () => {
  const close = body(runtime, 'async function nasCloseCurrentShift(shiftId){');
  assert.doesNotMatch(close, /queueLineMaterialsSync/, 'в закрытии смены вызова нет');
});

test('15-shifts.js: после открытия смены вызывается queueLineMaterialsSync под try/catch', () => {
  const open = body(shifts, 'async function openTabelShiftForLine(objName, objId){');
  assert.match(open, /module\.ensureDay\(tabelV2Host\(\)/, 'смена сначала открывается в Табеле');
  assert.match(open, /ensureDay[\s\S]{0,400}?try\{queueLineMaterialsSync\(\);\}catch\(error\)\{console\.warn\('\[line-materials\]',error\);\}/,
    'после ensureDay — синк, обёрнутый в try/catch с console.warn');
});

// Замечание владельца 01.12.2026: шестерёнка «Настройки линии» в шапке
// открывала не только окно настроек объекта, но и сам Табель — человек
// оказывался внутри чужой вкладки. Настройки должны показываться поверх
// «Линии», не выводя табель на экран.
test('entry.mjs: режим «только настройки» не выводит табель на экран', () => {
  assert.match(entry, /container\.hidden=backgroundMode\|\|settingsOnly/,
    'при settingsOnly контейнер табеля скрыт');
  const show = body(entry, 'async show(settings=false){');
  assert.match(show, /if\(settings\)\{await runtime\.settings\(host\.session\(\)\.objectId\);return;\}/,
    'show(settings) открывает окно настроек, не показывая табель');
  assert.doesNotMatch(show, /container\.hidden=false;[\s\S]{0,80}runtime\.show\(\);\s*if\(settings\)/,
    'прежнего «показать табель, потом настройки» больше нет');
  assert.match(entry, /if \(settingsOnly\) await runtime\.settings\(initial\.objectId\);/,
    'настройки ждут своего окна и ошибка не теряется в необработанном отказе');
});

test('19-navigation.js: openTabelV2(settingsOnly) не переключает вкладки', () => {
  const nav = read('working-test/source/core/19-navigation.js');
  const open = body(nav, 'async function openTabelV2(settingsOnly, requestFirst = false) {');
  const settingsReturn = open.indexOf('if (settingsOnly) return true;');
  assert.notEqual(settingsReturn, -1, 'есть ранний выход для режима настроек');
  const tabSwitch = open.indexOf("document.querySelectorAll('.tab-content')");
  assert.ok(settingsReturn < tabSwitch, 'выход стоит до гашения вкладок');
  assert.ok(settingsReturn < open.indexOf("getElementById('nav-tabel-v2')"),
    'выход стоит до подсветки кнопки «Табель»');
  const shell = read('working-test/source/shell.html');
  assert.match(shell, /class="tabel-object-gear" onclick="openTabelV2\(true\)"[^>]*aria-label="Настройки линии"/,
    'шестерёнка в шапке по-прежнему зовёт openTabelV2(true)');
});
