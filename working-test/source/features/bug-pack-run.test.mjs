// Ручной запуск пачки готовых жалоб (решение владельца 04.12.2026).
//
// Проверяем без DOM: блок скрыт не админу и без ответа сервера, число готовых
// берётся из ответа, галочка «сразу выпустить» по умолчанию снята, кнопка
// выключена без готовых жалоб, на паузе и во время работы. Нажатия и стили в
// настоящем браузере проверяет отдельный Chromium-прогон.
//
// Запуск: node --test working-test/source/features/bug-pack-run.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'bug-report-admin.js'), 'utf8');
const css = readFileSync(join(here, '..', 'styles', 'bug-report.css'), 'utf8');

function loadModule(code = source) {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'bug-report-admin.js' });
  return sandbox.SamosvalBugAdmin;
}

const admin = loadModule();

const state = extra => Object.assign({
  available: true, ready: 3, paused: false, active: null, last: null,
  release: false, pending: false, error: ''
}, extra);

test('блок запуска скрыт не админу и без ответа сервера', () => {
  assert.equal(admin.packHtml(state(), false), '');
  assert.equal(admin.packHtml(state({ available: false }), true), '');
});

test('блок показывает число готовых и кнопку с этим числом', () => {
  const html = admin.packHtml(state({ ready: 4 }), true);
  assert.match(html, /Готовы к работе: 4/);
  assert.match(html, /Запустить работу · 4/);
  assert.match(html, /data-bug-pack-start="1"/);
});

test('галочка «сразу выпустить» по умолчанию снята', () => {
  const html = admin.packHtml(state(), true);
  assert.match(html, /data-bug-pack-release="1"/);
  assert.doesNotMatch(html, /data-bug-pack-release="1" checked/);
  assert.match(html, /Сразу выпустить в тестовую версию/);
  // Включённая галочка видна.
  assert.match(admin.packHtml(state({ release: true }), true), /data-bug-pack-release="1" checked/);
});

test('кнопка выключена без готовых жалоб, на паузе и во время работы', () => {
  const off = html => /data-bug-pack-start="1" disabled/.test(html);
  assert.ok(off(admin.packHtml(state({ ready: 0 }), true)), 'нет готовых');
  assert.ok(off(admin.packHtml(state({ paused: true }), true)), 'пауза');
  assert.ok(off(admin.packHtml(state({ active: { runId: 'run_1', status: 'queued', count: 3 } }), true)), 'заявка уже стоит');
  assert.ok(off(admin.packHtml(state({ pending: true }), true)), 'отправка идёт');
  assert.ok(!off(admin.packHtml(state(), true)), 'обычное состояние');
});

test('на паузе блок прямо говорит, что сначала нужен Play', () => {
  assert.match(admin.packHtml(state({ paused: true }), true), /на паузе — сначала нажмите ▶ Запустить/);
});

test('отмена доступна только у заявки, ждущей запуска', () => {
  assert.match(admin.packHtml(state({ active: { runId: 'run_1', status: 'queued', count: 2 } }), true), /data-bug-pack-cancel="1"/);
  assert.doesNotMatch(admin.packHtml(state({ active: { runId: 'run_1', status: 'running', count: 2 } }), true), /data-bug-pack-cancel="1"/);
});

test('подпись состояния: работа, ожидание, прошлый итог', () => {
  assert.match(admin.packStatusText(state({ active: { status: 'running', count: 5, startedAt: Date.now() } })), /^Работает: 5/);
  assert.match(admin.packStatusText(state({ active: { status: 'queued', count: 2 } })), /^Ждёт запуска: 2/);
  assert.match(admin.packStatusText(state({ last: { status: 'done', release: true } })), /выпущено в тестовую версию/);
  assert.match(admin.packStatusText(state({ last: { status: 'done', release: false } })), /готово, ждёт решения/);
  assert.match(admin.packStatusText(state({ last: { status: 'failed', note: 'нет связи' } })), /не удался · нет связи/);
  assert.match(admin.packStatusText(state({ last: { status: 'cancelled' } })), /отменён/);
  assert.equal(admin.packStatusText(state()), '');
});

