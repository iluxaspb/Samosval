// Живая раскладка вкладки «Чат»: поле ввода не должно уходить под нижние
// панели. Дефект выпуска 1.17.24 (02.12.2026): на телефоне 393×852 при двух
// открытых сменах полоса смен (fixed, z-index 60, ~53 px) накрывала поле ввода
// и кнопку «Отправить» — отправить сообщение с телефона было нельзя.
//
// Причина: на обычных вкладках место под полосу резервирует
// `body.shift-strip-open { padding-bottom: … }` (style-05.css), но «Чат» —
// `position: fixed`, и padding тела на него не действует. Высоту полосы пишет
// 43-shift-selector.js в `--shift-strip-h`.
//
// Тест стережёт договор: вкладка прижата к нижнему меню (56 px), а при открытой
// полосе смен поднимается на её фактическую высоту.
// Запуск: node --test working-test/source/features/chat-layout.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(join(here, '..', 'styles', 'chat.css'), 'utf8');

// Правила верхнего уровня: комментарии убираем, вложенность (@media) не рвёт разбор.
const topRules = text => {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  let depth = 0;
  let head = '';
  let body = '';
  for (const ch of clean) {
    if (ch === '{') {
      depth += 1;
      if (depth === 1) { body = ''; continue; }
    }
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) { out.push({ head: head.trim(), body }); head = ''; continue; }
    }
    if (depth === 0) { head += ch; } else if (depth === 1) { body += ch; }
  }
  return out;
};

const rule = selector => {
  const found = topRules(css).find(item =>
    item.head.split(',').map(part => part.trim()).includes(selector));
  assert.ok(found, `в chat.css нет правила ${selector}`);
  return found.body;
};

test('вкладка «Чат» прижата к нижнему меню и растянута на всю высоту', () => {
  const tab = rule('#tab-chat.active');
  assert.match(tab, /position:\s*fixed/, 'вкладка занимает экран, а не поток документа');
  assert.match(tab, /bottom:\s*56px/, 'низ вкладки — над нижним меню 56 px');
  assert.match(tab, /top:\s*var\(--chat-top/, 'верх считает chat.js по фактической шапке');
  assert.match(tab, /display:\s*flex/, 'лента и поле ввода — колонка');
});

test('открытая полоса смен поднимает вкладку, а не накрывает поле ввода', () => {
  const lifted = rule('body.shift-strip-open #tab-chat.active');
  assert.match(lifted, /bottom:\s*calc\(56px \+ var\(--shift-strip-h/,
    'низ = нижнее меню + фактическая высота полосы смен');
});

test('правило подъёма сильнее базового: иначе поле ввода снова под полосой', () => {
  const base = topRules(css).find(item => item.head.trim() === '#tab-chat.active');
  const lifted = topRules(css).find(item =>
    item.head.trim() === 'body.shift-strip-open #tab-chat.active');
  assert.ok(base && lifted, 'оба правила есть');
  // Специфичность (0,1,1) против (0,2,1): селектор с body и классом выигрывает
  // независимо от порядка правил в файле.
  const weight = selector => {
    const ids = (selector.match(/#/g) || []).length;
    const classes = (selector.match(/\./g) || []).length;
    const types = (selector.replace(/[#.][\w-]+/g, '').match(/[a-z]+/gi) || []).length;
    return ids * 100 + classes * 10 + types;
  };
  assert.ok(weight('body.shift-strip-open #tab-chat.active') > weight('#tab-chat.active'),
    'подъём побеждает базовое правило');
});

test('поле ввода и кнопка отправки внутри вкладки, а не отдельным слоем', () => {
  const shell = readFileSync(join(here, '..', 'shell.html'), 'utf8');
  const tab = shell.indexOf('id="tab-chat"');
  const composer = shell.indexOf('id="chatComposer"');
  const send = shell.indexOf('id="chatSend"');
  assert.ok(tab >= 0 && composer > tab && send > composer,
    'chatComposer и chatSend лежат внутри #tab-chat');
});

// Второй дефект того же выпуска: шапка растёт уже после открытия вкладки —
// бегущая строка «Последнее действие» (#statusTicker внутри #mainHeader)
// прибавляет 38–66 px. Верх вкладки считался один раз при открытии, поэтому
// заголовок «Чат» уезжал под строку. Событие resize этого не ловит: экран не
// менялся, менялась только шапка.
test('высота шапки отслеживается, а не считается один раз', () => {
  const chat = readFileSync(join(here, 'chat.js'), 'utf8');
  assert.match(chat, /ResizeObserver/, 'chat.js наблюдает за изменением шапки');
  assert.match(chat, /observe\(header\)/, 'наблюдение стоит на элементе шапки');
  assert.match(chat, /new root\.ResizeObserver\(\(\) => \{[^}]*paintChrome\(\)/,
    'при изменении высоты шапки верх вкладки пересчитывается');
  assert.match(chat, /--chat-top/, 'верх вкладки живёт в переменной --chat-top');
  assert.match(chat, /byId\('mainHeader'\)/, 'высота берётся у #mainHeader');
  assert.match(chat, /watchChrome\(\);\n\s*paintPermission\(\)/,
    'наблюдение включается при открытии вкладки');
});

test('бегущая строка действительно внутри шапки — иначе наблюдение бесполезно', () => {
  const shell = readFileSync(join(here, '..', 'shell.html'), 'utf8');
  const header = shell.indexOf('<header id="mainHeader"');
  const headerEnd = shell.indexOf('</header>', header);
  const ticker = shell.indexOf('id="statusTicker"');
  assert.ok(header >= 0 && headerEnd > header, 'шапка #mainHeader в разметке');
  assert.ok(ticker > header && ticker < headerEnd,
    'statusTicker лежит внутри #mainHeader, поэтому рост шапки виден наблюдателю');
});
