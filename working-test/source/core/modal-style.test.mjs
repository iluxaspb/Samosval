// Единый вид модальных окон приложения (решение владельца 01.12.2026):
// «все модальные окна и подтверждения — одного стиля».
// Раньше каждый модуль рисовал своё окно: формы (.modal/.modal-content),
// подтверждения (.pcm-card со своим CSS внутри pretty-confirm.js), история
// версий (dialog.release-dialog со своим CSS внутри release-history.js),
// телефон водителя и «Куда идёт материал» (.tp-card). В итоге на телефоне
// были разные радиусы, тени, шапки и крестики. Тест закрепляет один источник
// внешнего вида — styles/style-04.css — и общие размеры.
// Запуск: node --test working-test/source/core/modal-style.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const style = readFileSync(join(here, '..', 'styles', 'style-04.css'), 'utf8');
const bugReportCss = readFileSync(join(here, '..', 'styles', 'bug-report.css'), 'utf8');
const coins = readFileSync(join(here, '..', 'styles', 'game-coins-style.css'), 'utf8');
const confirm = readFileSync(join(here, '..', 'features', 'pretty-confirm.js'), 'utf8');
const release = readFileSync(join(here, '..', 'features', 'release-history.js'), 'utf8');
const shell = readFileSync(join(here, '..', 'shell.html'), 'utf8');

