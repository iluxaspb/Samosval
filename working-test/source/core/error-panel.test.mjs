// Регрессионный тест панели длинных ошибок (18-line-ui.js).
//
// Короткие ошибки остаются toast (2,5 с); длинные (более ~60 символов) и
// ошибки транзакций (отказ погрузки из-за защитного интервала, конфликты
// отмены undoLastAction, ошибки синхронизации) показываются в панели, которая
// закрывается ТОЛЬКО кнопкой «Понятно» — не по таймеру и не по клику мимо.
//
// Решение владельца 01.12.2026: отказ «прибытие уже отметил другой оператор»
// раньше висел в шапке, пока не зайдёшь в «Онлайн» → «Диагностика» и не
// пролистаешь вниз. Теперь в панели есть «Подробнее», а любая кнопка означает
// «человек прочитал»: ошибка снимается сразу.
//
// Запуск: node --test working-test/source/core/error-panel.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const lineUi = readFileSync(join(here, '18-line-ui.js'), 'utf8');
const replay = readFileSync(join(here, '16-offline-replay.js'), 'utf8');
const nas = readFileSync(join(here, '21-nas-runtime.js'), 'utf8');
const formatting = readFileSync(join(here, '03-formatting.js'), 'utf8');
const configState = readFileSync(join(here, '00-config-state.js'), 'utf8');
const css = readFileSync(join(here, '..', 'styles', 'style-04.css'), 'utf8');

// ---------- минимальная замена DOM ----------
//
// Панель строит разметку строкой, поэтому подменяем ровно то, что нужно:
// setter innerHTML сам создаёт известных детей панели, querySelector ищет по
// классу, click вызывает слушателя. Настоящий браузер проверяет браузерный
// прогон, здесь — логика «прочитал / закрыл / раскрыл».

class FakeClassList {
  constructor() { this.set = new Set(); }
  add(name) { this.set.add(name); }
  remove(name) { this.set.delete(name); }
  contains(name) { return this.set.has(name); }
}

class FakeNode {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.classList = new FakeClassList();
    this.hidden = false;
    this.attrs = {};
    this.listeners = new Map();
    this._html = '';
    this._text = '';
  }
  set className(value) { this._className = value; }
  get className() { return this._className || ''; }
  set textContent(value) { this._text = String(value); }
  get textContent() { return this._text; }
  set innerHTML(html) {
    this._html = String(html);
    this.children = [];
    if (this._html.includes('error-panel-text')) {
      const text = new FakeNode('div');
      text.className = 'error-panel-text';
      const hint = new FakeNode('div');
      hint.className = 'error-panel-hint';
      hint.textContent = 'Нажмите кнопку «Сообщить о проблеме», и разработчик исправит эту проблему';
      const details = new FakeNode('div');
      details.className = 'error-panel-details';
      details.hidden = true;
      const actions = new FakeNode('div');
      actions.className = 'error-panel-actions';
      const more = new FakeNode('button');
      more.className = 'btn btn-secondary error-panel-more';
      more.hidden = true;
      const send = new FakeNode('button');
      send.className = 'btn btn-secondary error-panel-send';
      send.textContent = 'Сообщить о проблеме';
      send.disabled = false;
      send.hidden = true;
      const close = new FakeNode('button');
      close.className = 'btn btn-secondary error-panel-close';
      actions.children = [more, send, close];
      more.parentNode = actions;
      send.parentNode = actions;
      close.parentNode = actions;
      this.children = [text, hint, details, actions];
      text.parentNode = this;
      hint.parentNode = this;
      details.parentNode = this;
      actions.parentNode = this;
    }
  }
  get innerHTML() { return this._html; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  getAttribute(name) { return this.attrs[name]; }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  dispatch(type) {
    const list = this.listeners.get(type) || [];
    list.forEach(handler => handler({ type }));
  }
  appendChild(node) { node.parentNode = this; this.children.push(node); return node; }
  matches(selector) {
    const name = selector.replace(/^\./, '');
    return String(this.className || '').split(/\s+/).includes(name);
  }
  querySelector(selector) {
    for (const child of this.children) {
      if (child.matches(selector)) return child;
      const deep = child.querySelector(selector);
      if (deep) return deep;
    }
    return null;
  }
}

