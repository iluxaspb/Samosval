// Регрессионный тест «спокойной линии» (жалоба владельца 23.11.2026):
// жёлтый баннер «Ошибка загрузки … нажмите точку синхронизации» мельтешил
// на каждый фоновый сбой чтения, а карточки «Линии» дёргались от полной
// перерисовки неизменных снапшотов и FLIP-анимации без реального сдвига.
//
// Правила, которые держит этот файл:
// 1) баннер «Ошибка загрузки» — только когда НИ ОДИН успешный источник ещё
//    не читался (первичная загрузка не удалась); фоновый сбой источника с
//    уже успешным чтением даёт состояние degraded: баннер скрыт, ошибка
//    видна на точке синхронизации (жёлтая, без пульсации) и в диагностике;
// 2) неизменный снапшот линии (applyNasSession/acceptNasLineSnapshot) не
//    гоняет renderAll/renderLine; изменившийся — гоняет;
// 3) FLIP-анимация пересортировки не запускается, если порядок карточек
//    не изменился;
// 4) nasActiveRefresh не перечитывает источник, чья последняя ошибка моложе
//    текущего бэкоффа надзирателя (26-nas-resume);
// 5) фоновая ошибка чтения монет при подтверждённом кошельке не поднимает
//    глобальный баннер (nasGameReadError пишет ошибку только в точку).
// Запуск: node --test working-test/source/core/39-line-calm.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const here = path.dirname(fileURLToPath(import.meta.url));
const formattingSrc = readFileSync(path.join(here, '03-formatting.js'), 'utf8');
const runtimeSrc = readFileSync(path.join(here, '21-nas-runtime.js'), 'utf8');
const lineUiSrc = readFileSync(path.join(here, '18-line-ui.js'), 'utf8');
const cssSrc = readFileSync(path.join(here, '..', 'styles', 'style-04.css'), 'utf8');

function functionBody(src, name) {
  // async-функции ищем вместе с модификатором, иначе тело без него не парсится.
  let start = src.indexOf('function ' + name);
  const asyncAt = src.lastIndexOf('async function ' + name);
  if (asyncAt >= 0 && (start < 0 || asyncAt <= start)) start = asyncAt;
  assert.ok(start >= 0, 'нет функции ' + name);
  // Тело начинается после списка параметров: параметры вида {force=true}={}
  // содержат собственные фигурные скобки, поэтому ищем закрывающую ")" и
  // только затем открывающую "{" тела функции.
  const parens = src.indexOf('(', start);
  let parenDepth = 0, bodyOpen = -1;
  for (let i = parens; i < src.length && bodyOpen < 0; i++) {
    if (src[i] === '(') parenDepth++;
    else if (src[i] === ')') { parenDepth--; if (!parenDepth) bodyOpen = src.indexOf('{', i); }
  }
  let depth = 0, i = bodyOpen, end = i;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (!depth) { end = i; break; } }
  }
  return src.slice(start, end + 1);
}

// ===== Часть 1: баннер только при реальной проблеме =====

// vm-харнес реального getSyncStatus: зависимости описаны минимально, чтобы
// путь «ошибка источника» ветвился ровно по everConnected — так поле называется
// в 00-config-state.js и так его пишет markSync.
function runGetSyncStatus({ errors, everConnected, queued = 0, offline = false, role = 'driver' }) {
  let calls = 0;
  const context = {
    offlinePendingCount: () => queued,
    offlineServerUnreachable: offline,
    offlineStatusSince: 0,
    OFFLINE_UI_GRACE_MS: 3000,
    syncState: { errors, everConnected, fromCache: {}, docCount: {}, pendingWrites: {}, lastSuccessAt: 0 },
    navigator: { onLine: true },
    currentUserRole: role,
    initialized: true,
    permissionsLoaded: true,
    pendingOps: 0,
    offlineUnreviewedFailures: () => [],
    Date,
  };
  const result = vm.runInNewContext(functionBody(formattingSrc, 'getSyncStatus') + '\ngetSyncStatus()', context);
  return result;
}

