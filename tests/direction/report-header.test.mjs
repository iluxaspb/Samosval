import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// Дефект 1.7.28: decoratePaper() заменял .paper-total-info.innerHTML и вместе
// с текстом удалял живой узел #paperTotalVolume, куда core.js пишет объём.
// Второй renderReport() падал на присваивании в null. Здесь проверяется само
// правило: узел объёма сохраняется, число рейсов живёт отдельным узлом, а
// повторная декорация идемпотентна. Взаимодействие с настоящим core.js
// проверяет tests/direction/report-redraw-browser.py в Chromium.
const root = fileURLToPath(new URL('../..', import.meta.url));
// Каталог сборки берём из version.json (как server/tests/line-operation-types.test.mjs):
// после пересборки номер build меняется, и жёсткий путь проверял бы устаревшую копию.
const build = JSON.parse(readFileSync(path.join(root, 'version.json'), 'utf8')).build;
const source = readFileSync(
  path.join(root, 'working-test', 'build', build, 'direction-ui.js'), 'utf8');

// №41: очистка материала и разбор направления приходят из общего источника
// tabel-v2/material-rules.js. В странице он подключён тегом раньше модуля,
// поэтому в тесте кладём его в тот же fakeWindow до загрузки модуля.
const rulesSource = readFileSync(
  path.join(root, 'working-test', 'tabel-v2', 'material-rules.js'), 'utf8');

function loadRules(fakeWindow) {
  const module = {exports: {}};
  new Function('window', 'module', 'exports', rulesSource)(fakeWindow, module, module.exports);
  return module.exports;
}

// ---------- Минимальный DOM: только то, что нужно шапке листка ----------

