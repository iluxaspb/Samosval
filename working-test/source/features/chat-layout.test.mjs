// Раскладка чата: лента и поле ввода должны быть видны целиком.
//
// История: дефект выпуска 1.17.24 (02.12.2026) — на телефоне 393×852 при двух
// открытых сменах полоса смен (fixed, z-index 60, ~53 px) накрывала поле ввода
// и кнопку «Отправить». Тогда чат был вкладкой на экране, и тест стерёг, что
// вкладка прижата к нижнему меню и поднимается над полосой.
//
// Решение владельца 02.12.2026: чат — окно поверх экрана
// (features/chat-window.js). Место на экране задаёт панель окна, лента просто
// занимает её высоту, а окно лежит выше нижнего меню и полосы смен — поэтому
// отдельного «подъёма» больше не нужно. Тест стережёт уже этот договор.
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

test('лента занимает высоту окна, а не место на экране', () => {
  const tab = rule('#tab-chat.active');
  assert.doesNotMatch(tab, /position:\s*fixed/, 'лента больше не висит на экране сама');
  assert.doesNotMatch(css, /--chat-top/, 'верха из --chat-top больше нет: его считало удалённое paintChrome');
  assert.match(tab, /display:\s*flex/, 'лента и поле ввода — колонка');
  assert.match(tab, /flex-direction:\s*column/, 'шапка, лента и поле ввода сверху вниз');
  assert.match(tab, /flex:\s*1 1 auto/, 'лента забирает остаток высоты окна');
  assert.match(tab, /min-height:\s*0/, 'без min-height: 0 лента не сжимается');
  assert.match(tab, /overflow:\s*hidden/, 'лишнее не вылезает за скругления окна');
});

// Раньше вкладка сама считала высоту шапки и писала её в --chat-top. Теперь
// место окна задаёт chat-window.js, поэтому в ленте такого счёта быть не должно:
// иначе следующий правщик снова начнёт двигать ленту мимо окна.
test('лента не считает шапку сама — это дело окна', () => {
  const chatJs = readFileSync(join(here, 'chat.js'), 'utf8');
  assert.doesNotMatch(chatJs, /--chat-top/, 'в chat.js нет записи --chat-top');
  assert.doesNotMatch(chatJs, /paintChrome|watchChrome/, 'счёта шапки в ленте нет');
  assert.doesNotMatch(chatJs, /navChatBadge/, 'значка «Чат» в нижнем меню больше нет');
});

test('окно задаёт место на экране: под шапкой и до низа с отступом', () => {
  const panel = rule('.chat-window');
  assert.match(panel, /position:\s*fixed/, 'окно лежит поверх текущего экрана');
  assert.match(panel, /top:\s*var\(--chat-window-top/, 'верх считает chat-window.js по фактической шапке');
  // Жалоба №64: низ окна по умолчанию — с отступом от края, но если иконка
  // стоит снизу, окно встаёт над ней, и chat-window.js пишет свой низ.
  assert.match(panel, /bottom:\s*var\(--chat-window-bottom, calc\(8px \+ env\(safe-area-inset-bottom/,
    'низ — с отступом от края, с поправкой на иконку');
  assert.match(panel, /display:\s*flex/, 'панель — колонка');
  assert.match(panel, /flex-direction:\s*column/);
});

test('окно выше нижнего меню, поэтому полоса смен не накрывает поле ввода', () => {
  // Старое правило подъёма относилось к вкладке на экране. Теперь окно лежит
  // выше нижнего меню (10060) и полосы смен, и поле ввода всегда видно.
  const heads = topRules(css).map(item => item.head.trim());
  assert.ok(!heads.includes('body.shift-strip-open #tab-chat.active'),
    'старое правило подъёма вкладки убрано');
  const panel = rule('.chat-window');
  const z = /z-index:\s*(\d+)/.exec(panel);
  assert.ok(z && Number(z[1]) > 10060, 'окно выше нижнего меню');
});

test('поле ввода и кнопка отправки внутри ленты чата, а не отдельным слоем', () => {
  const shell = readFileSync(join(here, '..', 'shell.html'), 'utf8');
  const tab = shell.indexOf('id="tab-chat"');
  const composer = shell.indexOf('id="chatComposer"');
  const send = shell.indexOf('id="chatSend"');
  assert.ok(tab >= 0 && composer > tab && send > composer,
    'chatComposer и chatSend лежат внутри #tab-chat');
});

// Решение владельца 04.12.2026 (жалоба №1): внутри чата обязательно есть
// кнопка «Выход», а в нижнем ряду кнопок чата больше нет — там осталась только
// плавающая иконка. Без этой проверки кнопку меню однажды снова вернут, и
// владелец увидит два входа в чат.
test('в шапке чата есть кнопка «Выход», а в нижнем меню кнопки чата нет', () => {
  const shell = readFileSync(join(here, '..', 'shell.html'), 'utf8');
  const head = shell.slice(shell.indexOf('id="tab-chat"'), shell.indexOf('id="tab-admin"'));
  assert.match(head, /id="chatClose"[^>]*>\s*Выход\s*</, 'кнопка «Выход» в шапке чата');
  const nav = shell.slice(shell.indexOf('<nav id="bottomNav">'), shell.indexOf('</nav>'));
  assert.doesNotMatch(nav, /id="nav-chat"/, 'кнопки «Чат» в нижнем меню нет');
  assert.doesNotMatch(nav, /navChatBadge/, 'значка чата в нижнем меню нет');
});

// Верх окна — низ шапки. Высоту шапки знает только браузер (она зависит от
// темы, строки состояния и бегущей строки), поэтому окно меряет её само при
// открытии, а не берёт из когда-то посчитанного числа.
test('верх окна считается по фактической шапке', () => {
  const windowJs = readFileSync(join(here, 'chat-window.js'), 'utf8');
  assert.match(windowJs, /byId\('mainHeader'\)/, 'высота берётся у #mainHeader');
  assert.match(windowJs, /getBoundingClientRect\(\)/, 'размеры шапки читаются у браузера');
  assert.match(windowJs, /--chat-window-top/, 'верх окна живёт в переменной --chat-window-top');
  assert.match(windowJs, /headerBottom\(\) \+ GAP/, 'окно начинается под шапкой с зазором');
});

// Бегущая строка живёт внутри шапки: значит её высота входит в измерение и
// окно не начинается поверх неё, когда строка уже показана.
test('бегущая строка внутри шапки, поэтому её высота входит в измерение', () => {
  const shell = readFileSync(join(here, '..', 'shell.html'), 'utf8');
  const header = shell.indexOf('<header id="mainHeader"');
  const headerEnd = shell.indexOf('</header>', header);
  const ticker = shell.indexOf('id="statusTicker"');
  assert.ok(header >= 0 && headerEnd > header, 'шапка #mainHeader в разметке');
  assert.ok(ticker > header && ticker < headerEnd,
    'statusTicker лежит внутри #mainHeader');
});