function makeDocument() {
  const body = new FakeNode('body');
  const byId = new Map();
  return {
    body,
    createElement: tag => new FakeNode(tag),
    getElementById: id => byId.get(id) || null,
    __register(node) { byId.set(node.id, node); }
  };
}

function loadPanel(document, extras = {}) {
  const start = lineUi.indexOf('function showErrorPanel');
  const end = lineUi.indexOf('function showError(msg, options)');
  assert.ok(start >= 0 && end > start, 'в 18-line-ui.js есть showErrorPanel');
  // Таймер панели не должен висеть в тесте: по умолчанию это заглушка,
  // сценарий ожидания подставляет свою управляемую версию.
  const context = vm.createContext(Object.assign({
    document, console, canBugReport: () => false, window: {},
    setTimeout: () => 0, clearTimeout: () => {}
  }, extras));
  vm.runInContext(lineUi.slice(start, end) + '\nthis.showErrorPanel = showErrorPanel;', context);
  return context.showErrorPanel;
}

function openPanel(options, extras) {
  const document = makeDocument();
  const showErrorPanel = loadPanel(document, extras);
  // Регистрация по id — как appendChild в настоящем документе.
  const originalAppend = document.body.appendChild.bind(document.body);
  document.body.appendChild = node => { const out = originalAppend(node); if (node.id) document.__register(node); return out; };
  showErrorPanel('⚠️ Прибытие уже изменено другим оператором', options);
  const panel = document.getElementById('errorPanel');
  return { document, panel, showErrorPanel };
}

// ---------- маршрутизация ----------

test('showError маршрутизирует: длинные сообщения идут в панель, короткие — в toast', () => {
  const idx = lineUi.indexOf('function showError(msg, options)');
  const body = lineUi.slice(idx, lineUi.indexOf('function resetToast', idx));
  assert.match(body, /String\(msg\)\.length > 60/, 'длинные сообщения (более 60 символов) направляются в панель');
  assert.match(body, /showErrorPanel\(`⚠️ \$\{escapeHtml\(msg\)\}`\s*,\s*options\)/, 'текст панели экранируется, opt-in передаётся дальше');
  assert.match(body, /showToastEl\(`⚠️ \$\{escapeHtml\(msg\)\}`\s*,\s*true\)/, 'короткие сообщения остаются toast-ошибкой');
});

// ---------- поведение панели ----------