test('v2: legacy-снимок выключается сразу после старта моста', () => {
  assert.match(runtimeSrc, /lineEnabled:nasLegacyLineReadAllowed/, 'v1-подписка проверяет владельца линии');
  // Гейт считается по непустому v2-списку смен: не-участнику v1-снимок вернул бы
  // содержимое чужой смены (старое чтение участие не проверяет), поэтому линию
  // в этом случае ведёт v2 — подтверждённой пустотой.
  assert.match(runtimeSrc, /function nasLegacyLineReadAllowed\(\)[\s\S]*?if\(nasV2BridgeActive&&!nasV2Unsupported\)\{[\s\S]*?return !nasV2Listed;/,
    'пока мост поднят и в списке есть открытая смена, v1-снимок не запрашивается');
  assert.match(runtimeSrc, /nasV2BridgeActive=true/,
    'мост объявляет себя владельцем линии при старте');
  assert.match(runtimeSrc, /status===404\|\|status===405\|\|status===426\|\|status===501\)nasV2Unsupported=true/,
    'старый сервер без v2-маршрутов возвращает линию на v1');
  assert.match(runtimeSrc, /nasV2BridgeLive=false;nasV2LineRefused=false;[\s\S]{0,120}?nasV2BridgeActive=false;nasV2Unsupported=false;nasV2Visible=false;nasV2Listed=false;/,
    'при остановке моста политика сбрасывается');
  assert.match(runtimeSrc, /nasV2LineRefused=true/,
    'ожидаемый отказ v1 фиксируется, чтобы не повторять бессмысленный запрос');
  assert.match(runtimeSrc, /function nasRefreshLine\(\)[\s\S]*?if\(!nasLegacyLineReadAllowed\(\)\)[\s\S]*?nasV2Bridge\?\.handle\?\.wake\?\.\(\)/,
    'ручное обновление будит v2-мост вместо заведомо конфликтного v1-запроса');
  assert.match(runtimeSrc, /reportSyncError\('nas',error\)/,
    'остальные ошибки legacy-снимка по-прежнему видны пользователю');
});

// Жалоба владельца 28.11.2026 после смены аккаунта на тестовую роль: вход
// проходит, имя роли в шапке есть, а приложение навсегда остаётся на
// «Загрузка данных и прав…» — ни линии, ни ошибки. Причина: тестовая учётка
// не участник активной смены, v2-список смен пуст, а v1-снимок был выключен
// одним фактом поднятого моста. Линию стало некому загрузить.
test('v2: пустой список смен не блокирует v1-снимок (иначе вечная загрузка)', () => {
  const run = (state) => {
    const context = {
      WORKING_TEST_V2_SHIFTS: state.v2 !== false,
      nasV2BridgeActive: state.bridgeActive !== false,
      nasV2Unsupported: state.unsupported === true,
      nasV2Visible: state.visible === true,
      nasV2Listed: state.listed === true,
      nasV2LineRefused: state.refused === true,
      nasV2LineRefusedAt: state.refusedAt ?? 0,
      NAS_V2_LINE_REFUSED_RETRY_MS: 60000,
      nasV2BridgeLive: state.live === true,
      Date,
    };
    const body = functionBody(runtimeSrc, 'nasV2ShiftsEnabled') + '\n'
      + functionBody(runtimeSrc, 'nasLegacyLineReadAllowed') + '\nnasLegacyLineReadAllowed()';
    return vm.runInNewContext(body, context);
  };
  assert.equal(run({ listed: false }), true,
    'мост поднят, но открытых смен в списке нет: линию читает v1-снимок');
  assert.equal(run({ listed: true }), false,
    'в списке есть открытая смена: линию ведёт v2-мост (даже если человек не участник)');
  assert.equal(run({ listed: true, visible: false }), false,
    'не-участник с непустым списком тоже на v2: иначе v1 вернул бы чужую смену');
  assert.equal(run({ listed: false, refused: true, refusedAt: Date.now() }), false,
    'свежий отказ multiple-active-shifts: запрос отложен, а не повторяется каждые 4 с');
  assert.equal(run({ listed: false, refused: true, refusedAt: Date.now() - 61000 }), true,
    'отказ не вечен: через минуту v1 спрашивается снова (смену могли закрыть)');
  assert.equal(run({ listed: false, unsupported: true }), true,
    'старый сервер без v2: линия всегда на v1');
  assert.equal(run({ listed: true, v2: false }), true,
    'флаг параллельных смен выключен: линия на v1');
  assert.match(runtimeSrc, /nasV2Listed=items\.length>0;/,
    'мост запоминает, что в списке есть открытая смена');
  assert.match(runtimeSrc, /visible=typeof store\.activeShiftId==='function'&&!!store\.activeShiftId\(\);/,
    'рабочей считается только смена, куда человека пускают (joinState member/bypass)');
});