class TextNode {
  constructor(value) {
    this.nodeType = 3;
    this.nodeValue = value;
    this.parentNode = null;
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(value) {
    this.nodeValue = String(value);
  }
}

class Element {
  constructor(tag, {id = '', className = ''} = {}) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.className = className;
    this.childNodes = [];
    this.parentNode = null;
    this.ownerDocument = null;
    this.insertedHtml = [];
  }
  get classList() {
    const list = () => String(this.className || '').split(/\s+/).filter(Boolean);
    return {
      contains: name => list().includes(name),
      add: name => { if (!list().includes(name)) this.className = list().concat(name).join(' '); },
      remove: name => { this.className = list().filter(item => item !== name).join(' '); }
    };
  }
  get children() {
    return this.childNodes.filter(node => node.nodeType === 1);
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  // Ядро рисует объём в этот узел; замена innerHTML шапки его убивает,
  // поэтому в тестовой модели такая запись — ошибка.
  get innerHTML() {
    return this.childNodes.map(node => node.textContent).join('');
  }
  set innerHTML(value) {
    throw new Error('шапку листка нельзя переписывать через innerHTML: пропадёт #paperTotalVolume');
  }
  get textContent() {
    return this.childNodes.map(node => node.textContent).join('');
  }
  set textContent(value) {
    this.childNodes = [new TextNode(String(value))];
  }
  appendChild(child) {
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    this.childNodes.push(child);
    return child;
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.childNodes = this.parentNode.childNodes.filter(node => node !== this);
    this.parentNode = null;
  }
  insertAdjacentHTML(_position, html) {
    this.insertedHtml.push(html);
    const fragment = new Element('div');
    fragment.ownerDocument = this.ownerDocument;
    // Разметка разбивки состоит только из div-ов: хватает счётчика блоков.
    const blocks = (html.match(/<div class="paper-direction-(totals|groups)"/g) || []).length;
    for (let i = 0; i < blocks; i += 1) {
      const block = new Element('div', {
        className: html.includes('paper-direction-groups') ? 'paper-direction-groups' : 'paper-direction-totals'
      });
      block.insertedHtml.push(html);
      this.appendChild(block);
    }
  }
  matches(selector) {
    const sel = selector.trim();
    if (sel.startsWith('#')) return this.id === sel.slice(1);
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
    if (sel === 'b') return this.tagName === 'B';
    return false;
  }
  descendants() {
    const out = [];
    const walk = node => node.children.forEach(child => { out.push(child); walk(child); });
    walk(this);
    return out;
  }
  querySelector(selector) {
    const parts = selector.split(',').map(part => part.trim());
    return this.descendants().find(node => parts.some(part => node.matches(part))) || null;
  }
  querySelectorAll(selector) {
    const parts = selector.split(',').map(part => part.trim());
    if (selector === 'tbody tr') return [];
    return this.descendants().filter(node => parts.some(part => node.matches(part)));
  }
}

function buildSheet() {
  const container = new Element('div', {id: 'paperReportContainer', className: 'paper-report-container'});
  const doc = {
    createElement: tag => {
      const node = new Element(tag);
      node.ownerDocument = doc;
      return node;
    }
  };
  container.ownerDocument = doc;
  const header = container.appendChild(new Element('div', {className: 'paper-header'}));
  header.appendChild(new Element('div', {className: 'paper-object-name'})).textContent = 'Объект: Пушкин';
  const row = header.appendChild(new Element('div', {className: 'paper-date-vol-row'}));
  row.appendChild(new Element('div', {className: 'paper-report-title'})).textContent = '29.11.2026';
  const info = row.appendChild(new Element('div', {className: 'paper-total-info'}));
  info.appendChild(new TextNode('Общий объем: '));
  const volume = info.appendChild(new Element('b', {id: 'paperTotalVolume'}));
  volume.textContent = '0 м³';
  container.appendChild(new Element('table', {className: 'paper-table'}));
  return {container, header, info, volume, doc};
}

function loadModule() {
  const fakeWindow = {};
  loadRules(fakeWindow);
  const module = {exports: {}};
  const factory = new Function('window', 'document', 'module', 'exports', source);
  factory(fakeWindow, undefined, module, module.exports);
  return module.exports;
}

const api = loadModule();
const trucks = [{id: 't1', brand: 'МАЗ', number: 'в123ор77'}];

function log(id, timestamp, volume, destination) {
  return {id, truckId: 't1', timestamp, volume, destination};
}

test('decoratePaper сохраняет живой узел #paperTotalVolume и не переписывает шапку', () => {
  const sheet = buildSheet();
  const logs = [
    log('l1', 1000, 12, {mode: 'default'}),
    log('l2', 2000, 12, {mode: 'local'}),
    log('l3', 3000, 8, {mode: 'object', label: 'Новгородский пр.'})
  ];
  api.decoratePaper(sheet.container, logs, ['t1'], id => trucks.find(truck => truck.id === id));

  assert.equal(sheet.container.querySelector('#paperTotalVolume'), sheet.volume,
    'узел объёма обязан остаться тем же объектом: в него пишет core.js');
  // «Общий объём» — все рейсы смены, любые материалы и направления:
  // 12 + 12 + 8 = 32 м³, 3 рейса. Строки шапки складываются в него.
  assert.equal(sheet.volume.textContent, '32 м³');
  const countNode = sheet.info.querySelector('.paper-trip-count');
  assert.ok(countNode, 'число рейсов печатается отдельным узлом');
  assert.equal(countNode.textContent, ' · 3 рейса');
  assert.equal(sheet.info.textContent, 'Общий объём: 32 м³ · 3 рейса');
});

test('повторная декорация идемпотентна, а рост числа рейсов виден сразу', () => {
  const sheet = buildSheet();
  const logs = [
    log('l1', 1000, 12, {mode: 'default'}),
    log('l2', 2000, 12, {mode: 'local'})
  ];
  const lookup = id => trucks.find(truck => truck.id === id);
  api.decoratePaper(sheet.container, logs, ['t1'], lookup);
  const countNode = sheet.info.querySelector('.paper-trip-count');

  api.decoratePaper(sheet.container, logs, ['t1'], lookup);
  assert.equal(sheet.info.querySelectorAll('.paper-trip-count').length, 1,
    'счётчик рейсов не должен дублироваться');
  assert.equal(sheet.container.querySelectorAll('.paper-direction-totals').length, 1,
    'блок разбивки не должен дублироваться');

  const grown = logs.concat([log('l4', 4000, 12, {mode: 'default'})]);
  api.decoratePaper(sheet.container, grown, ['t1'], lookup);
  assert.equal(sheet.container.querySelector('#paperTotalVolume'), sheet.volume,
    'узел объёма переживает повторные отрисовки');
  assert.equal(sheet.volume.textContent, '36 м³');
  assert.equal(sheet.info.querySelector('.paper-trip-count'), countNode,
    'счётчик рейсов переиспользуется, а не пересоздаётся');
  assert.equal(countNode.textContent, ' · 3 рейса');
  assert.equal(sheet.container.querySelectorAll('.paper-direction-totals').length, 1);
});

test('пустой листок: ноль рейсов, без разбивки, узел объёма на месте', () => {
  const sheet = buildSheet();
  api.decoratePaper(sheet.container, [], [], id => trucks.find(truck => truck.id === id));
  assert.equal(sheet.container.querySelector('#paperTotalVolume'), sheet.volume);
  assert.equal(sheet.volume.textContent, '0 м³');
  assert.equal(sheet.info.querySelector('.paper-trip-count').textContent, ' · 0 рейсов');
  assert.equal(sheet.container.querySelectorAll('.paper-direction-totals').length, 0);
  assert.equal(sheet.container.querySelectorAll('.paper-direction-groups').length, 0);
});

test('после декорации ядро может снова писать объём (нет null-узла)', () => {
  const sheet = buildSheet();
  const logs = [log('l1', 1000, 12, {mode: 'local'})];
  const lookup = id => trucks.find(truck => truck.id === id);
  api.decoratePaper(sheet.container, logs, ['t1'], lookup);
  // Так core.js и делает: getElementById + присваивание textContent.
  const live = sheet.container.querySelector('#paperTotalVolume');
  assert.doesNotThrow(() => { live.textContent = '12 м³'; });
  assert.equal(sheet.volume.textContent, '12 м³');
  // И следующая декорация снова подхватывает узел, а не создаёт второй.
  api.decoratePaper(sheet.container, logs, ['t1'], lookup);
  assert.equal(sheet.container.querySelectorAll('#paperTotalVolume').length, 1);
});
