// №42/#17: «Сводка» обновляется результатом операции ровно один раз и не
// показывает старые данные поверх новых.
//
// Проверяется видимое содержимое журнала после применённого снимка в обоих
// порядках («квитанция раньше снимка» и «снимок раньше квитанции») для
// удаления и правки рейса, правка только направления/материала при неизменных
// id, времени, объёме и комментарии, повтор того же снимка, неприменённый и
// чужой снимок, сохранение других/ожидающих/восстановленных рейсов.
//
// Строгий счёт: на действие — ровно ОДИН проход обновления Сводки (и её Листа),
// первый показ не считается. Счётчик НЕ обнуляется между квитанцией и снимком:
// считается всё действие целиком. Две отрисовки на результат — дефект: вторая
// рисует старые данные либо повторяет уже показанные.
//
// Квитанция — настоящая: сервер отвечает {outcome:'confirmed', operationId,
// type, result:{id,…}} (server/src/service-command.mjs:29,33). Отмена окна
// «Войти в смену?» приходит как {outcome:'cancelled'}, отказ сервера — ошибкой
// клиента. Искусственное событие вместо транспорта не подставляется.
//
// Отдельно — стенд №17 (B2/B3): полная страница регистрирует слушатель снимка,
// но потока снимков нет, ответ {ok:true,result:{}} данных не меняет. Маркер
// потока снимков взводит только фактически применённый снимок, а не
// регистрация слушателя, поэтому ответ обновляет Сводку сам — один раз, как
// на 800b648f. Проверены обе реализации удаления: переопределение
// features/fix-log-delete.js и резервная в core/09-reports.js.
//
// Ревизии НЕ доказывают изменение: server/src/shift-read-v2.mjs:440,478–484 —
// revisions.logs это ЧИСЛО записей, shiftRevision это версия смены, а не рейса
// (40-shift-contexts.js:347–357 принимает равную ревизию). Правка только
// материала приходит с теми же ревизиями, поэтому перерисовку решает
// содержимое, а не прирост номера.
//
// Фокус после операции — фактический document.activeElement с настоящим
// __wtFocusReturn (03-formatting.js) на мини-макете: проверяется выбранная
// цель и вызов focus(), а не возвращённое запасное значение. Полноэкранный
// браузерный контроль назначается отдельно.
//
// Запуск: node --test working-test/source/core/report-snapshot-order.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const read = (rel) => readFileSync(here + rel, 'utf8');

function slice(src, from, to, label) {
  const a = src.indexOf(from);
  assert.ok(a >= 0, 'нет маркера начала: ' + label);
  const b = src.indexOf(to, a + from.length);
  assert.ok(b >= 0, 'нет маркера конца: ' + label);
  return src.slice(a, b + to.length);
}

const getLogsSrc = slice(read('../core/03-formatting.js'),
  '  function getLogs() {',
  '    return logs.sort((a,b)=>(b.timestamp||0)-(a.timestamp||0));\n  }', 'getLogs');
const reportsSrc = read('../core/09-reports.js');
const focusSrc = slice(read('../core/03-formatting.js'),
  '  function __wtFocusCanReceive(el) {',
  '      if (document.activeElement === target) return true;\n    }\n    return false;\n  }',
  '__wtFocusReturn');
const projectionSrc = slice(read('../core/40-shift-contexts.js'),
  '    function projectActiveContextToLegacyState(legacyState) {',
  '      return legacyState;\n    }', 'projectActiveContextToLegacyState');
const navigationSrc = read('../core/19-navigation.js');
const listenerSrc = slice(navigationSrc,
  "  window.addEventListener('samosval-working-test-shift-snapshot', function (event) {",
  '  });\n\n  // Пункт 19, круг 2 ревью:', 'shift-snapshot listener');
// Маркер потока снимков (`window.__wtReportSnapshotStream`) стенд не выдумывает
// и не переставляет за продукт. Если 19-navigation.js ставит его отдельной
// строкой при загрузке модуля — строка исполняется при регистрации слушателя;
// если маркер стоит внутри обработчика снимка — он приходит со срезом
// слушателя и взводится только фактически полученным снимком.
const streamMarkerAtLoadSrc = (() => {
  const line = /^[ \t]*window\.__wtReportSnapshotStream = true;[ \t]*$/m.exec(navigationSrc);
  if (!line) return '';
  if (listenerSrc.includes(line[0])) return '';
  return line[0];
})();
const forceSrc = slice(read('../features/fix-log-delete.js'),
  '  function forceRenderAll() {',
  '  }\n\n  // ===== Переопределяем deleteLog', 'forceRenderAll');
const deleteSrc = slice(read('../features/fix-log-delete.js'),
  '  window.deleteLog = async function(id) {',
  '  };\n\n  // ===== Правка рейса (edit) =====', 'deleteLog');

const makeProjection = new Function('contexts', 'activeShiftId', 'copy', 'legacyShiftView',
  projectionSrc + '\nreturn projectActiveContextToLegacyState;');