test('packAfterLoad: число и заявка из ответа, галочка не сбрасывается зря', () => {
  const next = admin.packAfterLoad({ release: true }, { ready: 2, paused: true, active: null, last: null });
  assert.equal(next.available, true);
  assert.equal(next.ready, 2);
  assert.equal(next.paused, true);
  assert.equal(next.release, true, 'галочка остаётся, пока заявка не начиналась');
  // Заявка идёт: галочка показывает выбор, сделанный при запуске.
  const running = admin.packAfterLoad({ release: false }, {
    ready: 0, paused: false, last: null,
    active: { runId: 'run_1', status: 'running', release: true, count: 2 }
  });
  assert.equal(running.release, true);
  // Заявка закрылась: следующая пачка снова безопасная, без публикации.
  const closed = admin.packAfterLoad({ release: true, active: { runId: 'run_1' } }, {
    ready: 1, paused: false, active: null, last: { runId: 'run_1', status: 'done' }
  });
  assert.equal(closed.release, false);
});

test('packAfterLoad: старый сервер без маршрута не ломает админку', () => {
  const next = admin.packAfterLoad({ release: true, ready: 3 }, null);
  assert.equal(next.available, false);
  assert.equal(next.error, '');
  assert.equal(next.ready, 3);
});

test('стили блока: пальцем нажимается, тёмная тема через переменные', () => {
  assert.match(css, /\.bug-pack__release\s*\{[^}]*min-height: 44px/);
  assert.match(css, /\.bug-pack__run,[\s\S]*?min-height: 44px/);
  assert.match(css, /\.bug-pack\s*\{[^}]*var\(--card\)/);
});

// Жалоба №29 (04.12.2026): «Остановить» — квадратик play/пауза, а «Ход работы»
// стоит рядом с запуском. Все три управления — одна строка, а состояние службы
// живёт в том же блоке: иначе владелец видел их в трёх разных местах.
test('блок запуска: запуск, ход работы и квадратик паузы в одной строке', () => {
  const html = admin.packHtml(state(), true,
    { service: { available: true, paused: false, pending: false } });
  const row = html.slice(html.indexOf('bug-pack__actions'));
  assert.match(row, /data-bug-pack-start="1"/, 'первая — запуск работы');
  assert.match(row, /data-bug-events-open="1"/, 'вторая — ход работы');
  assert.match(row, /data-bug-service-pause="1"/, 'третья — квадратик паузы');
  assert.ok(row.indexOf('data-bug-pack-start') < row.indexOf('data-bug-events-open'),
    'порядок: запуск, ход работы, пауза');
  assert.ok(row.indexOf('data-bug-events-open') < row.indexOf('data-bug-service-pause'),
    'пауза последняя');
  assert.match(row, /▶ Запустить работу/, 'подпись запуска по-русски');
  assert.match(html, /Служба жалоб работает/, 'состояние службы в том же блоке');
});

test('квадратик паузы: на паузе становится Play, без данных службы не рисуется', () => {
  const paused = admin.packHtml(state({ paused: true }), true,
    { service: { available: true, paused: true, pending: false } });
  assert.match(paused, /data-bug-service-play="1"/, 'на паузе — Play');
  assert.doesNotMatch(paused, /data-bug-service-pause="1"/);
  const unknown = admin.packHtml(state(), true, { service: { available: false } });
  assert.doesNotMatch(unknown, /data-bug-service-(pause|play)=/, 'без данных службы кнопки нет');
});

test('CSS: три управления в строку, квадратик — цель 44×44 px', () => {
  assert.match(css, /\.bug-pack__actions\s*\{[^}]*flex-wrap:\s*nowrap/, 'кнопки не разъезжаются по строкам');
  assert.match(css, /\.bug-pack__pause\s*\{[^}]*width:\s*44px/, 'квадратик шириной 44 px');
  assert.match(css, /\.bug-pack__pause\s*\{[^}]*height:\s*44px/, 'квадратик высотой 44 px');
});

// ─────────── режим «Жалобы 2.0 / 1.0» (решение владельца 05.12.2026) ───────────

test('переключатель режима: 2.0 активен, рядом число задач и автозапуск', () => {
  const html = admin.serviceModeHtml({ mode: '2.0', agentCap: 4, autoStart: 5, pending: false });
  assert.match(html, /data-bug-mode-set="2.0"/);
  assert.match(html, /data-bug-mode-set="1.0"/);
  assert.match(html, /data-bug-cap-set/);
  assert.match(html, /data-bug-autostart-set/);
  assert.match(html, /<option value="4" selected>4<\/option>/, 'кап из ответа сервера');
  assert.match(html, /<option value="5" selected>5<\/option>/, 'порог автозапуска из ответа сервера');
  assert.match(html, /class="bug-pack__mode-btn is-active"[^>]*data-bug-mode-set="2.0"/);
});

