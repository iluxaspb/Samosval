// Регрессионный тест слоёв панели уведомления о штрафах (дефект 29.11.2026:
// #game-penalty-notice стояла с z-index:12000 — выше модальных окон (.modal,
// z-index:100) — и на телефоне накрывала нижнюю часть окна «Аккаунт» и окна
// управления сменой, перехватывая нажатия: кнопка роли не срабатывала).
// Проверяет: панель ниже модальных окон, но выше обычного контента; в CSS есть
// пояснение; панель поднята над нижним меню (bottom больше высоты nav), поэтому
// снижение z-index не прячет её под навигацией. Запуск:
//   node --test working-test/source/core/game-penalty-notice.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const coinsCss = readFileSync(join(here, '..', 'styles', 'game-coins-style.css'), 'utf8');
const baseCss = readFileSync(join(here, '..', 'styles', 'style-04.css'), 'utf8');

const penaltyRule = (coinsCss.match(/#game-penalty-notice\{[^}]*\}/) || [])[0];
const modalRule = (baseCss.match(/\.modal\s*\{[^}]*\}/) || [])[0];
// Нижнее меню ограничено своим id (#bottomNav), чтобы стили не задевали
// другие <nav>; правило ищется по этому селектору.
const navRule = (baseCss.match(/#bottomNav\s*\{[^}]*\}/) || [])[0];

test('панель штрафов ниже модальных окон и не перехватывает нажатия', () => {
  assert.ok(penaltyRule, 'правило #game-penalty-notice найдено');
  assert.ok(modalRule, 'правило .modal найдено');
  const penaltyZ = Number((penaltyRule.match(/z-index:\s*(-?\d+)/) || [])[1]);
  const modalZ = Number((modalRule.match(/z-index:\s*(-?\d+)/) || [])[1]);
  assert.ok(Number.isFinite(penaltyZ), 'у панели задан числовой z-index');
  assert.ok(Number.isFinite(modalZ), 'у модального окна задан числовой z-index');
  assert.ok(
    penaltyZ < modalZ,
    `z-index панели штрафов (${penaltyZ}) обязан быть ниже модального окна (${modalZ}), иначе панель перекрывает кнопки в окнах`
  );
  assert.ok(penaltyZ > 0, `z-index панели (${penaltyZ}) выше обычного контента`);
});

test('в CSS пояснено, почему панель ниже модальных окон', () => {
  const idx = coinsCss.indexOf('#game-penalty-notice{');
  assert.ok(idx > 0, 'правило панели есть в файле');
  const before = coinsCss.slice(Math.max(0, idx - 400), idx);
  assert.match(before, /\/\*[\s\S]*модальн[\s\S]*\*\/\s*$/, 'перед правилом есть комментарий про модальные окна');
});

test('панель поднята над нижним меню — снижение z-index не прячет её под навигацией', () => {
  assert.ok(navRule, 'правило nav найдено');
  const navHeight = Number((navRule.match(/height:\s*(\d+)px/) || [])[1]);
  const bottomOffset = Number((penaltyRule.match(/bottom:\s*calc\((\d+)px/) || [])[1]);
  assert.ok(Number.isFinite(navHeight), 'высота nav задана числом');
  assert.ok(Number.isFinite(bottomOffset), 'у панели числовой отступ снизу');
  assert.ok(
    bottomOffset >= navHeight,
    `панель начинается выше нижнего меню: отступ ${bottomOffset}px против высоты меню ${navHeight}px`
  );
});