test('общий showError не создаёт жалобу; opt-in только у достоверно технического catch', () => {
  const idx = lineUi.indexOf('function showError(msg, options)');
  const body = lineUi.slice(idx, lineUi.indexOf('function resetToast', idx));
  assert.doesNotMatch(body, /__wtAutoError/, 'общий showError не классифицирует предупреждения как баг');
  const panelStart = lineUi.indexOf('function showErrorPanel(html, options)');
  const panelBody = lineUi.slice(panelStart, lineUi.indexOf('function showError(msg, options)', panelStart));
  assert.match(panelBody, /opts\.autoReport === true/, 'auto-report только по явному параметру');
  assert.doesNotMatch(panelBody, /explicit:\s*true/, 'универсальная панель не выставляет explicit сама');
  // Сохранение настроек идёт через сетевой слой. 5xx и «нет ответа» уже
  // отчитывается в 00-config-state.js по строке журнала запроса, а 4xx
  // (403/409/validation) — намеренный отказ, а не сбой. Поэтому второй
  // автоотчёт из этого catch был бы дублем или ложной жалобой: opt-in там
  // запрещён, и это проверяется явно.
  const technical = readFileSync(join(here, '06-app-settings.js'), 'utf8');
  assert.doesNotMatch(technical, /autoReport/, 'catch сохранения настроек не включает автоотчёт');
  assert.match(technical, /catch\(e\)\s*\{\s*showError\(e\.message\);?\s*\}/, 'ошибка сохранения остаётся обычным сообщением');
  assert.match(configState, /status >= 500\)[\s\S]{0,240}__wtAutoError\?\.\('net'/, 'сетевой слой сам сообщает о 5xx и отсутствии ответа');
  const sessionClient = readFileSync(join(here, '..', '..', 'synology', 'session-client.mjs'), 'utf8');
  assert.match(sessionClient, /finally\{[\s\S]*__wtLogRequest/, 'каждый запрос, включая ошибку, попадает в сетевой журнал');
  // Единственный opt-in — сбой отрисовки PNG (canvas/html2pdf): сетевого слоя
  // здесь нет, validation/403/конфликта тоже, сбой достоверно технический.
  const viewer = readFileSync(join(here, '..', 'features', 'paper-viewer.js'), 'utf8');
  assert.match(viewer, /showError\('Не удалось сохранить PNG: '\+error\.message,\{autoReport:true\}\)/,
    'технический сбой PNG включает автоотчёт явным параметром');
});

test('панель закрывается кнопкой «Понятно»: без таймеров и клика мимо', () => {
  const idx = lineUi.indexOf('function showErrorPanel(html, options)');
  const body = lineUi.slice(idx, lineUi.indexOf('function showError(msg, options)', idx));
  assert.ok(idx >= 0, 'есть функция showErrorPanel');
  assert.ok(body.includes('Понятно'), 'закрытие по кнопке «Понятно»');
  assert.match(body, /classList\.remove\('open'\)/, 'закрытие снимает класс open');
  // Таймер панели допустим только как ограниченное ожидание результата
  // автоотчёта; закрывать окно по времени он не должен.
  assert.doesNotMatch(body, /setTimeout\([^;]*classList\.remove\('open'\)/, 'панель не закрывается по таймеру');
  assert.doesNotMatch(body, /setInterval/, 'панель не крутит периодический таймер');
  assert.equal((body.match(/addEventListener/g) || []).length, 2,
    'слушатели только на двух кнопках — «Понятно» и «Подробнее», закрытия по клику мимо нет');

  const { panel } = openPanel();
  assert.equal(panel.classList.contains('open'), true, 'панель открыта');
  panel.querySelector('.error-panel-close').dispatch('click');
  assert.equal(panel.classList.contains('open'), false, '«Понятно» закрывает панель');
});

test('панель одна на приложение: повторная ошибка заменяет текст', () => {
  const { document, panel, showErrorPanel } = openPanel();
  showErrorPanel('⚠️ Второй отказ');
  const text = panel.querySelector('.error-panel-text');
  assert.equal(text.innerHTML, '⚠️ Второй отказ', 'повторная ошибка заменяет текст');
  assert.equal(document.body.children.filter(node => node.id === 'errorPanel').length, 1,
    'вторая панель не создаётся');
});

test('«Подробнее» раскрывает подробности в этом же окне и не закрывает его', () => {
  const { panel } = openPanel({ details: 'Самосвал: 123 · Вольво\nСделал: Иван П. · 14:20' });
  const more = panel.querySelector('.error-panel-more');
  const details = panel.querySelector('.error-panel-details');
  assert.equal(more.hidden, false, 'кнопка «Подробнее» видна, когда есть что показать');
  assert.equal(details.hidden, true, 'сначала подробности свёрнуты');
  more.dispatch('click');
  assert.equal(details.hidden, false, 'подробности раскрылись');
  assert.match(details.innerHTML, /Самосвал: 123/, 'в подробностях есть номер самосвала');
  assert.equal(panel.classList.contains('open'), true, 'окно осталось открытым — человек читает');
});

test('без подробностей кнопка «Подробнее» не показывается', () => {
  const { panel } = openPanel();
  assert.equal(panel.querySelector('.error-panel-more').hidden, true, 'нечего раскрывать — кнопки нет');
});

test('любая кнопка означает «прочитал», и только один раз', () => {
  let reads = 0;
  const { panel } = openPanel({ details: 'подробности', onRead: () => { reads += 1; } });
  panel.querySelector('.error-panel-more').dispatch('click');
  assert.equal(reads, 1, '«Подробнее» снимает ошибку');
  panel.querySelector('.error-panel-close').dispatch('click');
  assert.equal(reads, 1, 'повторный отклик не снимает дважды');
});

test('ошибка, не требующая отчёта, не показывает CTA отправки', () => {
  const { panel } = openPanel({});
  assert.equal(panel.querySelector('.error-panel-send').hidden, true);
});

test('обычная панель ошибки не вызывает автоотчёт', () => {
  const calls = [];
  const { panel } = openPanel({ details: 'подробности' }, {
    canBugReport: () => true,
    window: { __wtAutoError: (...args) => { calls.push(args); return Promise.resolve({ status: 'sent' }); } }
  });
  assert.deepEqual(calls, [], 'без opt-in автоотчёт не запускается');
  assert.equal(panel.dataset.autoStatus, 'not_sent');
  assert.equal(panel.querySelector('.error-panel-send').hidden, false, 'ручная отправка остаётся доступной при праве');
});

test('явный opt-in панели запускает ровно один автоотчёт и передаёт флаг дальше', () => {
  const calls = [];
  const { panel } = openPanel({ autoReport: true }, {
    canBugReport: () => true,
    window: { __wtAutoError: (...args) => { calls.push(args); return Promise.resolve({ status: 'sent' }); } }
  });
  assert.equal(calls.length, 1, 'один показ — один автоотчёт');
  assert.equal(calls[0][0], 'modal');
  assert.match(calls[0][1], /Прибытие уже изменено/);
  assert.equal(calls[0][2] && calls[0][2].autoReport, true, 'opt-in передаётся в модуль жалоб');
  assert.equal(panel.dataset.autoStatus, 'pending');
});

test('сетевой слой: 5xx сразу, одиночное «нет ответа» молча, серия — жалоба', () => {
  const start = configState.indexOf('function __wtLogRequest(info)');
  const end = configState.indexOf('window.__wtLogRequest = __wtLogRequest;');
  assert.ok(start >= 0 && end > start, 'в 00-config-state.js есть __wtLogRequest');
  const calls = [];
  const context = vm.createContext({ window: { __wtAutoError: (...args) => { calls.push(args); } }, appLog: () => {} });
  vm.runInContext(configState.slice(start, end) + '\nthis.logRequest = __wtLogRequest;', context);
  context.logRequest({ method: 'POST', path: '/api/v1/admin/settings', status: 500, ms: 10, at: 1000 });
  // Один запрос без ответа — ещё не сбой: так выглядит перебой при
  // пробуждении телефона (жалобы №86–88, 06.12.2026).
  context.logRequest({ method: 'POST', path: '/api/v1/admin/settings', status: 0, ms: 10, at: 2000 });
  // Второй отказ через две секунды — тоже перебой: между опросами адрес никто
  // не спрашивал, поэтому «молчал всё это время» не доказано (жалоба №100).
  context.logRequest({ method: 'POST', path: '/api/v1/admin/settings', status: 0, ms: 10, at: 4200 });
  // Третий отказ подряд — адрес действительно недоступен, это сбой связи.
  context.logRequest({ method: 'POST', path: '/api/v1/admin/settings', status: 0, ms: 10, at: 4600 });
  // Отказ по правам — ответ сервера, а не сбой связи.
  context.logRequest({ method: 'GET', path: '/api/v1/admin/access', status: 403, ms: 10, at: 2500 });
  // Штатный abort (api-aborted) приходит с status=0, но это не сбой сети:
  // жалоба на него была бы ложной.
  context.logRequest({ method: 'GET', path: '/api/v1/line/snapshot', status: 0, ms: 10, code: 'api-aborted', at: 3000 });
  context.logRequest({ method: 'GET', path: '/api/v1/line/snapshot', status: 0, ms: 10, code: 'api-timeout', at: 3500 });
  assert.deepEqual(calls.map(call => call[0]), ['net', 'net', 'net'],
    '5xx, серия «нет ответа» и таймаут — по одной жалобе; 403, одиночный обрыв и штатный abort — без жалобы');
  // Тот же 5xx попадает в catch сохранения настроек, но там opt-in нет:
  // второго вызова на один сбой не появляется.
  assert.doesNotMatch(readFileSync(join(here, '06-app-settings.js'), 'utf8'), /autoReport/);
});

test('результат автоотчёта локально управляет CTA после завершения Promise', async () => {
  let resolveReport;
  const { panel, showErrorPanel } = openPanel({ autoReport: true }, {
    canBugReport: () => true,
    window: { __wtAutoError: () => { const promise = new Promise(resolve => { resolveReport = resolve; }); return promise; } }
  });
  const send = panel.querySelector('.error-panel-send');
  assert.equal(send.hidden, true, 'пока автоотправка не завершена, CTA не показывается');
  // Повторно показ панели получает результат через локальный callback, а не глобальное состояние.
  resolveReport({ status: 'sent' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(send.hidden, false, 'после завершения виден подтверждающий статус');
  assert.equal(send.disabled, true, 'повторная ручная отправка невозможна');
  assert.match(send.textContent, /Сведения об ошибке уже были отправлены администратору/);
  showErrorPanel('⚠️ Другая ошибка', { noAutoReport: true });
  assert.equal(send.hidden, false, 'без автоотчёта ручная отправка доступна при праве 🐞');
  assert.equal(send.disabled, false);
  assert.match(send.textContent, /Сообщить о проблеме/);
});

test('незавершённая автоотправка не прячет CTA навсегда: по таймауту кнопка возвращается', () => {
  let timerCallback = null;
  let timerMs = 0;
  const { panel } = openPanel({ autoReport: true }, {
    canBugReport: () => true,
    setTimeout: (fn, ms) => { timerCallback = fn; timerMs = ms; return 1; },
    window: { __wtAutoError: () => new Promise(() => {}) }
  });
  const send = panel.querySelector('.error-panel-send');
  assert.equal(send.hidden, true, 'пока ждём результат, CTA скрыта');
  assert.equal(typeof timerCallback, 'function', 'панель ставит ограниченное ожидание');
  assert.ok(timerMs > 0 && timerMs <= 20000, 'ожидание ограничено разумным временем');
  timerCallback();
  assert.equal(panel.dataset.autoStatus, 'not_sent', 'по таймауту результат считается неотправленным');
  assert.equal(send.hidden, false, 'кнопка не остаётся скрытой навсегда при праве 🐞');
  assert.equal(send.disabled, false);
  assert.match(send.textContent, /Сообщить о проблеме/);
});

test('not_sent оставляет ручную отправку доступной только при праве 🐞', () => {
  const denied = openPanel({ noAutoReport: true }, { canBugReport: () => false }).panel;
  const allowed = openPanel({ noAutoReport: true }, { canBugReport: () => true }).panel;
  assert.equal(denied.querySelector('.error-panel-send').hidden, true);
  assert.equal(allowed.querySelector('.error-panel-send').hidden, false);
});

test('повторный показ без автоотчёта сбрасывает disabled CTA от прошлого статуса', () => {
  let resolveReport;
  const { panel, showErrorPanel } = openPanel({ autoReport: true }, {
    canBugReport: () => true,
    window: { __wtAutoError: () => new Promise(resolve => { resolveReport = resolve; }) }
  });
  resolveReport({ status: 'sent' });
  return new Promise(resolve => setImmediate(resolve)).then(() => {
    const send = panel.querySelector('.error-panel-send');
    assert.equal(send.disabled, true);
    showErrorPanel('⚠️ Новая ошибка', { noAutoReport: true });
    assert.equal(send.hidden, false);
    assert.equal(send.disabled, false);
  });
});

test('ошибка в catch оставляет ручную отправку доступной при праве 🐞', async () => {
  let rejectReport;
  const { panel } = openPanel({ autoReport: true }, {
    canBugReport: () => true,
    window: { __wtAutoError: () => new Promise((_, reject) => { rejectReport = reject; }) }
  });
  rejectReport(new Error('network fail'));
  await new Promise(resolve => setImmediate(resolve));
  const send = panel.querySelector('.error-panel-send');
  assert.equal(panel.dataset.autoStatus, 'not_sent');
  assert.equal(send.hidden, false);
  assert.equal(send.disabled, false);
});

test('новый показ панели сбрасывает «прочитано»', () => {
  let reads = 0;
  const { panel, showErrorPanel } = openPanel({ onRead: () => { reads += 1; } });
  panel.querySelector('.error-panel-close').dispatch('click');
  showErrorPanel('⚠️ Другой отказ', { onRead: () => { reads += 10; } });
  panel.querySelector('.error-panel-close').dispatch('click');
  assert.equal(reads, 11, 'каждый показ считает свой отклик');
});

// ---------- отказы действий ----------

test('отказы действий идут в одно окно с «Подробнее», а не в голую панель', () => {
  assert.match(replay, /function offlineRejectionPanel\(op,reason\)/, 'есть общий показ отказа');
  assert.match(replay, /offlineRejectionPanel\(op,prepared\.code\)/, 'отказ до отправки — через общее окно');
  assert.match(replay, /offlineRejectionPanel\(op,result\.reason\)/, 'отказ домена офлайн-воспроизведения — через общее окно');
  assert.match(replay, /offlineRejectionPanel\(op,verdict\.code\)/, 'отказ сервера при повторе — через общее окно');
  assert.match(nas, /offlineRejectionPanel\(op,result\.reason\)/, 'отказ действия на Ubuntu-сервере — через общее окно');
  assert.match(nas, /offlineRejectionPanel\(op,reason\)/, 'постоянный отказ клиента — через общее окно');
  assert.doesNotMatch(replay, /showErrorPanel\('⚠️ '\+escapeHtml\(offlineReasonLabel\([^)]*\)\)\);/,
    'голых вызовов панели для отказов не осталось');
});

test('прочтение отказа снимает его из очереди и из шапки', () => {
  assert.match(replay, /function offlineMarkReviewed\(ids\)/, 'есть отметка «прочитано»');
  assert.match(replay, /x\.status==='rejected'&&!x\.reviewed/, 'помечаются только непросмотренные отказы');
  assert.match(replay, /offlineJournalWrite\(all\)/, 'журнал сохраняется — отказ не вернётся после перезагрузки');
  assert.match(replay, /updateSyncUI\(\)/, 'шапка обновляется сразу');
  assert.match(replay, /details:offlineFailureDetails\(op\)/, 'в окне есть подробности');
  assert.match(replay, /onRead:function\(\)\{/, 'окно сообщает о прочтении');
});

test('подробности называют самосвал, действие и кто уже сделал', () => {
  const idx = replay.indexOf('function offlineFailureDetails(op)');
  const body = replay.slice(idx, replay.indexOf('// Одно окно на отказ', idx));
  assert.match(body, /Самосвал: /, 'номер самосвала');
  assert.match(body, /Действие: /, 'тип действия');
  assert.match(body, /Сделал: /, 'кто уже сделал');
  assert.match(body, /Ваше действие: не отправлено, рейс не добавлен/, 'что стало с рейсом');
});

test('диагностика больше не открывает окно «Неподтверждённые изменения»', () => {
  const idx = formatting.indexOf('function showSyncDiagnostics()');
  const body = formatting.slice(idx, formatting.indexOf('function openDiagnosticsDialog', idx));
  assert.doesNotMatch(body, /__wtShowUnsyncedPanel/, 'второго окна после диагностики нет');
  assert.match(body, /x\.reviewed=true/, 'старые записи по-прежнему можно закрыть через диагностику');
});

test('строка в шапке про отказы короткая, без бегущей строки', () => {
  assert.match(formatting, /text:'Не подтверждено действий: '\+failures,noHint:true\}/, 'короткий текст без «нажмите индикатор»');
  // Даже общий обработчик ошибок не должен приписывать подсказку про индикатор:
  // иначе строка снова становится длинной и едет бегущей строкой.
  assert.match(formatting, /st\.state === 'error' && !st\.noHint \? st\.text \+ ' · нажмите для подробностей' : st\.text/,
    'для отказов подсказка не добавляется');
});

// ---------- оформление ----------

test('панель стилизована в style-04.css на переменных темы, без inline-стилей', () => {
  assert.match(css, /\.error-panel\s*\{/, 'есть базовый класс .error-panel');
  assert.match(css, /\.error-panel\.open/, 'есть состояние open');
  assert.match(css.slice(css.indexOf('.error-panel {'), css.indexOf('.error-panel-text')), /var\(--danger\)/, 'оформление на существующих переменных');
  assert.match(css, /\.error-panel-details/, 'есть блок подробностей');
  assert.match(css, /\.error-panel-actions/, 'есть строка кнопок');
  const panelBody = lineUi.slice(lineUi.indexOf('function showErrorPanel'), lineUi.indexOf('function showError(msg, options)'));
  assert.doesNotMatch(panelBody, /\.style\./, 'инлайн-стили в JS не ставятся');
});

// ─────────── жалоба №79 (05.12.2026): подсказка и один ряд кнопок ───────────
// Владелец: «В окне ошибки кнопка называется «Отправить разработчику», и
// непонятно, что будет. Кнопки разъезжаются по строкам». Теперь в окне есть
// подсказка «Нажмите кнопку «Сообщить о проблеме»…», кнопка называется так же,
// а три кнопки стоят в один ряд и делят ширину поровну.
test('№79: в окне ошибки есть подсказка и кнопка «Сообщить о проблеме»', () => {
  assert.match(lineUi, /error-panel-hint/, 'в окне есть узел подсказки');
  assert.match(lineUi, /Нажмите кнопку «Сообщить о проблеме», и разработчик исправит эту проблему/,
    'текст подсказки дословно');
  assert.doesNotMatch(lineUi, /Отправить разработчику/, 'старой подписи кнопки нет');
  const { panel } = openPanel({});
  const hint = panel.querySelector('.error-panel-hint');
  assert.ok(hint, 'подсказка стоит в окне');
  assert.match(hint.textContent, /Сообщить о проблеме/, 'в подсказке названа та же кнопка');
  assert.equal(panel.querySelector('.error-panel-send').textContent, 'Сообщить о проблеме',
    'кнопка называется «Сообщить о проблеме»');
});

test('№79: кнопки окна стоят в один ряд и делят ширину поровну', () => {
  assert.match(css, /\.error-panel-actions\s*\{[^}]*flex-wrap:\s*nowrap/,
    'кнопки не разъезжаются по строкам');
  assert.match(css, /\.error-panel-actions\s+\.btn\s*\{[^}]*flex:\s*1 1 0/,
    'кнопки делят ширину поровну');
  assert.match(css, /\.error-panel-hint\s*\{/, 'у подсказки свой стиль');
});

// ─────────── жалоба №90 (06.12.2026): шум раскладки — не жалоба ───────────
// Владелец получал авто-жалобу «ResizeObserver loop completed with undelivered
// notifications». Это предупреждение браузера о раскладке, а не сбой: экран
// работает. Такую строку пишем в журнал как сведения, но жалобу не заводим,
// иначе админка заполняется техническим шумом, по которому нечего исправлять.
test('№90: ResizeObserver loop не заводит авто-жалобу', () => {
  const handler = /window\.addEventListener\('error',[\s\S]*?\n  \}\);/.exec(configState);
  assert.ok(handler, 'обработчик window.error найден');
  assert.match(handler[0], /ResizeObserver loop/, 'шум раскладки распознаётся по тексту');
  assert.match(handler[0], /benign/, 'у строки есть признак «не сбой»');
  assert.match(handler[0], /if \(!benign\)[\s\S]{0,120}__wtAutoError/, 'жалоба отправляется только для настоящих ошибок');
});