test('переключатель режима: в 1.0 настроек 2.0 нет, активна кнопка 1.0', () => {
  const html = admin.serviceModeHtml({ mode: '1.0', agentCap: 3, autoStart: 5, pending: false });
  assert.match(html, /class="bug-pack__mode-btn is-active"[^>]*data-bug-mode-set="1.0"/);
  assert.doesNotMatch(html, /data-bug-cap-set/);
  assert.doesNotMatch(html, /data-bug-autostart-set/);
});

test('переключатель режима: сервер не прислал режим — блок не рисуется', () => {
  assert.equal(admin.serviceModeHtml({ paused: false }), '');
  assert.equal(admin.serviceModeHtml(null), '');
});

test('normalizeServiceState: режим по умолчанию 1.0, числа в границах', () => {
  const state = admin.normalizeServiceState({ paused: false });
  assert.equal(state.mode, '1.0', 'без поля режима не выдумываем 2.0');
  assert.equal(state.agentCap, 3);
  assert.equal(state.autoStart, 0);
  const v2 = admin.normalizeServiceState({ paused: false, mode: '2.0', agentCap: 99, autoStart: 99 });
  assert.equal(v2.mode, '2.0');
  assert.equal(v2.agentCap, 5, 'кап не больше 5');
  assert.equal(v2.autoStart, 20, 'автозапуск не больше 20');
});

// ─────── настройки за шестерёнкой и фоновый разбор (05.12.2026) ───────

test('шестерёнка стоит в верхнем углу шапки, настройки — отдельным окном', () => {
  const withService = admin.packHtml(state(), true, {
    service: { available: true, paused: false, mode: '2.0', agentCap: 3, autoStart: 5, autoAnalysis: true },
  });
  assert.match(withService, /data-bug-settings-open="1"/, 'значок-шестерёнка есть');
  assert.match(withService, /aria-haspopup="dialog"/, 'шестерёнка открывает отдельное окно');
  // Шестерёнка живёт в шапке блока: после заголовка и до ряда кнопок,
  // то есть в правом верхнем углу, а не в нижнем ряду кнопок.
  const head = withService.indexOf('class="bug-pack__head"');
  const gear = withService.indexOf('data-bug-settings-open');
  const actions = withService.indexOf('class="bug-pack__actions"');
  assert.ok(head >= 0 && head < gear, 'шестерёнка внутри шапки блока');
  assert.ok(gear < actions, 'шестерёнка выше ряда кнопок — в правом верхнем углу');
  // Панель настроек больше не раскрывается внутри карточки — только окно.
  assert.doesNotMatch(withService, /class="bug-pack__settings"/, 'настройки не панелью в карточке');
});

test('настройки в окне: режим, задачи, автозапуск и галочка разбора', () => {
  const html = admin.serviceSettingsHtml({ mode: '2.0', agentCap: 3, autoStart: 5, autoAnalysis: true });
  assert.match(html, /data-bug-mode-set="2.0"/);
  assert.match(html, /data-bug-cap-set/);
  assert.match(html, /data-bug-autostart-set/);
  assert.match(html, /data-bug-autoanalysis-set="1"/);
});


test('в настройках есть галочка «Автоматический разбор выключен»', () => {
  const on = admin.serviceSettingsHtml({ mode: '2.0', agentCap: 3, autoStart: 5, autoAnalysis: true });
  assert.match(on, /data-bug-autoanalysis-set="1"/);
  assert.match(on, /Автоматический разбор выключен/);
  assert.doesNotMatch(on, /data-bug-autoanalysis-set="1" checked/, 'разбор включён — галочка снята');
  const off = admin.serviceSettingsHtml({ mode: '2.0', agentCap: 3, autoStart: 5, autoAnalysis: false });
  assert.match(off, /data-bug-autoanalysis-set="1" checked/, 'выключенный разбор отмечен');
});

test('галочка разбора есть и в режиме 1.0: настройка общая для схем', () => {
  const html = admin.serviceSettingsHtml({ mode: '1.0', agentCap: 3, autoStart: 5, autoAnalysis: true });
  assert.match(html, /data-bug-autoanalysis-set="1"/, 'галочка не зависит от режима');
});

test('normalizeServiceState: autoAnalysis по умолчанию выключен без поля сервера', () => {
  assert.equal(admin.normalizeServiceState({ paused: false }).autoAnalysis, false,
    'старый сервер не присылает поле — не показываем разбор включённым');
  assert.equal(admin.normalizeServiceState({ paused: false, autoAnalysis: true }).autoAnalysis, true);
  assert.equal(admin.normalizeServiceState({ paused: false, autoAnalysis: false }).autoAnalysis, false);
});
