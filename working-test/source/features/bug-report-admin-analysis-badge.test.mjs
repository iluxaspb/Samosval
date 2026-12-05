// Жалоба владельца 05.12.2026: «на двух жалобах не включился автоматический
// разбор». Разбор был включён и прошёл, но в свёрнутой карточке было видно
// только «проверена» — состояние разбора читалось лишь в раскрытой карточке,
// поэтому казалось, что разбор не работает.
//
// Второе требование владельца: понятные уведомления на карточке. Проверяем
// метку в верхней полосе («разбор идёт · 3 мин», «разбор готов · 15:40»,
// «разбор не удался»), подробный блок разбора (причина, план, файлы,
// уверенность) и счётчики для строки «Разбор в фоне» в блоке запуска.
//
// Запуск: node --test working-test/source/features/bug-report-admin-analysis-badge.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'bug-report-admin.js'), 'utf8');
const css = readFileSync(join(here, '..', 'styles', 'bug-report.css'), 'utf8');

function loadModule() {
  const sandbox = { console, Date };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'bug-report-admin.js' });
  return sandbox.SamosvalBugAdmin;
}

const admin = loadModule();

function report(number, extra) {
  return {
    report_id: 'bug_' + String(number).padStart(32, '0'),
    number,
    status: 'checked',
    category: 'bug',
    message: 'Жалоба №' + number,
    created_at: Date.parse('2026-12-05T14:35:00+03:00'),
    ...extra
  };
}

const analysis = {
  cause: 'Фоновый опрос перерисовывает карточку',
  plan: 'не перерисовывать, пока поле в фокусе',
  files: ['working-test/source/features/bug-report-admin.js:1267-1324'],
  tests: ['tests/global/bug-admin-transparency-browser.py'],
  confidence: 'high',
};

test('разбор идёт — метка видна в свёрнутой карточке и показывает время', () => {
  const started = Date.now() - 3 * 60 * 1000 - 5000;
  const html = admin.itemHtml(report(68, { analysis_state: 'running', analysis_started_at: started }), false);
  assert.match(html, /bug-admin-analysis is-running[^>]*>разбор идёт/);
  assert.match(html, /разбор идёт · 3 мин/, 'видно, сколько разбор уже идёт');
});

test('разбор готов — метка со временем и подробности в раскрытой карточке', () => {
  const at = Date.parse('2026-12-05T15:40:00+03:00');
  // Время метки показывается в часовом поясе устройства, поэтому ожидание
  // считаем тем же способом: в CI часы UTC, и жёсткое «15:40» там неверно.
  const hhmm = new Date(at);
  const stamp = String(hhmm.getHours()).padStart(2, '0') + ':' + String(hhmm.getMinutes()).padStart(2, '0');
  const collapsed = admin.itemHtml(report(68, { analysis_state: 'ready', analysis_at: at, analysis }), false);
  assert.match(collapsed, new RegExp('bug-admin-analysis is-ready[^>]*>разбор готов · ' + stamp),
    'в свёрнутом виде видно, что разбор готов и когда');
  const opened = admin.itemHtml(report(68, { analysis_state: 'ready', analysis_at: at, analysis }), true);
  assert.match(opened, /Разбор причины: готов/);
  assert.match(opened, /Что нашли: Фоновый опрос перерисовывает карточку/);
  assert.match(opened, /План правки: не перерисовывать, пока поле в фокусе/);
  assert.match(opened, /Файлы: working-test\/source\/features\/bug-report-admin\.js:1267-1324/);
  assert.match(opened, /Уверенность разбора: высокая/);
});

test('разбор не удался — честная метка и понятное объяснение', () => {
  const collapsed = admin.itemHtml(report(68, { analysis_state: 'failed' }), false);
  assert.match(collapsed, /bug-admin-analysis is-failed[^>]*>разбор не удался/);
  const opened = admin.itemHtml(report(68, { analysis_state: 'failed' }), true);
  assert.match(opened, /Разбор причины: не удался/);
  assert.match(opened, /при запуске причину будет искать обычный разбор пачки/);
});

test('без разбора метки и блока нет', () => {
  assert.equal(admin.analysisBadgeHtml(report(68)), '');
  assert.equal(admin.analysisHtml(report(68)), '');
  assert.doesNotMatch(admin.itemHtml(report(68), false), /bug-admin-analysis/);
});

test('метка разбора не подменяет статус жалобы', () => {
  const html = admin.itemHtml(report(68, { analysis_state: 'ready', analysis }), false);
  assert.match(html, /bug-admin-status is-checked[^>]*>проверена/, 'статус остаётся прежним');
});

