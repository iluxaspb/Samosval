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
  assert.match(html, /Запустить в работу · 4/);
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