// ===== Мини-макет документа =====
// Настоящий браузер здесь не запускается (qa-launch.md: экран занят). Но фокус,
// прокрутка и живые узлы Листа проверяются на исполняемом макете DOM, а не на
// подменённых заглушках: __wtFocusReturn получает настоящие getClientRects,
// getComputedStyle, elementFromPoint и focus(), а renderReport действительно
// переписывает #logsContainer и #paperReportContainer.
//
// Макет поддерживает ровно тот набор операций, который используют срезы
// продуктовых файлов: разбор HTML в узлы, поиск по id/классу/атрибуту с
// потомками, innerHTML, textContent, dataset, classList, insertAdjacentHTML,
// addEventListener/click, remove/replaceWith, прямоугольники и фокус.
function createDom() {
  const byId = new Map();
  const all = [];
  let slot = 0;

  // Прямоугольники получают только элементы с устойчивой привязкой (id или
  // data-log-id/data-log-action, кнопки меню): именно их выбирает фокус.
  // Остальные лежат за пределами окна и не могут перехватить elementFromPoint.
  // Клетки сетки не пересекаются: 23 столбца × 28 строк внутри 1400×900.
  let focusSlots = 0;
  const focusRects = new Map();
  const OFFSCREEN = { left: 3000, top: 3000, width: 40, height: 20, right: 3040, bottom: 3020 };
  function focusKey(el) {
    if (el.id) return 'id:' + el.id;
    const logId = el._attrs.get('data-log-id');
    const action = el._attrs.get('data-log-action');
    if (logId && action) return 'log:' + logId + ':' + action;
    if (el._classes.has('nav-btn')) return 'nav:' + el.className;
    return '';
  }
  function rectFor(el) {
    const key = focusKey(el);
    if (!key) return OFFSCREEN;
    let rect = focusRects.get(key);
    if (!rect) {
      const cell = focusSlots++;
      const left = 5 + (cell % 23) * 60;
      const top = 5 + Math.floor(cell / 23) * 32;
      rect = { left, top, width: 50, height: 30, right: left + 50, bottom: top + 30 };
      focusRects.set(key, rect);
    }
    return rect;
  }

  class TextNode {
    constructor(value, doc) { this.nodeType = 3; this.nodeValue = String(value); this.ownerDocument = doc; this.parentNode = null; }
    get textContent() { return this.nodeValue; }
    set textContent(v) { this.nodeValue = String(v); }
  }

  class Element {
    constructor(tag, doc) {
      this.nodeType = 1;
      this.tagName = String(tag).toUpperCase();
      this.ownerDocument = doc;
      this.childNodes = [];
      this.parentNode = null;
      this._attrs = new Map();
      this._classes = new Set();
      this._listeners = new Map();
      this.style = {};
      this.hidden = false;
      this.value = '';
      this.scrollTop = 0;
      this.disabled = false;
      this._slot = slot++;
      this._detached = false;
      all.push(this);
    }
    get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
    get firstChild() { return this.childNodes[0] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get id() { return this._attrs.get('id') || ''; }
    set id(v) { this._setAttr('id', String(v)); }
    get className() { return Array.from(this._classes).join(' '); }
    set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); this._setAttr('class', this.className, true); }
    get classList() {
      const self = this;
      return {
        add(c) { self._classes.add(String(c)); self._setAttr('class', self.className, true); },
        remove(c) { self._classes.delete(String(c)); self._setAttr('class', self.className, true); },
        contains(c) { return self._classes.has(String(c)); },
        toggle(c, on) { if (on === undefined ? !self._classes.has(String(c)) : !!on) self._classes.add(String(c)); else self._classes.delete(String(c)); self._setAttr('class', self.className, true); }
      };
    }
    get dataset() {
      const out = {};
      for (const [k, v] of this._attrs) {
        if (!k.startsWith('data-')) continue;
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        out[camel] = v;
      }
      return out;
    }
    _setAttr(name, value, quiet) {
      const key = String(name);
      this._attrs.set(key, String(value));
      if (!quiet) {
        if (key === 'id') { this._attrs.set('id', String(value)); if (value) byId.set(String(value), this); }
        if (key === 'class') this._classes = new Set(String(value).split(/\s+/).filter(Boolean));
        if (key === 'hidden') this.hidden = true;
        if (key === 'disabled') this.disabled = true;
      }
    }
    getAttribute(name) { return this._attrs.has(String(name)) ? this._attrs.get(String(name)) : null; }
    hasAttribute(name) { return this._attrs.has(String(name)); }
    setAttribute(name, value) { this._setAttr(name, value); }
    removeAttribute(name) { this._attrs.delete(String(name)); }
    get textContent() {
      return this.childNodes.map((n) => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join('');
    }
    set textContent(v) {
      this.childNodes = [];
      if (v !== '') this.appendChild(new TextNode(v, this.ownerDocument));
    }
    get innerHTML() { return this.childNodes.map((n) => (n.nodeType === 3 ? n.nodeValue : serialize(n))).join(''); }
    set innerHTML(html) {
      // Переписывание содержимого в браузере снимает фокус с удалённых узлов
      // и сбрасывает прокрутку узла.
      const doc = this.ownerDocument;
      if (doc.activeElement && doc.activeElement !== this && this.contains(doc.activeElement)) {
        doc.activeElement = doc.body;
      }
      for (const old of this.childNodes) if (old.parentNode === this) old.parentNode = null;
      this.childNodes = [];
      this.scrollTop = 0;
      for (const node of parse(String(html), this.ownerDocument)) this.appendChild(node);
    }
    appendChild(node) {
      if (!node) return node;
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      node._detached = false;
      this.childNodes.push(node);
      if (node.nodeType === 1 && node.id) byId.set(node.id, node);
      return node;
    }
    insertBefore(node, ref) {
      const idx = ref ? this.childNodes.indexOf(ref) : -1;
      if (idx < 0) return this.appendChild(node);
      node.parentNode = this; node._detached = false;
      this.childNodes.splice(idx, 0, node);
      if (node.nodeType === 1 && node.id) byId.set(node.id, node);
      return node;
    }
    removeChild(node) {
      const idx = this.childNodes.indexOf(node);
      if (idx < 0) return node;
      this.childNodes.splice(idx, 1);
      node._detached = true;
      node.parentNode = null;
      if (node.nodeType === 1 && node.id && byId.get(node.id) === node) byId.delete(node.id);
      if (this.ownerDocument.activeElement === node) this.ownerDocument.activeElement = this.ownerDocument.body;
      return node;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    replaceWith(...nodes) {
      const parent = this.parentNode;
      if (!parent) return;
      const list = nodes.flat().filter(Boolean);
      const idx = parent.childNodes.indexOf(this);
      parent.childNodes.splice(idx, 1, ...list);
      list.forEach((n) => { n.parentNode = parent; n._detached = false; if (n.nodeType === 1 && n.id) byId.set(n.id, n); });
      this.parentNode = null; this._detached = true;
      if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
    }
    insertAdjacentHTML(position, html) {
      const nodes = parse(String(html), this.ownerDocument);
      if (position === 'beforeend') { for (const n of nodes) this.appendChild(n); return; }
      throw new Error('insertAdjacentHTML: ' + position);
    }
    addEventListener(type, fn) {
      const key = String(type);
      if (!this._listeners.has(key)) this._listeners.set(key, new Set());
      this._listeners.get(key).add(fn);
    }
    removeEventListener(type, fn) { this._listeners.get(String(type))?.delete(fn); }
    click() {
      const event = { type: 'click', target: this, currentTarget: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      let node = this;
      while (node && node.nodeType === 1) {
        const handlers = node._listeners && node._listeners.get('click');
        if (handlers) for (const fn of Array.from(handlers)) fn.call(node, event);
        node = node.parentNode;
      }
    }
    contains(other) { let n = other; while (n) { if (n === this) return true; n = n.parentNode; } return false; }
    closest(selector) { let n = this; while (n && n.nodeType === 1) { if (matchesSelectorList(n, selector)) return n; n = n.parentNode; } return null; }
    matches(selector) { return matchesSelectorList(this, selector); }
    querySelector(selector) { return queryAll(this, selector, true); }
    querySelectorAll(selector) { return queryAll(this, selector, false); }
    focus() { this.ownerDocument.activeElement = this; }
    blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
    get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === this.ownerDocument.documentElement; }
    get isContentEditable() { return false; }
    getClientRects() { return this.isConnected ? [this.getBoundingClientRect()] : []; }
    getBoundingClientRect() { return rectFor(this); }
    scrollIntoView() {}
  }

  const ElementProto = Element.prototype;

  function serialize(el) {
    const attrs = [];
    for (const [k, v] of el._attrs) attrs.push(v === '' ? ' ' + k : ' ' + k + '="' + v + '"');
    const tag = el.tagName.toLowerCase();
    const children = el.childNodes.map((n) => (n.nodeType === 3 ? n.nodeValue : serialize(n))).join('');
    return '<' + tag + attrs.join('') + '>' + children + '</' + tag + '>';
  }

  function decode(text) {
    return String(text)
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/&#0*39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  }

  // Разбор HTML в узлы. Поддерживает одиночные теги (input/br), атрибуты в
  // кавычках и без, текст. Комментарии пропускаются.
  function parse(html, doc) {
    const out = [];
    const stack = [{ children: out }];
    let i = 0;
    const top = () => stack[stack.length - 1];
    const voidTags = new Set(['br', 'img', 'input', 'hr', 'meta', 'link']);
    while (i < html.length) {
      if (html.startsWith('<!--', i)) { const end = html.indexOf('-->', i + 4); i = end < 0 ? html.length : end + 3; continue; }
      const lt = html.indexOf('<', i);
      if (lt < 0) { pushText(top(), html.slice(i)); break; }
      if (lt > i) pushText(top(), html.slice(i, lt));
      const close = html.indexOf('>', lt + 1);
      if (close < 0) { pushText(top(), html.slice(lt)); break; }
      const raw = html.slice(lt + 1, close);
      i = close + 1;
      if (raw.startsWith('/')) {
        const name = raw.slice(1).trim().toLowerCase();
        for (let d = stack.length - 1; d > 0; d--) {
          if (stack[d].tag === name) { stack.length = d; break; }
        }
        continue;
      }
      const selfClosing = /\/$/.test(raw.trim());
      const body = selfClosing ? raw.trim().slice(0, -1) : raw;
      const nameMatch = /^([a-zA-Z][\w:-]*)/.exec(body);
      if (!nameMatch) { pushText(top(), '<' + raw + '>'); continue; }
      const el = new Element(nameMatch[1], doc);
      const attrText = body.slice(nameMatch[0].length);
      const attrRe = /([\w:.-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>=]+)))?/g;
      let m;
      while ((m = attrRe.exec(attrText))) {
        const value = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : '';
        el._setAttr(m[1], decode(value));
      }
      top().children.push(el);
      const container = { tag: nameMatch[1].toLowerCase(), children: el.childNodes };
      el.parentNode = top().element || null;
      attachParent(el, top());
      if (!selfClosing && !voidTags.has(nameMatch[1].toLowerCase())) stack.push(container);
      voidTags.add('__none__');
    }
    linkParents(out, null);
    return out;

    function attachParent(child, frame) {
      // parentNode выставляется после сборки, здесь только запоминаем кадр.
      child.__frame = frame;
    }
    function linkParents(list, parent) {
      for (const node of list) {
        node.parentNode = parent;
        if (node.nodeType === 1) {
          linkParents(node.childNodes, node);
          if (node.id) byId.set(node.id, node);
        }
      }
    }
    function pushText(frame, text) {
      if (!text) return;
      const clean = decode(text);
      if (!clean.trim()) {
        // Пробелы между тегами в разметке не создают узлов, кроме значимых.
        if (!/\S/.test(clean)) return;
      }
      frame.children.push(new TextNode(clean, doc));
    }
  }

  // ===== Селекторы =====
  function splitTop(text, separator) {
    const out = [];
    let depthSquare = 0, depthParen = 0, start = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '[') depthSquare++;
      else if (ch === ']') depthSquare--;
      else if (ch === '(') depthParen++;
      else if (ch === ')') depthParen--;
      else if (depthSquare === 0 && depthParen === 0 && separator.test(ch)) { out.push(text.slice(start, i)); start = i + 1; }
    }
    out.push(text.slice(start));
    return out.map((s) => s.trim()).filter(Boolean);
  }

  function parseCompound(text) {
    const compound = { tag: '', id: '', classes: [], attrs: [], nots: [] };
    let rest = text.trim();
    for (;;) {
      let m;
      if ((m = /^#([\w-]+)/.exec(rest))) { compound.id = m[1]; rest = rest.slice(m[0].length); continue; }
      if ((m = /^\.([\w-]+)/.exec(rest))) { compound.classes.push(m[1]); rest = rest.slice(m[0].length); continue; }
      if ((m = /^\[([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(rest))) {
        const value = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : null;
        compound.attrs.push([m[1], value]); rest = rest.slice(m[0].length); continue;
      }
      if ((m = /^:not\(([^)]*)\)/.exec(rest))) { compound.nots.push(parseCompound(m[1])); rest = rest.slice(m[0].length); continue; }
      if ((m = /^([a-zA-Z][\w-]*)/.exec(rest))) { compound.tag = m[1].toUpperCase(); rest = rest.slice(m[0].length); continue; }
      if (!rest) break;
      rest = rest.slice(1);
    }
    return compound;
  }

  function matchCompound(el, compound) {
    if (el.nodeType !== 1) return false;
    if (compound.tag && el.tagName !== compound.tag) return false;
    if (compound.id && el.id !== compound.id) return false;
    for (const cls of compound.classes) if (!el._classes.has(cls)) return false;
    for (const [name, value] of compound.attrs) {
      if (!el._attrs.has(name)) return false;
      if (value !== null && el._attrs.get(name) !== value) return false;
    }
    for (const not of compound.nots) if (matchCompound(el, not)) return false;
    return true;
  }

  function matchChain(el, compounds) {
    let current = el;
    for (let c = compounds.length - 1; c >= 0; c--) {
      if (!current) return false;
      if (c === compounds.length - 1) {
        if (!matchCompound(current, compounds[c])) return false;
      } else {
        let ancestor = current.parentNode;
        while (ancestor && ancestor.nodeType === 1 && !matchCompound(ancestor, compounds[c])) ancestor = ancestor.parentNode;
        if (!ancestor || ancestor.nodeType !== 1) return false;
        current = ancestor;
      }
    }
    return true;
  }

  function matchesSelectorList(el, selector) {
    const groups = splitTop(String(selector), /,/);
    for (const group of groups) {
      const compounds = splitTop(group, /\s/).map(parseCompound);
      if (matchChain(el, compounds)) return true;
    }
    return false;
  }

  function descendants(root) {
    const out = [];
    (function walk(node) {
      for (const child of node.childNodes || []) {
        if (child.nodeType !== 1) continue;
        out.push(child);
        walk(child);
      }
    })(root);
    return out;
  }

  function queryAll(root, selector, single) {
    const list = descendants(root).filter((el) => matchesSelectorList(el, selector));
    return single ? list[0] || null : list;
  }

  const document = {
    activeElement: null,
    head: null,
    body: null,
    documentElement: null,
    getElementById: (id) => byId.get(String(id)) || null,
    querySelector: (sel) => (document.documentElement ? queryAll(document.documentElement, sel, true) : null),
    querySelectorAll: (sel) => (document.documentElement ? queryAll(document.documentElement, sel, false) : []),
    createElement: (tag) => new Element(tag, document),
    createTextNode: (text) => new TextNode(text, document),
    addEventListener() {},
    removeEventListener() {},
    elementFromPoint(x, y) {
      // Берём последний (верхний) подключённый узел с привязкой, чей
      // прямоугольник содержит точку: клетки не пересекаются.
      for (let i = all.length - 1; i >= 0; i--) {
        const el = all[i];
        if (el.nodeType !== 1 || !el.isConnected || !focusKey(el)) continue;
        const r = el.getBoundingClientRect();
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return el;
      }
      return null;
    }
  };

  document.documentElement = new Element('html', document);
  document.head = new Element('head', document);
  document.body = new Element('body', document);
  all.length = 0;
  all.push(document.documentElement);
  document.documentElement.appendChild(document.head);
  document.documentElement.appendChild(document.body);
  document.activeElement = document.body;

  const styleOf = new Map();
  function getComputedStyle(el) {
    if (el && el.nodeType === 1) {
      if (el.hidden || (el.style && el.style.display === 'none')) return { display: 'none', visibility: 'hidden', opacity: '0', zIndex: '' };
      return { display: 'block', visibility: 'visible', opacity: '1', zIndex: '' };
    }
    return { display: 'none', visibility: 'hidden', opacity: '0', zIndex: '' };
  }

  return { Element, TextNode, document, getComputedStyle, parse, innerWidth: 1400, innerHeight: 900 };
}

// ===== Стенд: продуктовые срезы на мини-макете =====
// Подмены (названы явно): шапка линии, отрисовка линии и аналитика считаются
// вызовами; сеть, confirm, кэш и права — заглушки. Всё, что относится к
// «Сводке» — renderReport, getLogs, конвейер ответа, слушатель снимка, Лист и
// журнал — исполняется настоящим кодом продуктовых файлов.
const directionSrc = read('../features/direction-ui.js');
const materialRulesSrc = read('../../tabel-v2/material-rules.js');

const SHIFT = {
  id: 's1', shiftId: 's1', objectId: 'o1', objectName: 'Объект «Пушкин»', startDate: '2026-12-16'
};
// Даты согласованы: серверный снимок 16.12.2026 09:15 +0300
// (server/src/report-store.mjs:21–29). Старое время из фикстуры BASE
// (1765900000000 = 2025-12-16 18:46:40 +0300) тоже допустимо, но в правке
// материала участвует только одна и та же отметка на всех шагах.
const T_EDIT = 1797401700000; // 16.12.2026 09:15 +0300
const T_PREV = 1765900000000; // 2025-12-16 18:46:40 +0300

const trip = (over) => Object.assign({
  id: 'L1', shiftId: 's1', truckId: 't1', truckName: 'Самосвал А123ВС77',
  volume: 12, timestamp: T_EDIT, timeStr: '09:15', isGAI: false,
  createdBy: 'Иван', createdByEmail: 'ivan@example.invalid', comment: '',
  destination: { mode: 'default' }, material: ''
}, over || {});

const flush = () => new Promise((resolve) => setImmediate(resolve));

// Скалярное описание фокуса: сравнение DOM-объектов через assert.equal при
// провале пыталось бы напечатать циклический узел и роняло процесс по памяти.
function activeInfo(document) {
  const active = document.activeElement;
  if (!active) return 'null';
  const data = active.dataset || {};
  const parts = [String(active.tagName || '?')];
  if (active.id) parts.push('#' + active.id);
  if (data.logId) parts.push('log=' + data.logId);
  if (data.logAction) parts.push('action=' + data.logAction);
  if (active === document.body) parts.push('(body)');
  return parts.join(' ');
}

const SHELL = [
  '<div id="bottomNav"><button id="nav-line" class="nav-btn">🚚</button><button id="nav-report" class="nav-btn">📄</button></div>',
  '<div id="tab-line" class="tab-content"></div>',
  '<div id="tab-report" class="tab-content active">',
  '  <div id="restoredShiftsContainer" hidden></div>',
  '  <div id="paperReportWrapper" style="display:block">',
  '    <div id="paperReportContainer" class="paper-report-container">',
  '      <div class="paper-header">',
  '        <div class="paper-object-name" id="paperObjectName"></div>',
  '        <div id="paperDateTitle"></div>',
  '        <div class="paper-total-info"><span id="paperTotalVolume"></span></div>',
  '      </div>',
  '      <table class="paper-table"><thead><tr id="matrixTableHeadRow"></tr></thead><tbody id="matrixTableBody"></tbody></table>',
  '    </div>',
  '  </div>',
  '  <div id="gaiReportWrapper" style="display:none">',
  '    <div id="gaiObjectName"></div><div id="gaiDateTitle"></div><div id="gaiTotalTrips"></div>',
  '    <table class="paper-table"><thead><tr id="gaiTableHeadRow"></tr></thead><tbody id="gaiTableBody"></tbody></table>',
  '  </div>',
  '  <div id="logsContainer"></div>',
  '  <button id="toggleReportBtn" type="button"></button>',
  '</div>',
  '<div id="editLogModal" class="modal"><div class="modal-body">',
  '  <div id="editLogTruckInfo"></div>',
  '  <input id="editLogVolume"><input id="editLogTime"><textarea id="editLogComment"></textarea>',
  '  <button id="editLogSave" type="button">Сохранить</button>',
  '</div></div>'
].join('\n');

function makeEnv(options) {
  const opt = options || {};
  const snapshotLogs = opt.snapshotLogs || [];
  const foreignLogs = opt.foreignLogs || [];
  const pending = opt.pending || [];
  const restored = opt.restored || [];
  const reportVisible = opt.reportVisible !== false;
  const tabAccess = opt.tabAccess !== false;
  const permissions = opt.permissions || {};

  const dom = createDom();
  const document = dom.document;
  document.body.innerHTML = SHELL;
  if (!reportVisible) {
    document.getElementById('tab-report').classList.remove('active');
    document.getElementById('tab-line').classList.add('active');
  }
  const el = (id) => document.getElementById(id);

  const counts = {
    journal: 0, header: 0, line: 0, analytics: 0, adopt: 0, reads: 0,
    toast: [], errors: [], notices: [], focusCalls: 0, focusReturned: 0
  };
  let journalDraws = 0;
  const logsContainer = el('logsContainer');
  const innerHtml = Object.getOwnPropertyDescriptor(dom.Element.prototype, 'innerHTML');
  Object.defineProperty(logsContainer, 'innerHTML', {
    configurable: true,
    get() { return innerHtml.get.call(this); },
    set(value) { journalDraws += 1; innerHtml.set.call(this, value); }
  });

  let confirmAnswer = opt.confirm !== false;
  let activeShiftId = 's1';
  const commands = [];

  const state = {
    shift: Object.assign({}, SHIFT),
    trucks: [
      { id: 't1', brand: 'Самосвал', number: 'А123ВС77', defaultVol: 12 },
      { id: 't2', brand: 'Самосвал', number: 'В777АА77', defaultVol: 12 }
    ],
    truckStatus: { t1: { id: 't1', onLine: true }, t2: { id: 't2', onLine: true } },
    logs: (opt.logs || [trip()]).map((l) => Object.assign({}, l)),
    restoredShifts: restored,
    archive: [], trash: [], audit: [], lineAudit: [],
    objects: [{ id: 'o1', name: 'Объект «Пушкин»' }]
  };

  // Содержимое снимка активной смены меняется по ходу теста (до операции и
  // после), поэтому держим его отдельно от contexts: срез меняет
  // setSnapshotLogs, а проекция читает актуальный.
  const snapshotHolder = { logs: snapshotLogs };
  const contexts = {
    s1: {
      shiftId: 's1', shift: Object.assign({}, SHIFT),
      snapshot: { get logs() { return snapshotHolder.logs; },
        statuses: [{ id: 't1', onLine: true }, { id: 't2', onLine: true }] }
    },
    s2: {
      shiftId: 's2', shift: Object.assign({}, SHIFT, { id: 's2', shiftId: 's2' }),
      snapshot: { logs: foreignLogs, statuses: [] }
    }
  };
  // Проекция читает активную смену в момент вызова: имя активной меняется
  // (setActive), поэтому функция собирается внутри project().
  const project = (legacy) => makeProjection(contexts, activeShiftId,
    (value) => structuredClone(value),
    (shift, id) => Object.assign({}, shift, { id, shiftId: id }))(legacy);

  const handlers = {};
  const ctx = {
    console: { log() {}, warn() {}, error() {}, info() {} },
    JSON, Promise, Set, Map, Object, Array, String, Number, Math, Date, RegExp,
    Error, TypeError, isNaN, parseFloat, structuredClone,
    state, settings: { cycleMinutes: 15 }, showGAITable: false,
    document,
    getComputedStyle: dom.getComputedStyle,
    innerWidth: dom.innerWidth, innerHeight: dom.innerHeight,
    hasTabAccess: () => tabAccess,
    hasPermission: (name) => permissions[name] !== false,
    getActiveLineIds: () => Object.keys(state.truckStatus)
      .filter((id) => state.truckStatus[id] && state.truckStatus[id].onLine === true),
    findTruck: (id) => (state.trucks || []).find((t) => t.id === id) || null,
    objectTitle: (id, name) => name || '—',
    truckName: (id) => {
      const truck = (state.trucks || []).find((t) => t.id === id);
      return truck ? 'Самосвал ' + truck.number : 'Машина';
    },
    truckLabelHtml: (id, name) => '<b>' + String(name || id) + '</b>',
    escapeHtml: (value) => String(value == null ? '' : value)
      .replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
    renderRussianPlate: (text) => '<span class="plate">' + text + '</span>',
    resolveUserDisplayName: (email, name) => name || '',
    offlinePendingOps: () => { counts.reads += 1; return pending; },
    offlineAdoptShiftProjection: () => { counts.adopt += 1; },
    renderHeaderStats: () => { counts.header += 1; },
    scheduleRenderLine: () => { counts.line += 1; },
    renderLine: () => { counts.line += 1; },
    renderAnalytics: () => { counts.analytics += 1; },
    showToastEl: (message) => { counts.toast.push(String(message)); },
    showError: (message) => { counts.errors.push(String(message)); },
    appNotice: (message) => { counts.notices.push(String(message)); },
    appConfirm: async () => confirmAnswer,
    requireEdit: () => true,
    isNasRuntime: () => true,
    deleteTripVersion: (log) => JSON.stringify([log.id, log.volume, log.timeStr, log.timestamp, log.comment]),
    deleteTripConfirmText: () => 'Удалить рейс?',
    deleteTripChangedMessage: () => null,
    saveCache: () => {},
    tf: (work) => work,
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { onLine: true },
    location: { pathname: '/' },
    ensureShiftUi: () => ({
      selector: { refreshBadges() {}, activeShiftId: () => activeShiftId },
      bridge: { store: { projectActiveContextToLegacyState: (legacy) => project(legacy) } }
    }),
    __wtRenderDetachedTrips: () => {},
    nasReportAction: (type, log, data) => new Promise((resolve, reject) => {
      commands.push({ type, log, data, resolve, reject });
    })
  };
  ctx.window = ctx;
  ctx.__handlers = handlers;
  ctx.addEventListener = (type, fn) => {
    if (!handlers[type]) handlers[type] = [];
    handlers[type].push(fn);
  };
  ctx.removeEventListener = (type, fn) => {
    const list = handlers[type];
    if (list) handlers[type] = list.filter((item) => item !== fn);
  };

  vm.createContext(ctx);
  vm.runInContext(materialRulesSrc, ctx, { filename: 'tabel-v2/material-rules.js' });
  vm.runInContext(getLogsSrc, ctx, { filename: 'getLogs.js' });
  vm.runInContext(focusSrc, ctx, { filename: '__wtFocusReturn.js' });
  const realFocusReturn = ctx.__wtFocusReturn;
  ctx.__wtFocusReturn = function (opener, fallback) {
    counts.focusCalls += 1;
    const result = realFocusReturn.apply(this, arguments);
    if (result) counts.focusReturned += 1;
    return result;
  };
  vm.runInContext(reportsSrc, ctx, { filename: '09-reports.js' });
  const coreRenderReport = ctx.renderReport;
  ctx.renderReport = function () {
    counts.journal += 1;
    return coreRenderReport.apply(this, arguments);
  };
  vm.runInContext(forceSrc, ctx, { filename: 'forceRenderAll.js' });
  // Резервная реализация удаления живёт в core/09-reports.js. На стенде с
  // coreDelete переопределение features/fix-log-delete.js не загружаем —
  // проверяем именно резервную.
  if (opt.coreDelete !== true) {
    vm.runInContext(deleteSrc, ctx, { filename: 'deleteLog.js' });
  }
  // Оформление Листа и журнала (материал и направление) — настоящий модуль.
  vm.runInContext(directionSrc, ctx, { filename: 'features/direction-ui.js' });
  vm.runInContext(listenerSrc, ctx, { filename: 'shift-snapshot-listener.js' });
  if (streamMarkerAtLoadSrc) {
    vm.runInContext(streamMarkerAtLoadSrc, ctx, { filename: 'shift-snapshot-stream-marker.js' });
  }

  const dispatch = (detail) => {
    const list = handlers['samosval-working-test-shift-snapshot'] || [];
    assert.ok(list.length > 0, 'слушатель снимка зарегистрирован');
    for (const fn of list) fn({ detail });
  };
  const snapshot = (over) => dispatch(Object.assign(
    { applied: true, visible: true, shiftId: 's1', generation: 1, revision: 2 }, over || {}));
  const answer = async (receipt) => {
    const command = commands.shift();
    assert.ok(command, 'команда была отправлена');
    if (receipt instanceof Error) command.reject(receipt);
    else command.resolve(receipt);
    await flush();
    await flush();
  };
  const confirmation = (id, type) => ({
    outcome: 'confirmed', operationId: 'op-1', type,
    result: { id: String(id), revision: 7, replayed: false }
  });
  const html = () => logsContainer.innerHTML;
  // Видимые поля, по которым решается «что показано»: объём, рейсы, кнопки,
  // направление, материал. Служебные поля серверного снимка (workspaceId,
  // logId) в сравнение не входят.
  const view = () => ({
    volume: el('paperTotalVolume').textContent,
    empty: html().includes('Нет рейсов'),
    deleteButtons: (html().match(/data-log-action="delete"/g) || []).length,
    editButtons: (html().match(/data-log-action="edit"/g) || []).length,
    journal: html(),
    sheet: el('paperReportContainer').innerHTML,
    restored: el('restoredShiftsContainer').innerHTML
  });
  const editButton = (id) => logsContainer.querySelector('[data-log-id="' + id + '"][data-log-action="edit"]');
  const deleteButton = (id) => logsContainer.querySelector('[data-log-id="' + id + '"][data-log-action="delete"]');
  const openEdit = (id) => {
    const button = editButton(id);
    assert.ok(button, 'кнопка правки рейса ' + id + ' есть в журнале');
    button.focus();
    ctx.openEditLog(id);
    assert.ok(el('editLogModal').classList.contains('open'), 'окно правки открыто');
    return button;
  };

  return {
    ctx, state, counts, document, el, view, html, dispatch, snapshot, answer,
    confirmation, editButton, deleteButton, openEdit, commands,
    draws: () => journalDraws,
    setActive: (id) => { activeShiftId = id; },
    setConfirm: (value) => { confirmAnswer = value !== false; },
    setSnapshotLogs: (list) => { snapshotHolder.logs = list; }
  };
}

// ===== Положительные контроли стенда =====
// Без них падение дефектных проверок нельзя отличить от поломки обвязки.

test('контроль: первый показ Сводки рисует журнал и итог', () => {
  const env = makeEnv();
  assert.equal(env.draws(), 0, 'до первого показа ничего не нарисовано');
  env.ctx.renderReport();
  assert.equal(env.draws(), 1, 'первый показ — одна отрисовка журнала');
  assert.equal(env.view().volume, '12 м³');
  assert.equal(env.view().deleteButtons, 1);
  assert.ok(env.view().journal.includes('+12 м³'), 'рейс виден');
});

test('контроль: настоящий __wtFocusReturn ставит фокус на выбранную цель', () => {
  const env = makeEnv();
  env.ctx.renderReport();
  const target = env.el('nav-report');
  env.document.activeElement = env.document.body;
  // Инициатор — body (не годится как цель): берётся запасная кнопка.
  assert.equal(env.ctx.__wtFocusReturn(env.document.body, () => target), true,
    'возврат фокуса выполнен');
  assert.ok(env.document.activeElement === target,
    'document.activeElement — фактическая цель, а не возвращённое значение; сейчас: '
    + activeInfo(env.document));
});

test('контроль: идентичный снимок не меняет показанное', () => {
  const env = makeEnv({ snapshotLogs: [trip()] });
  env.ctx.renderReport();
  const before = env.view();
  const draws = env.draws();
  env.snapshot();
  assert.equal(env.draws(), draws);
  assert.equal(env.view().journal, before.journal);
  assert.equal(env.view().volume, before.volume);
});

// ===== Удаление рейса =====

test('удаление, ответ раньше снимка: одно обновление Сводки и её Листа', async () => {
  const env = makeEnv({ snapshotLogs: [trip()] });
  env.ctx.renderReport();
  const start = env.draws();
  // Поток снимков доступен: до команды обычный опрос уже доставил снимок,
  // совпадающий с показанным. Только после этого ответ решает содержимое.
  env.snapshot();
  assert.equal(env.draws() - start, 0, 'идентичный снимок не рисует');
  env.setSnapshotLogs([]); // результат удаления принесёт пустой журнал
  const opener = env.deleteButton('L1');
  assert.ok(opener, 'кнопка удаления есть');
  opener.focus();
  const pending = env.ctx.deleteLog('L1');
  await flush();
  await env.answer(env.confirmation('L1', 'report.delete'));
  // Квитанция без нового содержимого: показывать нечего.
  assert.equal(env.draws() - start, 0, 'ответ без изменения не перерисовывает Сводку');
  assert.equal(env.view().volume, '12 м³', 'до снимка показано прежнее состояние');
  env.snapshot();
  assert.equal(env.draws() - start, 1,
    'на действие — ровно один проход обновления Сводки, первый показ не считается');
  assert.equal(env.view().volume, '0 м³', 'итог по результату операции');
  assert.equal(env.view().deleteButtons, 0, 'кнопок удалённого рейса нет');
  assert.equal(env.view().empty, true, 'вместо строки — «Нет рейсов»');
  assert.equal(env.state.logs.length, 0, 'снимок убрал рейс из данных');
});

test('удаление, снимок раньше ответа: тот же один проход', async () => {
  const env = makeEnv({ snapshotLogs: [] });
  env.ctx.renderReport();
  const start = env.draws();
  env.deleteButton('L1').focus();
  const pending = env.ctx.deleteLog('L1');
  await flush();
  env.snapshot();
  assert.equal(env.draws() - start, 1, 'снимок дал единственный проход');
  assert.equal(env.view().volume, '0 м³');
  await env.answer(env.confirmation('L1', 'report.delete'));
  assert.equal(env.draws() - start, 1, 'завершение команды не добавляет отрисовку');
  assert.equal(env.view().volume, '0 м³', 'результат не откатывается');
  assert.equal(env.view().empty, true);
});

test('удаление последнего рейса: 0 м³, кнопок нет, «Нет рейсов»', async () => {
  const env = makeEnv({ logs: [trip({ volume: 0, isGAI: false, timeStr: '09:15' })], snapshotLogs: [] });
  env.ctx.renderReport();
  const start = env.draws();
  assert.equal(env.view().deleteButtons, 1);
  env.deleteButton('L1').focus();
  env.ctx.deleteLog('L1');
  await flush();
  env.snapshot();
  await env.answer(env.confirmation('L1', 'report.delete'));
  assert.equal(env.draws() - start, 1, 'один проход на результат');
  assert.equal(env.view().volume, '0 м³');
  assert.equal(env.view().deleteButtons, 0);
  assert.equal(env.view().editButtons, 0);
  assert.equal(env.view().empty, true);
});

// ===== Правка рейса =====

test('правка объёма, ответ раньше снимка: одно обновление', async () => {
  const env = makeEnv({ snapshotLogs: [trip()] });
  env.ctx.renderReport();
  const start = env.draws();
  // Поток снимков доступен: обычный опрос уже доставил снимок, совпадающий с
  // показанным. Дальше правку принесёт следующий снимок.
  env.snapshot();
  assert.equal(env.draws() - start, 0, 'идентичный снимок не рисует');
  env.setSnapshotLogs([trip({ volume: 15, timeStr: '09:45' })]);
  env.openEdit('L1');
  env.el('editLogVolume').value = '15';
  env.el('editLogTime').value = '09:45';
  env.el('editLogComment').value = 'без изменений';
  const pending = env.ctx.saveLogEdit();
  await flush();
  await env.answer(env.confirmation('L1', 'report.update'));
  assert.equal(env.draws() - start, 0, 'ответ без нового содержимого не рисует');
  assert.equal(env.view().volume, '12 м³', 'до снимка данные прежние');
  env.snapshot();
  assert.equal(env.draws() - start, 1, 'один проход на результат');
  assert.equal(env.view().volume, '15 м³');
  assert.ok(env.view().journal.includes('+15 м³'), 'новый объём виден в журнале');
});

test('правка объёма, снимок раньше ответа: тот же результат', async () => {
  const env = makeEnv({ snapshotLogs: [trip({ volume: 15, timeStr: '09:45' })] });
  env.ctx.renderReport();
  const start = env.draws();
  env.openEdit('L1');
  env.el('editLogSave').focus(); // водитель нажал «Сохранить» в окне
  env.el('editLogVolume').value = '15';
  env.el('editLogTime').value = '09:45';
  env.el('editLogComment').value = '';
  const pending = env.ctx.saveLogEdit();
  await flush();
  env.snapshot();
  assert.equal(env.draws() - start, 1, 'снимок дал единственный проход');
  assert.equal(env.view().volume, '15 м³');
  await env.answer(env.confirmation('L1', 'report.update'));
  assert.equal(env.draws() - start, 1, 'ответ не добавляет отрисовку');
  assert.equal(env.view().volume, '15 м³', 'команда не откатывает правку');
  assert.ok(env.view().journal.includes('+15 м³'));
});

test('правка только материала при равных ревизиях видна на живом Листе', () => {
  // id, timestamp, timeStr, объём и комментарий не меняются; ревизии равны —
  // содержимое решает, а не прирост номера.
  const env = makeEnv({ snapshotLogs: [trip({ material: 'Обочина' })] });
  env.ctx.renderReport();
  const start = env.draws();
  assert.ok(!env.view().sheet.includes('Обочина'), 'до снимка материал прежний');
  env.snapshot({ revision: 2 });
  assert.equal(env.draws() - start, 1, 'изменение только материала перерисовывает Лист один раз');
  assert.ok(env.view().sheet.includes('Обочина'), 'новый материал напечатан на живом Листе');
  assert.equal(env.view().volume, '12 м³', 'объём не изменился');
  env.snapshot({ revision: 2 });
  assert.equal(env.draws() - start, 1, 'повтор того же материала не рисует снова');
});

test('правка только направления видна в журнале и на Листе', () => {
  const env = makeEnv({ snapshotLogs: [trip({ destination: { mode: 'local' } })] });
  env.ctx.renderReport();
  const start = env.draws();
  assert.ok(!/→\s*по месту/.test(env.view().journal), 'до снимка направления «по месту» нет');
  env.snapshot();
  assert.equal(env.draws() - start, 1, 'изменение только направления — один проход');
  assert.ok(/по месту/i.test(env.view().journal), 'журнал показывает «по месту»');
  assert.ok(/по месту/i.test(env.view().sheet),
    'Лист показывает направление «по месту»: ' + env.view().sheet.slice(0, 600));
});

// ===== Содержимое после операции =====

test('удаление одного рейса сохраняет другие, ожидающие и восстановленные', () => {
  const pending = [{ id: 'op1', type: 'load', shiftId: 's1', truckId: 't1', volume: 8,
    createdAt: 1765900300000, actor: 'Пётр', email: 'p@example.invalid' }];
  const restored = [{ shift: { id: 'r1', objectId: 'o1', objectName: 'Объект «Пушкин»', startDate: '2026-12-15' },
    logs: [trip({ id: 'rL1', shiftId: 'r1', volume: 9 })] }];
  const env = makeEnv({ logs: [trip(), trip({ id: 'L2', volume: 7, timeStr: '10:40', timestamp: T_EDIT + 5000 })],
    snapshotLogs: [trip({ id: 'L2', volume: 7, timeStr: '10:40', timestamp: T_EDIT + 5000 })], pending, restored });
  env.ctx.renderReport();
  assert.equal(env.view().volume, '27 м³', '12 + 7 + 8 показываются вместе');
  env.snapshot();
  const view = env.view();
  assert.equal(view.volume, '15 м³', '7 + 8: удалён только один рейс');
  assert.ok(view.journal.includes('+7 м³'), 'оставшийся рейс на месте');
  assert.ok(view.journal.includes('+8 м³'), 'ожидающая погрузка не выброшена');
  assert.ok(view.journal.includes('+9 м³'), 'рейс восстановленной смены виден в журнале');
  assert.ok(view.restored.includes('Объём: <b>9 м³</b>'), 'сводка восстановленной смены пересобрана');
  assert.ok(view.restored.includes('Рейсов: <b>1</b>'));
  assert.ok(!view.sheet.includes('27 м³'), 'архив не прибавлен к активной смене');
  assert.equal(env.state.restoredShifts[0].logs.length, 1, 'рейс архива не потерян');
  assert.equal(env.state.restoredShifts[0].logs[0].id, 'rL1');
});

test('постороннее изменение без команды перерисовывает Сводку', () => {
  // Рейс добавил другой телефон: локальной команды нет.
  const env = makeEnv({ logs: [trip()], snapshotLogs: [trip(), trip({ id: 'L2', volume: 6, timeStr: '09:40', timestamp: T_EDIT + 60000 })] });
  env.ctx.renderReport();
  const start = env.draws();
  env.snapshot();
  assert.equal(env.draws() - start, 1, 'постороннее добавление видно');
  assert.equal(env.view().volume, '18 м³');
  assert.equal(env.view().deleteButtons, 2);
});

// ===== Не применять чужое и позднее =====

test('неприменённый и чужой снимок не трогают Сводку', () => {
  const env = makeEnv({ snapshotLogs: [], foreignLogs: [trip({ id: 'F1', shiftId: 's2', volume: 5 })] });
  env.ctx.renderReport();
  const start = env.draws();
  env.snapshot({ applied: false, visible: false });
  assert.equal(env.draws(), start, 'applied:false не перерисовывает');
  env.snapshot({ shiftId: 's2' });
  assert.equal(env.draws(), start, 'снимок другой смены не перерисовывает');
  assert.equal(env.state.shift.id, 's1');
  assert.equal(env.view().volume, '12 м³');
});

test('поздний ответ после смены смены не переносится на новую', async () => {
  const env = makeEnv({ snapshotLogs: [], foreignLogs: [trip({ id: 'F1', shiftId: 's2', truckId: 't2', volume: 5 })] });
  env.ctx.renderReport();
  env.deleteButton('L1').focus();
  const pending = env.ctx.deleteLog('L1');
  await flush();
  env.snapshot(); // результат удаления в своей смене
  env.setActive('s2');
  env.snapshot({ shiftId: 's2' });
  assert.equal(env.state.shift.id, 's2', 'выбрана другая смена');
  assert.equal(env.view().volume, '5 м³', 'показана новая смена');
  const start = env.draws();
  await env.answer(env.confirmation('L1', 'report.delete'));
  assert.equal(env.draws(), start, 'поздний ответ не перерисовывает чужую смену');
  assert.equal(env.view().volume, '5 м³', 'показанное не подменено');
  assert.ok(!env.view().journal.includes('L1'), 'рейс прежней смены не подмешан');
});

// ===== Отмена и отказ =====

test('отмена окна «Войти в смену?»: ни обновления, ни ложного успеха', async () => {
  const env = makeEnv({ snapshotLogs: [] });
  env.ctx.renderReport();
  const start = env.draws();
  env.deleteButton('L1').focus();
  const pending = env.ctx.deleteLog('L1');
  await flush();
  await env.answer({ outcome: 'cancelled' });
  assert.equal(env.draws(), start, 'отмена не перерисовывает Сводку');
  assert.equal(env.counts.toast.length, 0, 'сообщения об успехе нет');
  assert.equal(env.counts.errors.length, 0, 'ошибки тоже нет');
  assert.equal(env.view().volume, '12 м³');
});

test('отказ сервера: ошибка без обновления и без успеха', async () => {
  const env = makeEnv({ snapshotLogs: [] });
  env.ctx.renderReport();
  const start = env.draws();
  env.deleteButton('L1').focus();
  const pending = env.ctx.deleteLog('L1');
  await flush();
  await env.answer(new Error('нет связи'));
  assert.equal(env.draws(), start, 'отказ не перерисовывает Сводку');
  assert.deepEqual(env.counts.errors, ['нет связи']);
  assert.equal(env.counts.toast.length, 0);
  assert.equal(env.view().volume, '12 м³');
});

test('отмена правки: окно остаётся, Сводка не меняется', async () => {
  const env = makeEnv({ snapshotLogs: [trip({ volume: 15 })] });
  env.ctx.renderReport();
  const start = env.draws();
  env.openEdit('L1');
  env.el('editLogVolume').value = '15';
  env.el('editLogTime').value = '09:15';
  const pending = env.ctx.saveLogEdit();
  await flush();
  await env.answer({ outcome: 'cancelled' });
  assert.equal(env.draws(), start);
  assert.equal(env.view().volume, '12 м³');
  assert.equal(env.counts.toast.length, 0);
  assert.equal(env.el('editLogModal').classList.contains('open'), true,
    'черновик не закрыт: человек продолжит');
});

// ===== Скрытая вкладка, отсутствие доступа, лишние чтения =====

test('скрытая вкладка: обновления нет и офлайн-журнал не читается', () => {
  const env = makeEnv({ snapshotLogs: [] });
  env.ctx.renderReport();
  env.document.getElementById('tab-report').classList.remove('active');
  env.document.getElementById('tab-line').classList.add('active');
  const start = env.draws();
  const reads = env.counts.reads;
  env.snapshot();
  assert.equal(env.draws(), start, 'скрытая вкладка не перерисовывается');
  assert.equal(env.counts.reads - reads, 0, 'лишних чтений офлайн-журнала нет');
  assert.equal(env.view().volume, '12 м³', 'показанное не изменилось');
});

test('нет доступа к вкладке: обновления нет и журнал не читается', () => {
  const env = makeEnv({ snapshotLogs: [], tabAccess: false });
  const start = env.draws();
  const reads = env.counts.reads;
  env.snapshot();
  assert.equal(env.draws(), start);
  assert.equal(env.counts.reads - reads, 0, 'без доступа журнал не читается');
});

test('идентичный опрос: одно чтение журнала и ни одной отрисовки', () => {
  const env = makeEnv({ snapshotLogs: [trip()] });
  env.ctx.renderReport();
  env.snapshot(); // содержимое то же, что уже нарисовано
  const start = env.draws();
  const reads = env.counts.reads;
  env.snapshot({ revision: 3 });
  env.snapshot({ revision: 4 });
  assert.equal(env.draws(), start, 'повторный опрос не рисует');
  assert.equal(env.counts.reads - reads, 2,
    'по одному чтению на опрос (раньше читали до и после проекции)');
});

// ===== Фокус и прокрутка =====

test('удаление: фокус уходит на кнопку вкладки «Сводка»', async () => {
  const env = makeEnv({ snapshotLogs: [] });
  env.ctx.renderReport();
  const opener = env.deleteButton('L1');
  opener.focus();
  const pending = env.ctx.deleteLog('L1');
  await flush();
  await env.answer(env.confirmation('L1', 'report.delete'));
  env.snapshot();
  assert.ok(env.document.activeElement === env.el('nav-report'),
    'фокус на кнопке вкладки, а не на исчезнувшей строке; сейчас: '
    + activeInfo(env.document));
  assert.ok(env.counts.focusReturned >= 1, 'возврат фокуса действительно произошёл');
});

test('удаление: снимок раньше ответа — фокус тоже не теряется', async () => {
  const env = makeEnv({ snapshotLogs: [] });
  env.ctx.renderReport();
  env.deleteButton('L1').focus();
  const pending = env.ctx.deleteLog('L1');
  await flush();
  env.snapshot();
  await env.answer(env.confirmation('L1', 'report.delete'));
  assert.ok(env.document.activeElement === env.el('nav-report'),
    'фокус на кнопке вкладки; сейчас: ' + activeInfo(env.document));
});

test('правка: фокус возвращается на действие edit того же рейса', async () => {
  const env = makeEnv({ snapshotLogs: [trip({ volume: 15, timeStr: '09:45' })] });
  env.ctx.renderReport();
  env.openEdit('L1');
  env.el('editLogSave').focus();
  env.el('editLogVolume').value = '15';
  env.el('editLogTime').value = '09:45';
  const pending = env.ctx.saveLogEdit();
  await flush();
  env.snapshot();
  await env.answer(env.confirmation('L1', 'report.update'));
  const active = env.document.activeElement;
  assert.ok(active && active.dataset, 'фокус на узле, а не на body');
  assert.equal(active.dataset.logId, 'L1', 'тот же рейс');
  assert.equal(active.dataset.logAction, 'edit', 'действие правки, а не удаления');
});

test('правка: фокус на другом рейсе не подменяется', async () => {
  const logs = [trip(), trip({ id: 'L2', volume: 7, timeStr: '10:40', timestamp: T_EDIT + 5000 })];
  const env = makeEnv({ logs, snapshotLogs: [trip({ volume: 15 }), logs[1]] });
  env.ctx.renderReport();
  env.editButton('L2').focus();
  assert.equal(env.document.activeElement.dataset.logId, 'L2');
  env.snapshot();
  assert.equal(env.document.activeElement.dataset.logId, 'L2',
    'выбор человека остался на том же действии');
  assert.equal(env.document.activeElement.dataset.logAction, 'edit');
});

test('фоновая перерисовка не перехватывает фокус с другого раздела', () => {
  const env = makeEnv({ snapshotLogs: [trip({ volume: 20 })] });
  env.ctx.renderReport();
  const navLine = env.el('nav-line');
  navLine.focus();
  env.snapshot();
  assert.ok(env.document.activeElement === navLine,
    'фокус вне журнала не тронут; сейчас: ' + activeInfo(env.document));
  assert.equal(env.view().volume, '20 м³', 'при этом Сводка обновилась');
});

test('прокрутка журнала сохраняется при обновлении результатом', async () => {
  const env = makeEnv({ snapshotLogs: [trip({ volume: 15 })] });
  env.ctx.renderReport();
  const container = env.el('logsContainer');
  container.scrollTop = 137;
  env.openEdit('L1');
  env.el('editLogVolume').value = '15';
  env.el('editLogTime').value = '09:15';
  env.ctx.saveLogEdit();
  await flush();
  env.snapshot();
  assert.equal(container.scrollTop, 137, 'прокрутка не сброшена перерисовкой');
  assert.equal(env.view().volume, '15 м³');
});

// ===== Полная страница без потока снимков: стенд №17 (B2/B3) =====
// Полная страница грузит 19-navigation.js всегда, поэтому слушатель снимка
// зарегистрирован. Но потока снимков на стенде №17 нет: ответ на команду —
// {ok:true,result:{}} (квитанция без log и без изменений данных), снимок не
// приходит. Прежнее поведение (800b648f): ответ сам перерисовывает Сводку
// ровно один раз. Значит маркер потока обязан означать доступность потока, а
// не регистрацию слушателя. Прежняя проверка удаляла маркер вручную — это не
// B2/B3: она подменяла продукт стендом.
// Overlay 📄 Лист обновляется обёрткой window.renderReport (fix-log-delete.js),
// поэтому одна отрисовка Сводки = одно обновление overlay.

test('B2: полная регистрация слушателя, неизменные данные, ответ {ok:true,result:{}} — удаление обновляет Сводку один раз', async () => {
  const env = makeEnv({ snapshotLogs: [] });
  env.ctx.renderReport();
  const start = env.draws();
  const opener = env.deleteButton('L1');
  assert.ok(opener, 'кнопка удаления есть');
  opener.focus();
  const pending = env.ctx.deleteLog('L1');
  await flush();
  await env.answer({ ok: true, result: {} });
  assert.equal(env.draws() - start, 1, 'ответ обновляет Сводку один раз (на f0f0105f было 0)');
  assert.equal(env.ctx.__wtReportSnapshotStream, undefined, 'снимков не было — маркер потока не взведён');
  assert.equal(env.counts.toast.length, 1, 'сообщение об успехе одно');
  assert.equal(env.counts.line, 1, 'Линия перерисована ответом');
  assert.equal(env.counts.header, 1, 'шапка перерисована ответом');
  assert.equal(env.view().volume, '12 м³', 'данные стенда не изменились — показано прежнее');
});

test('B2, резервная реализация удаления (core/09-reports.js): тот же один проход', async () => {
  const env = makeEnv({ snapshotLogs: [], coreDelete: true });
  env.ctx.renderReport();
  const start = env.draws();
  env.deleteButton('L1').focus();
  const pending = env.ctx.deleteLog('L1');
  await flush();
  await env.answer({ ok: true, result: {} });
  assert.equal(env.draws() - start, 1, 'резервное удаление обновляет Сводку один раз');
  assert.equal(env.counts.line, 0, 'резервная реализация не зовёт forceRenderAll');
  assert.equal(env.counts.header, 0, 'и шапку тоже не трогает');
  assert.equal(env.view().volume, '12 м³');
});

test('B3: полная регистрация слушателя, неизменные данные, ответ {ok:true,result:{}} — правка обновляет Сводку один раз', async () => {
  const env = makeEnv({ snapshotLogs: [] });
  env.ctx.renderReport();
  const start = env.draws();
  env.openEdit('L1');
  env.el('editLogVolume').value = '15';
  env.el('editLogTime').value = '09:15';
  const pending = env.ctx.saveLogEdit();
  await flush();
  await env.answer({ ok: true, result: {} });
  assert.equal(env.draws() - start, 1, 'ответ обновляет Сводку один раз (на f0f0105f было 0)');
  assert.equal(env.counts.toast.length, 1, 'сообщение об успехе одно');
  assert.equal(env.counts.line, 0, 'правка не гоняет Линию');
  assert.equal(env.el('editLogModal').classList.contains('open'), false, 'окно правки закрыто');
  assert.equal(env.view().volume, '12 м³', 'данные стенда не изменились — показано прежнее');
});

test('контроль: маркер потока снимков взводит применённый снимок, а не регистрация слушателя', () => {
  const env = makeEnv({ snapshotLogs: [trip()] });
  assert.equal(env.ctx.__wtReportSnapshotStream, undefined,
    'регистрация слушателя не означает доступность потока снимков');
  env.snapshot({ applied: false, visible: false });
  assert.equal(env.ctx.__wtReportSnapshotStream, undefined, 'неприменённый снимок маркер не взводит');
  env.snapshot({ shiftId: 's2' });
  assert.equal(env.ctx.__wtReportSnapshotStream, undefined, 'снимок чужой смены маркер не взводит');
  env.ctx.renderReport();
  env.snapshot();
  assert.equal(env.ctx.__wtReportSnapshotStream, true,
    'применённый снимок активной смены взводит маркер потока');
});

// ===== Защита №17/№35 =====

test('сохранённые прежние гарантии: правка не рисует при отмене, удаление один раз', async () => {
  // №35/№17: путь ответа не должен рисовать при отмене и повторять отрисовку.
  const env = makeEnv({ snapshotLogs: [] });
  env.ctx.renderReport();
  const start = env.draws();
  env.openEdit('L1');
  env.el('editLogVolume').value = '15';
  env.el('editLogTime').value = '09:15';
  env.ctx.saveLogEdit();
  await flush();
  await env.answer({ outcome: 'cancelled' });
  assert.equal(env.draws(), start, 'отмена правки не рисует');
  assert.equal(env.counts.notices.length, 0);
});