// Жалоба владельца 29.11.2026 (debug-роль master): при ДВУХ активных сменах
// legacy v1-чтение линии отвечает 409 multiple-active-shifts, а у пользователя
// с пустым v2-списком (не участник) мост не даёт снапшот. Итог: обязательные
// shift/status не подтверждались никогда, initialized оставался false, и шапка
// навсегда висела на «Загрузка данных и прав…»; вариант «просто показать 409»
// ещё хуже — «Ошибка загрузки: nas» каждые 4 секунды.
//
// Правила, которые держит этот файл (функциональная проверка — в
// v2-bridge-default.test.mjs):
// 1) пустой успешный v2-список = подтверждённое «видимой смены нет»: источники
//    линии отмечаются нулями, initialized=true, выдуманного снимка нет;
// 2) непустой список ничего не подтверждает до успешного снимка смены;
// 3) 409 при живом мосте не красит шапку и откладывает v1-запрос, но не навсегда;
// 4) без ответа моста (старый сервер) 409 остаётся видимой ошибкой.
test('v2: пустой список подтверждает линию, а 409 не становится вечной ошибкой', () => {
  assert.match(runtimeSrc,
    /else if\(!nasV2EmptyLineConfirmed\)\{[\s\S]*?for\(const source of \['nas','shift','status','logs'\]\)markSync\(source,false,false,0\);[\s\S]*?initialized=true;/,
    'пустой v2-список подтверждает источники линии нулями и завершает первичную загрузку');
  assert.match(runtimeSrc,
    /if\(!state\.shift&&!syncState\?\.everConnected\?\.shift\)\{/,
    'уже подтверждённую v1-линию (не мигрированная смена) пустой список не перебивает');
  assert.match(runtimeSrc,
    /if\(visible\)\{nasV2EmptyLineConfirmed=false;\}/,
    'непустой список снимает подтверждение пустой линии: ждём снимок смены');
  assert.match(runtimeSrc,
    /multiShift&&nasV2Shifts\(\)&&nasV2BridgeLive&&!nasV2Unsupported\)\{\s*nasV2LineRefused=true;nasV2LineRefusedAt=Date\.now\(\);return;/,
    '409 при живом мосте откладывает v1-запрос вместо ошибки «nas»');
  assert.match(runtimeSrc,
    /if\(nasV2LineRefused&&Date\.now\(\)-nasV2LineRefusedAt<NAS_V2_LINE_REFUSED_RETRY_MS\)return false;/,
    'отложенный запрос повторяется по истечении паузы, а не на каждом опросе');
  // Политика в достижимых состояниях: свежий запуск без флага — обычные
  // правила (не участник → v1 читает, участник → v2-мост ведёт линию).
  const run = (state) => {
    const context = {
      WORKING_TEST_V2_SHIFTS: state.v2 !== false,
      nasV2BridgeActive: state.bridgeActive !== false,
      nasV2Unsupported: state.unsupported === true,
      nasV2Visible: state.visible === true,
      nasV2Listed: state.listed === true,
      nasV2LineRefused: state.refused === true,
      nasV2LineRefusedAt: state.refusedAt ?? 0,
      NAS_V2_LINE_REFUSED_RETRY_MS: 60000,
      nasV2BridgeLive: state.live === true,
      Date,
    };
    const body = functionBody(runtimeSrc, 'nasV2ShiftsEnabled') + '\n'
      + functionBody(runtimeSrc, 'nasLegacyLineReadAllowed') + '\nnasLegacyLineReadAllowed()';
    return vm.runInNewContext(body, context);
  };
  // Список пуст — линию читает v1-снимок (не мигрированная смена или смен не
  // открыто). Список непустой — линию ведёт v2: и участнику (снимком смены),
  // и не-участнику (подтверждённой пустотой), потому что v1 отдал бы чужую смену.
  assert.equal(run({ listed: false }), true,
    'открытых смен в списке нет: линию читает v1-снимок');
  assert.equal(run({ listed: true, visible: true }), false,
    'у участника смены линия принадлежит v2-мосту');
  assert.equal(run({ listed: true, visible: false }), false,
    'у не-участника линия тоже на v2 — но пустая, без ошибки');
});

test('баннер: повторная ошибка источника после успешного чтения не показывает «Ошибка загрузки»', () => {
  const st = runGetSyncStatus({ errors: { 'nas-games': { code: 'unknown', message: 'x', at: 1 } }, everConnected: { 'nas-games': true } });
  assert.equal(st.state, 'degraded', 'фоновый сбой уже читавшегося источника — degraded, а не error');
  assert.ok(!st.text.startsWith('Ошибка загрузки'), 'текст баннера «Ошибка загрузки» не показывается: ' + st.text);
});

test('баннер: первичная ошибка (источник ещё ни разу не читался) показывает «Ошибка загрузки»', () => {
  const st = runGetSyncStatus({ errors: { 'nas-settings': { code: 'unknown', message: 'x', at: 1 } }, everConnected: {} });
  assert.equal(st.state, 'error');
  assert.ok(st.text.startsWith('Ошибка загрузки'), 'первичная неудача загрузки остаётся полноэкранным баннером');
});

test('баннер: смесь первичной и фоновой ошибки считается первичной (ошибка на весь экран)', () => {
  const st = runGetSyncStatus({
    errors: { 'nas-settings': { code: 'x', message: 'x', at: 1 }, 'nas-games': { code: 'x', message: 'x', at: 1 } },
    everConnected: { 'nas-games': true },
  });
  assert.equal(st.state, 'error', 'хотя бы один не читавшийся источник — это проблема первичной загрузки');
});

test('updateSyncUI не рисует жёлтый баннер для degraded и красит точку без пульсации', () => {
  const body = functionBody(formattingSrc, 'updateSyncUI');
  // Решение владельца 01.12.2026: жёлтой полосы под шапкой больше нет, состояние
  // связи живёт в нулевой строке. Фоновый сбой (degraded) строку не занимает.
  assert.match(body, /st\.state === 'degraded'/, 'degraded входит в условие тишины строки');
  assert.doesNotMatch(body, /sessionSyncNotice/, 'прежней жёлтой полосы больше нет');
  assert.match(cssSrc, /\.sync-dot\.degraded/, 'у точки есть отдельный жёлтый класс без анимации');
  assert.doesNotMatch(cssSrc.slice(cssSrc.indexOf('.sync-dot.degraded'), cssSrc.indexOf('.sync-dot.degraded') + 200), /animation/, 'точка degraded не пульсирует');
});

test('диагностика: ошибки источников по-прежнему перечисляются (showSyncDiagnostics)', () => {
  const body = functionBody(formattingSrc, 'showSyncDiagnostics');
  assert.match(body, /ОШИБКА /, 'ошибки остаются видимыми в диагностике точки синхронизации');
});

// Возврат на экран обрывает текущие чтения (abortInflight) — это наша команда,
// а не сбой связи. До исправления такой обрыв записывался как api-timeout и
// после каждого пробуждения телефона показывал «Ошибка загрузки: nas».
function runReportSyncError(error) {
  const context = {
    syncState: { errors: {} },
    offlineTransportError: () => false,
    offlineTransportFailed: () => {},
    nasConnectionHeart: () => {},
    console: { error() {}, warn() {} },
    updateSyncUI() {},
  };
  const body = functionBody(formattingSrc, 'syncErrorText') + '\n'
    + functionBody(formattingSrc, 'reportSyncError') + '\nreportSyncError';
  const report = vm.runInNewContext(body, context);
  report('nas', error);
  return context.syncState.errors;
}

test('обрыв по нашей команде не записывается как ошибка синхронизации', () => {
  const errors = runReportSyncError(Object.assign(new Error('api-aborted: response-headers'), { code: 'api-aborted', retryable: true }));
  assert.deepEqual(errors, {}, 'abortInflight при возврате на экран не рисует «Ошибка загрузки»');
});

test('настоящий таймаут остаётся видимой ошибкой источника', () => {
  const errors = runReportSyncError(Object.assign(new Error('api-timeout: response-headers'), { code: 'api-timeout', retryable: true }));
  assert.equal(errors.nas.code, 'api-timeout', 'настоящий сбой связи по-прежнему виден');
});

// ===== Часть 2: перерисовка линии только при изменениях =====

// Точная копия хэша из 21-nas-runtime.js: снапшоты сравниваются строкой.
function nasStableHash(value) { try { return JSON.stringify(value); } catch (_) { return null; } }

function runLineSnapshotHarness() {
  let renderAllCalls = 0, saveCacheCalls = 0, projectCalls = 0;
  const context = {
    nasReceiptFloors: new Map(),
    state: { shift: null, trucks: [], logs: [], truckStatus: {}, restoredShifts: [], notifications: [] },
    offlineRemoteLogs: [],
    offlineRemoteStatuses: {},
    settings: { cycleMinutes: 15 },
    confirmedLoadIds: new Set(),
    initialized: false,
    nasStableHash,
    nasLineHash: null,
    nasRestoredV1: [],
    nasRestoredShiftsCombined: () => [],
    markSync: () => {},
    offlineProjectState: () => { projectCalls++; },
    refreshNasLineNotificationDisplay: () => {},
    saveCache: () => { saveCacheCalls++; },
    renderAll: () => { renderAllCalls++; },
  };
  const api = vm.runInNewContext(
    functionBody(runtimeSrc, 'acceptNasLineSnapshot') + '\nacceptNasLineSnapshot',
    context,
  );
  const snapshot = () => ({
    shift: { id: 's1' }, trucks: [{ id: 't1' }], statuses: [{ id: 't1', onLine: true }],
    logs: [{ id: 'l1', shiftId: 's1', truckId: 't1', volume: 10 }], cycleMinutes: 15,
  });
  return { api, snapshot, counts: () => ({ renderAllCalls, saveCacheCalls, projectCalls }) };
}

test('линия: повторный идентичный снапшот не вызывает renderAll и saveCache', () => {
  const h = runLineSnapshotHarness();
  assert.equal(h.api(h.snapshot()), true, 'первый снапшот принимается');
  const first = h.counts();
  assert.equal(first.renderAllCalls, 1, 'первый снапшот перерисовывает интерфейс');
  assert.equal(h.api(h.snapshot()), true, 'второй идентичный снапшот тоже принимается');
  assert.equal(h.counts().renderAllCalls, 1, 'неизменный снапшот не гоняет renderAll');
  assert.equal(h.counts().saveCacheCalls, 1, 'неизменный снапшот не пишет кеш');
});

test('линия: изменившийся снапшот вызывает renderAll', () => {
  const h = runLineSnapshotHarness();
  const base = h.snapshot();
  assert.equal(h.api(base), true);
  const changed = { ...base, logs: [...base.logs, { id: 'l2', shiftId: 's1', truckId: 't1', volume: 5 }] };
  assert.equal(h.api(changed), true);
  assert.equal(h.counts().renderAllCalls, 2, 'изменение рейсов перерисовывает линию');
});

// ===== Часть 3: FLIP не запускается при неизменных позициях =====
//
// Аудит 106, п.42: отрисовщик линии теперь один — живой `renderLine` из
// features/anim-speeds.js. Прежние проверки читали мёртвую копию в
// core/18-line-ui.js; контракт «спокойной линии» тот же, поэтому проверяется
// тот же срез живого отрисовщика, что исполняют truck-phone-line и
// line-stats-single-pass.

const animSrc = readFileSync(path.join(here, '..', 'features', 'anim-speeds.js'), 'utf8');
const LIVE_RENDERER = animSrc.split('  // ===== renderLine =====')[1]
  .split('  // ===== UI в настройках =====')[0];

test('FLIP: анимация сдвига выполняется только при изменении порядка карточек', () => {
  assert.doesNotMatch(lineUiSrc, /renderLineOrderKey/,
    'ключ порядка остался в мёртвом отрисовщике ядра');
  assert.match(LIVE_RENDERER, /const orderChanged = beforeIds\.join\('\|'\) !== afterIds\.join\('\|'\);/,
    'порядок карточек сравнивается с прежним');
  assert.match(LIVE_RENDERER, /if \(!animating && Object\.keys\(oldP\)\.length && orderChanged\) \{/,
    'первый рендер и смена порядка — единственные поводы для FLIP; правка содержимого не двигает карточки');
});

// ===== Часть 4: бэкофф nasActiveRefresh =====

test('nasActiveRefresh пропускает источник, чья ошибка моложе бэкоффа надзирателя', () => {
  const body = functionBody(runtimeSrc, 'nasActiveRefresh');
  assert.match(body, /!resume\.due\(nasSyncRetry,\s*source,\s*Date\.now\(\)\)\)return Promise\.resolve\(\)/,
    'источник в паузе повтора не читается этим циклом');
  assert.match(body, /syncErrors\[source\]/, 'пауза применяется только к упавшим источникам');
});

// ===== Часть 5: ошибка монет при подтверждённом кошельке =====

test('ошибка монет при подтверждённом кошельке не ставит глобальный баннер', () => {
  const body = functionBody(runtimeSrc, 'nasGameReadError');
  // nasGameReady не сбрасывается при ошибке без 401/403, а состояние degraded
  // из getSyncStatus прячет баннер: проверяем связку.
  assert.match(body, /nasGameReady=false/, '401/403 по-прежнему отзывают кошелёк');
  assert.match(body, /reportSyncError\('nas-games',error\)/, 'ошибка регистрируется для точки синхронизации');
  const st = runGetSyncStatus({ errors: { 'nas-games': { code: 'unknown', message: 'x', at: 1 } }, everConnected: { 'nas-games': true } });
  assert.equal(st.state, 'degraded', 'подтверждённый ранее кошелёк + фоновая ошибка = без баннера');
});

// ===== Страховка: ранний выход renderLine при неизменных данных =====

test('renderLine не пересобирает карточки, когда значимые данные не изменились', () => {
  assert.doesNotMatch(lineUiSrc, /renderLineDataKey/,
    'ключ данных остался в мёртвом отрисовщике ядра');
  assert.match(LIVE_RENDERER, /if \(key === lineRenderKey && lineDomMatches\(c, trucks\) && !lineLayoutAnimating\(c\)\) \{/,
    'неизменный набор данных — ранний выход до сборки разметки');
  assert.match(LIVE_RENDERER, /lineRenderKey = null;/, 'упавшая отрисовка сбрасывает ключ');
});

// ===== Поведенческий прогон живого renderLine: пересборка и FLIP =====

// Фейковый DOM: контейнер без узловых операций (нет insertBefore/removeChild),
// поэтому живой отрисовщик идёт штатным путём полной пересборки через
// innerHTML — тем же, что и в юнит-стендах. Карточки из разметки «парсятся»,
// каждая знает свою вершину (offsetTop), таймеры и кадры перехватываются.
function runRenderLineHarness() {
  const flips = [], timeouts = [];
  let rebuilds = 0, cards = [];
  const mkStyle = () => {
    const st = { transform: '', transition: '', animation: '', opacity: '', filter: '', backgroundColor: '' };
    st.setProperty = (k, v) => { st[k] = v; };
    return st;
  };
  const mkCard = (id, top) => {
    const list = new Set(['truck-card']);
    return {
      dataset: { truckId: id }, style: mkStyle(),
      classList: { add: (...n) => n.forEach(x => list.add(x)), remove: (...n) => n.forEach(x => list.delete(x)),
        contains: n => list.has(n) },
      offsetTop: top, offsetWidth: 0, isConnected: true, parentElement: null,
      querySelector: () => null, querySelectorAll: () => [],
      getBoundingClientRect() { return { top: this.offsetTop, bottom: this.offsetTop + 100 }; },
    };
  };
  const container = {
    children: [],
    get innerHTML() { return ''; },
    set innerHTML(html) {
      rebuilds++;
      const ids = [...String(html).matchAll(/data-truck-id="([^"]+)"/g)].map(m => m[1]);
      cards = ids.map((id, i) => mkCard(id, i * 100));
      cards.forEach(n => { n.parentElement = container; });
      container.children = cards;
    },
    querySelectorAll() { return cards; },
    querySelector: () => null,
    get offsetWidth() { return 0; },
  };
  const state = {
    shift: { id: 's1' },
    trucks: [
      { id: 't1', brand: 'КамАЗ', number: 'а123во77', defaultVol: 10 },
      { id: 't2', brand: 'МАЗ', number: 'в222му77', defaultVol: 12 },
    ],
    truckStatus: { t1: { onLine: true, arriveStatus: true }, t2: { onLine: true, arriveStatus: true } },
    logs: [],
  };
  const elements = {
    trucksLineList: container,
    startShiftContainer: { style: {} }, activeShiftContainer: { style: {} }, changeObjBtn: { style: {} },
  };
  let captured = null;
  const context = {
    console,
    document: { getElementById: id => elements[id] || null, querySelectorAll: () => [], querySelector: () => null },
    state,
    settings: { cycleMinutes: 15 },
    window: null,
    setLineRenderer: fn => { captured = fn; return fn; },
    hasPermission: () => true, hasTabAccess: () => true,
    getActiveLineIds: () => Object.keys(state.truckStatus).filter(id => state.truckStatus[id].onLine === true),
    getLogs: () => state.logs,
    findTruck: id => state.trucks.find(t => t.id === id),
    getTimings: () => ({ ARRIVE: 0.1, WAVE_MS: 10, BUMP: 0.1, LOAD_OUT: 0.1, LOAD_FILL: 0.1, SETTLE: 0.1, SETTLE_DELAY_MS: 0 }),
    offlinePendingForTruck: () => null,
    truckPhoneIcon: () => '', escapeHtml: s => String(s), renderRussianPlate: () => '',
    svgTtnIcon: () => '<svg></svg>', svgNoReturnIcon: () => '<svg></svg>',
    formatReis: n => String(n), formatLoadAge: () => 'только что',
    formatIdleDuration: () => '0:00', formatTimeAgo: () => 'только что',
    setTimeout: fn => { timeouts.push(fn); return 1; }, clearTimeout: () => {},
    requestAnimationFrame: fn => { flips.push(fn); return 1; },
    Date, Math,
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(LIVE_RENDERER, context, { filename: 'anim-speeds.renderLine.js' });
  assert.equal(typeof captured, 'function', 'живой отрисовщик ставится через setLineRenderer');
  return {
    render: () => captured(),
    flips, timeouts,
    rebuilds: () => rebuilds,
    moved: () => cards.filter(c => c.style.transform).length,
    setLogs: logs => { state.logs = logs; },
  };
}

test('поведение: идентичные данные — ни пересборки, ни FLIP; изменение порядка — FLIP', () => {
  const h = runRenderLineHarness();
  const logT2 = [{ id: 'l2', truckId: 't2', volume: 8, timestamp: 1000 }];
  h.setLogs(logT2.slice());
  h.render();
  assert.equal(h.rebuilds(), 1, 'первая отрисовка собирает карточки');
  assert.equal(h.moved(), 0, 'на первой отрисовке FLIP не нужен');
  h.render();
  assert.equal(h.rebuilds(), 1, 'повторный рендер с теми же данными не пересобирает карточки');
  // Данные изменились, но порядок прежний: пересборка есть, FLIP — нет.
  h.setLogs([{ ...logT2[0], volume: 9 }]);
  h.render();
  assert.equal(h.rebuilds(), 2, 'изменение данных пересобирает карточки');
  assert.equal(h.moved(), 0, 'порядок карточек не изменился — FLIP не запускается');
  // Изменился порядок (у t1 рейс позже t2): FLIP запускается.
  h.setLogs([{ id: 'l2', truckId: 't2', volume: 8, timestamp: 1000 }, { id: 'l1', truckId: 't1', volume: 5, timestamp: 2000 }]);
  h.render();
  assert.equal(h.rebuilds(), 3, 'изменение порядка пересобирает карточки');
  assert.ok(h.moved() > 0, 'сдвинутые карточки получают transform: FLIP запущен');
  assert.ok(h.timeouts.length > 0, 'FLIP ставит таймеры каскада');
});

// ===== Поведенческий прогон nasActiveRefresh: бэкофф уважается =====

test('поведение: nasActiveRefresh читает живые источники и пропускает источник в бэкоффе', async () => {
  const calls = { nas: 0, 'nas-objects': 0, 'nas-settings': 0, 'nas-auxiliary': 0, 'nas-games': 0 };
  let resetCalls = 0;
  const context = {
    nasRuntimeClient: { tag: 'client' }, nasRuntimeEpoch: 7, currentUserStatus: 'active',
    nasScreenActive: () => true, nasConnectionOnline: () => true,
    nasActivityApi: () => null, nasActivityGateState: () => ({}),
    nasActivityInFlight: false, nasActivityPending: false,
    // Поток изменений в этом прогоне не поднят: периодический опрос не режется.
    nasFeedActive: () => false,
    nasFeedAllowPoll: () => true,
    nasNetworkWake: async () => {}, nasRefreshLine: async () => { calls.nas++; },
    nasSyncApi: () => ({
      due: (state, source) => source !== 'nas-games', // games «в бэкоффе»
      recordSuccess: () => {}, recordFailure: () => {},
      reset: () => { resetCalls++; },
    }),
    nasSyncRetry: { items: {} },
    syncState: { errors: { 'nas-games': { code: 'unknown', message: 'x', at: 1 } } },
    refreshNasObjects: async () => { calls['nas-objects']++; },
    refreshNasSettings: async () => { calls['nas-settings']++; },
    refreshNasAuxiliary: async () => { calls['nas-auxiliary']++; },
    refreshNasGames: async () => { calls['nas-games']++; },
    hasTabAccess: () => false, canAdmin: () => false,
    replayNasOfflineJournal: async () => {},
    setTimeout: () => 1, clearTimeout: () => {},
    Date,
  };
  const refresh = vm.runInNewContext(functionBody(runtimeSrc, 'nasActiveRefresh') + '\nnasActiveRefresh', context);
  const ok = await refresh('poll', { force: true });
  assert.equal(ok, true, 'цикл завершился успешно');
  assert.equal(calls.nas, 1, 'линия перечитывается');
  assert.equal(calls['nas-objects'], 1, 'живой источник перечитывается');
  assert.equal(calls['nas-games'], 0, 'источник в бэкоффе надзирателя пропускается');
  assert.equal(resetCalls, 0, '15-с цикл больше не сбрасывает бэкофф надзирателя');
});

// Замечание владельца 01.12.2026: в окне диагностики было «ОШИБКА nas-shifts:
// shift-not-visible · [object Object]» — по такой строке не понять, что
// случилось. Причина должна читаться словами.
test('диагностика: причина ошибки читается словами, а не [object Object]', () => {
  const errors = runReportSyncError(Object.assign(new Error('api-http-404'), {
    code: 'shift-not-visible', status: 404, details: { shiftId: 'shift_a' }
  }));
  assert.equal(errors.nas.code, 'shift-not-visible', 'код остаётся для разбора');
  assert.match(errors.nas.message, /не её участник/, 'вместо [object Object] — понятный текст');
  assert.doesNotMatch(errors.nas.message, /object Object/);
});