// Разбор CSS: комментарии убираем, правила верхнего уровня собираем с учётом
// вложенности (@media), иначе простой regex рвётся на вложенных блоках.
const topRules = css => {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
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
const rule = (css, selector) => {
  const wanted = selector.split(',').map(part => part.trim());
  const found = topRules(css).find(item =>
    item.head.split(',').map(part => part.trim()).some(sel => wanted.includes(sel))
  );
  return found ? `.${found.head} {${found.body}}` : '';
};
const num = (block, prop) => {
  const m = block.match(new RegExp(prop + '\\s*:\\s*(-?[\\d.]+)'));
  return m ? Number(m[1]) : null;
};

test('подложка окон одна: прозрачная, на одном слое, без блюра', () => {
  for (const selector of ['.modal', '.pcm-overlay']) {
    const block = rule(style, selector);
    assert.ok(block, `правило ${selector} есть в style-04.css`);
    assert.match(block, /background:\s*transparent/, `${selector}: страница не затемняется`);
    assert.equal(num(block, 'z-index'), 10080, `${selector}: общий слой окон`);
    assert.match(block, /backdrop-filter:\s*none/, `${selector}: без размытия фона`);
  }
});

test('карточка окна одна: радиус, поля, тень, анимация', () => {
  const card = rule(style, '.modal-content, .pcm-card');
  assert.ok(card, 'общее правило карточки .modal-content, .pcm-card');
  assert.equal(num(card, 'border-radius'), 18, 'радиус карточки 18');
  assert.match(card, /padding:\s*20px 18px 16px/, 'одинаковые поля карточки');
  assert.match(card, /max-height:\s*86dvh/, 'одинаковая высота карточки');
  assert.match(card, /background:\s*var\(--card\)/, 'фон только из переменной темы');
  assert.match(card, /color:\s*var\(--text\)/, 'текст только из переменной темы');
  assert.match(card, /0 25px 60px rgba\(0, 0, 0, 0\.8\)/, 'общая тень карточки');
});

test('шапка и крестик закрытия одинаковые во всех окнах', () => {
  const head = rule(style, '.modal-head-row h3');
  assert.equal(num(head, 'font-size'), 17, 'заголовок окна 17 px');
  const close = rule(style, '.modal-head-row .btn-del');
  assert.equal(num(close, 'width'), 40, 'крестик 40 px');
  assert.equal(num(close, 'height'), 40, 'крестик 40 px');
  assert.match(close, /border-radius:\s*12px/, 'крестик со скруглением 12');
});

test('кнопки окон не ниже 44 px и одной формы', () => {
  const buttons = rule(style, '.modal-content > .btn, .modal-footer-row > .btn, .modal-content > .flex-gap-10 > .btn, .modal-content > .flex-gap-8 > .btn');
  assert.ok(buttons, 'правило кнопок окна');
  assert.ok(num(buttons, 'min-height') >= 44, 'зона нажатия кнопки окна не ниже 44 px');
  const pcm = rule(style, '.pcm-btn');
  assert.ok(num(pcm, 'min-height') >= 44, 'кнопки подтверждения не ниже 44 px');
});

test('история версий — то же окно: карточка, шапка, прокрутка списка', () => {
  const dialog = rule(style, 'dialog.release-dialog');
  assert.ok(dialog, 'правило dialog.release-dialog');
  assert.equal(num(dialog, 'border-radius'), 18, 'радиус окна истории версий 18');
  assert.match(dialog, /display:\s*flex/, 'окно — колонка: шапка на месте, список прокручивается');
  assert.match(dialog, /overflow:\s*hidden/, 'содержимое не вылезает за окно');
  assert.match(rule(style, 'dialog.release-dialog::backdrop'), /background:\s*transparent/, 'подложка истории версий прозрачная');
  assert.equal(num(rule(style, '.release-heading button'), 'width'), 40, 'крестик истории версий 40 px');
});

// Жалоба №70 (05.12.2026): «модальное окно открывается сверху и слева, должно
// открываться посередине». Причина — общий сброс `* { margin: 0 }` перебивал
// браузерное `dialog { margin: auto }`, и окна вставали в левый верхний угол.
test('модальные окна центрируются, а не встают в левый верхний угол', () => {
  const reset = topRules(style).find(item => item.head.trim() === '*');
  assert.ok(reset, 'общий сброс * на месте');
  assert.match(reset.body, /margin:\s*0/, 'сброс по-прежнему обнуляет поля');
  // Центрирование возвращается правилом для dialog уже после сброса.
  const centered = topRules(style).filter(item =>
    item.head.split(',').map(part => part.trim()).includes('dialog'));
  assert.ok(centered.find(item => /margin:\s*auto/.test(item.body)),
    'есть правило dialog { margin: auto } — окно по центру экрана');
  // Окно жалобы — не модальное: это плавающая карточка со своим краем, и её
  // собственный margin: 0 общее правило не ломает.
  assert.match(rule(bugReportCss, '.bug-report-dialog'), /margin:\s*0/,
    'окно жалобы остаётся плавающей карточкой в своём углу');
});

test('телефон водителя и «Куда идёт материал» — то же окно', () => {
  const card = rule(style, '.tp-card');
  assert.equal(num(card, 'border-radius'), 18, 'радиус окна телефона 18');
  assert.match(card, /background:\s*var\(--card\)/, 'фон из переменной темы');
  // Аудит 106, п.21: область касания крестика окна — 44 px (было 40), как у
  // остальных органов окна. Правило общее для окна телефона и настроек.
  assert.equal(num(rule(style, '.tp-close'), 'width'), 44, 'крестик окна телефона 44 px');
  assert.match(rule(style, '.tp-overlay'), /background:\s*transparent/, 'подложка окна телефона прозрачная');
});

// Жалоба №2 (04.12.2026): текст на кнопке «▶ Запустить в работу» плохо
// читался — у общего .btn нет своего фона, и белый текст лежал прямо на фоне
// карточки, то есть кнопка выглядела обычной надписью. Главное действие
// приложения теперь залито цветом --primary, как и в остальных местах.
test('главная кнопка .btn-primary залита цветом действия, а не прозрачна', () => {
  const primary = rule(style, '.btn-primary');
  assert.ok(primary, 'правило .btn-primary есть в style-04.css');
  assert.match(primary, /background:\s*var\(--primary\)/, 'фон — общий цвет главного действия');
  assert.match(primary, /color:\s*#fff/, 'белый текст на цветном фоне читается');
  assert.match(rule(style, '.btn-primary:disabled'), /background:/, 'недоступная кнопка отличается от доступной');
});

test('внешний вид окон задан только в style-04.css', () => {
  // Встроенный CSS в pretty-confirm.js перебивал общие правила через
  // !important — отсюда расхождение вида окон. Теперь стилей там нет.
  assert.equal(/document\.head\.appendChild\(css\)/.test(confirm), false, 'pretty-confirm.js не добавляет свои стили');
  assert.equal(/\.pcm-card\s*\{/.test(confirm), false, 'pretty-confirm.js не описывает карточку');
  // История версий тоже не дублирует вид окна.
  assert.equal(/\.release-dialog\s*\{/.test(release), false, 'release-history.js не описывает окно');
  assert.equal(/\.release-heading\s*\{/.test(release), false, 'release-history.js не описывает шапку');
});

test('подтверждение выше обычных окон, но ниже экрана блокировки', () => {
  const block = coins.match(/\.pcm-overlay\.pcm-open\{[^}]*\}/);
  assert.ok(block, 'правило слоя подтверждения');
  const z = Number((block[0].match(/z-index:\s*(\d+)/) || [])[1]);
  assert.ok(z > 10080, 'подтверждение выше обычных окон');
  assert.ok(z < 2147483646, 'подтверждение ниже экрана блокировки аккаунта');
});

test('все окна shell.html используют общие шапку, тело и подвал', () => {
  const modals = shell.match(/<div id="[a-zA-Z]+Modal" class="modal"/g) || [];
  assert.ok(modals.length >= 8, 'окна приложения найдены');
  const heads = shell.match(/class="modal-head-row"/g) || [];
  assert.equal(heads.length, modals.length, 'у каждого окна общая шапка');
  // Кнопки закрытия — общий класс, а не собственные стили на месте.
  assert.equal(/style="[^"]*font-size:\s*16px[^"]*margin-bottom:\s*12px/.test(shell), false, 'шапки не задают размеры вручную');
});

test('кнопки окна отчёта не сжимаются в две строки', () => {
  const block = rule(style, '.archive-actions .btn');
  assert.ok(block, 'правило кнопок окна отчёта');
  assert.ok(num(block, 'min-height') >= 44, 'кнопка отчёта не ниже 44 px');
  assert.match(block, /white-space:\s*nowrap/, 'подпись кнопки в одну строку');
});