test('счётчики разбора: только проверенные жалобы, по состояниям', () => {
  const counts = admin.analysisCounts([
    report(1, { analysis_state: 'running' }),
    report(2, { analysis_state: 'ready' }),
    report(3, { analysis_state: 'ready' }),
    report(4, { analysis_state: null }),
    report(5, { status: 'new', analysis_state: 'running' }),
  ]);
  assert.equal(JSON.stringify(counts), JSON.stringify({ running: 1, ready: 2 }));
  assert.equal(JSON.stringify(admin.analysisCounts([])), JSON.stringify({ running: 0, ready: 0 }));
});

test('стили: метка, блок разбора и строка «Разбор в фоне»', () => {
  assert.match(css, /\.bug-admin-analysis\s*\{[^}]*border:\s*1px dashed currentColor/);
  assert.match(css, /\.bug-admin-analysis\.is-running\s*\{[^}]*color\s*:/);
  assert.match(css, /\.bug-admin-analysis\.is-ready\s*\{[^}]*color\s*:/);
  assert.match(css, /\.bug-admin-analysis\.is-failed\s*\{[^}]*color\s*:/);
  assert.match(css, /\.bug-admin-analysis-block\s*\{[^}]*border-left/);
  assert.match(css, /\.bug-pack__analysis\s*\{[^}]*font-size/);
});

// Жалоба №71 (05.12.2026): «когда статус "Проверено", он дышит, а когда
// "Разбор готов" — ничего не происходит». Анимация должна показывать последнюю
// стадию: пока идёт разбор — крутится метка разбора, статус молчит; когда
// разбор готов — дышит метка разбора, статус молчит; разбора нет — дышит статус.
test('анимация стадий: последняя стадия одна, остальные молчат', () => {
  assert.equal(admin.displayStage(report(68, { analysis_state: 'running' })), 'analysis',
    'идёт разбор — активна стадия разбора');
  assert.equal(admin.displayStage(report(68, { analysis_state: 'ready' })), 'analysis-ready',
    'разбор готов — активна стадия «разбор готов»');
  assert.equal(admin.displayStage(report(68, { analysis_state: null })), 'checked',
    'разбора нет — активен статус жалобы');
  assert.equal(admin.displayStage(report(68, { analysis_state: 'failed' })), 'checked',
    'разбор не удался — активен статус жалобы');
  assert.equal(admin.displayStage(report(68, { status: 'working', analysis_state: 'running' })), 'working',
    'в работе статус важнее разбора');
  assert.equal(admin.displayStage(report(68, { status: 'released', analysis_state: 'ready' })), 'released');
});

test('анимация стадий: при разборе «проверена» не дышит', () => {
  const running = admin.itemHtml(report(68, { analysis_state: 'running' }), false);
  assert.match(running, /bug-admin-status is-checked is-settled/, 'статус помечен как не последний');
  const ready = admin.itemHtml(report(68, { analysis_state: 'ready', analysis }), false);
  assert.match(ready, /bug-admin-status is-checked is-settled/, 'готовый разбор тоже перекрывает статус');
  const plain = admin.itemHtml(report(68, { analysis_state: null }), false);
  assert.match(plain, /bug-admin-status is-checked"/, 'без разбора статус остаётся последним');
  assert.doesNotMatch(plain, /is-settled/, 'без разбора гасить нечего');
});

// Жалоба №71, продолжение (найдено на живом канале): у карточки «в работе»
// метка «разбор готов» продолжала дышать — две анимации сразу. Анимируется
// только последняя стадия, поэтому у работающей жалобы метка разбора молчит.
test('анимация стадий: у жалобы в работе метка разбора не дышит', () => {
  const working = admin.itemHtml(report(68, { status: 'working', analysis_state: 'ready', analysis }), false);
  assert.match(working, /bug-admin-analysis is-ready is-settled/, 'метка разбора помечена как не последняя');
  assert.match(working, /bug-admin-status is-working"/, 'дышит сама стадия «в работе»');
  const checked = admin.itemHtml(report(68, { analysis_state: 'ready', analysis }), false);
  assert.doesNotMatch(checked, /bug-admin-analysis is-ready is-settled/, 'у проверенной жалобы метка разбора — последняя');
});

test('анимация стадий: стили вращения и дыхания у метки разбора', () => {
  assert.match(css, /\.bug-admin-status\.is-settled::before\s*\{[^}]*animation:\s*none/,
    'погашенная стадия не пульсирует');
  assert.match(css, /\.bug-admin-analysis\.is-running::after\s*\{[^}]*bug-status-spin/,
    'идёт разбор — метка крутится');
  assert.match(css, /\.bug-admin-analysis\.is-ready::before\s*\{[^}]*bug-status-pulse/,
    'разбор готов — метка дышит');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.bug-admin-analysis\.is-running::after[\s\S]*animation:\s*none/,
    '«уменьшить движение» выключает и анимацию метки разбора');
});
