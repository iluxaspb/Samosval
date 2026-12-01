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
      const details = new FakeNode('div');
      details.className = 'error-panel-details';
      details.hidden = true;
      const actions = new FakeNode('div');
      actions.className = 'error-panel-actions';
      const more = new FakeNode('button');
      more.className = 'btn btn-secondary error-panel-more';
      more.hidden = true;
      const close = new FakeNode('button');
      close.className = 'btn btn-secondary error-panel-close';
      actions.children = [more, close];
      more.parentNode = actions;
      close.parentNode = actions;
      this.children = [text, details, actions];
      text.parentNode = this;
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

function loadPanel(document) {
  const start = lineUi.indexOf('function showErrorPanel');
  const end = lineUi.indexOf('function showError(msg)');
  assert.ok(start >= 0 && end > start, 'в 18-line-ui.js есть showErrorPanel');
  const context = vm.createContext({ document, console });
  vm.runInContext(lineUi.slice(start, end) + '\nthis.showErrorPanel = showErrorPanel;', context);
  return context.showErrorPanel;
}

function openPanel(options) {
  const document = makeDocument();
  const showErrorPanel = loadPanel(document);
  // Регистрация по id — как appendChild в настоящем документе.
  const originalAppend = document.body.appendChild.bind(document.body);
  document.body.appendChild = node => { const out = originalAppend(node); if (node.id) document.__register(node); return out; };
  showErrorPanel('⚠️ Прибытие уже изменено другим оператором', options);
  const panel = document.getElementById('errorPanel');
  return { document, panel, showErrorPanel };
}

// ---------- маршрутизация ----------

test('showError маршрутизирует: длинные сообщения идут в панель, короткие — в toast', () => {
  const idx = lineUi.indexOf('function showError(msg)');
  const body = lineUi.slice(idx, lineUi.indexOf('function resetToast', idx));
  assert.match(body, /String\(msg\)\.length > 60/, 'длинные сообщения (более 60 символов) направляются в панель');
  assert.match(body, /showErrorPanel\(`⚠️ \$\{escapeHtml\(msg\)\}`\)/, 'текст панели экранируется');
  assert.match(body, /showToastEl\(`⚠️ \$\{escapeHtml\(msg\)\}`\s*,\s*true\)/, 'короткие сообщения остаются toast-ошибкой');
});

// ---------- поведение панели ----------

test('панель закрывается кнопкой «Понятно»: без таймеров и клика мимо', () => {
  const idx = lineUi.indexOf('function showErrorPanel(html, options)');
  const body = lineUi.slice(idx, lineUi.indexOf('function showError(msg)', idx));
  assert.ok(idx >= 0, 'есть функция showErrorPanel');
  assert.ok(body.includes('Понятно'), 'закрытие по кнопке «Понятно»');
  assert.match(body, /classList\.remove\('open'\)/, 'закрытие снимает класс open');
  assert.doesNotMatch(body, /setTimeout|setInterval/, 'панель не закрывается по таймеру');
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
  const panelBody = lineUi.slice(lineUi.indexOf('function showErrorPanel'), lineUi.indexOf('function showError(msg)'));
  assert.doesNotMatch(panelBody, /\.style\./, 'инлайн-стили в JS не ставятся');
});
