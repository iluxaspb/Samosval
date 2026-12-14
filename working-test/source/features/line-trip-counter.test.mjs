// Аудит 106, пункт 24: счётчик рейсов на карточке «Линии» — 1, 2, 5, 11, 20.
//
// Требование плана (этап 6, п.24): `features/anim-speeds.js` — проверить
// 1, 2, 5, 11 и 20 рейсов в счётчике. Число рейсов уже верно (это доказывает
// п.15), неверно слово после числа: строка карточки — порядковое числительное
// («N-й»), а порядковое в русском всегда требует именительного падежа
// единственного числа — «второй рейс», «пятый рейс», «одиннадцатый рейс»,
// «двадцатый рейс». Плюральные формы «рейса»/«рейсов» относятся к
// количественному числительному и с суффиксом «-й» не согласуются.
// Разбор BASE и таблица ожиданий — §2 brief `task-24-brief.md`.
//
// Приём тот же, что в п.15 (`line-stats-single-pass.test.mjs:39-40`): настоящая
// функция вырезается из исходника и исполняется в `vm`. Экспорта «ради теста»
// нет — публичная поверхность продукта не меняется (D3 brief).
//
// Таблица плана: 0 → «Нет рейсов», 1/2/5/11/20 → «N-й рейс». Дополнительно
// проходятся все целые от 1 до 20 (границы 11–14 и десятки), больше 20 не
// проверяется: предел сценария — 20 рейсов на машину.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SRC = fs.readFileSync(new URL('./anim-speeds.js', import.meta.url), 'utf8');

const START = '  function formatReis(n)';
const END = '  // ===== Тряска =====';
const FROM = SRC.indexOf(START);
const TO = SRC.indexOf(END);

test('formatReis вырезается из исходника (контроль приёма, а не RED)', () => {
  assert.ok(FROM > 0, 'в anim-speeds.js не найдено объявление formatReis');
  assert.ok(TO > FROM, 'не найден маркер «// ===== Тряска =====» после formatReis');
});

const REIS = SRC.slice(FROM, TO);
const ctx = vm.createContext({});
vm.runInContext(REIS, ctx);
const formatReis = ctx.formatReis;

test('функция исполняется в vm (контроль: тест не падает на отсутствии функции)', () => {
  assert.equal(typeof formatReis, 'function');
  assert.equal(formatReis(0), 'Нет рейсов');
  assert.equal(formatReis(1), '1-й рейс');
});

// Основная таблица плана: 0 и 1 — контроль, 2/5/11/20 — сам дефект.
const PLAN = [
  [0, 'Нет рейсов'],
  [1, '1-й рейс'],
  [2, '2-й рейс'],
  [5, '5-й рейс'],
  [11, '11-й рейс'],
  [20, '20-й рейс']
];

for (const [n, expected] of PLAN) {
  test(`formatReis(${n}) = «${expected}»`, () => {
    assert.equal(formatReis(n), expected);
  });
}

test('все целые от 1 до 20 — «N-й рейс» (границы 11–14 и десятки)', () => {
  const wrong = [];
  for (let n = 1; n <= 20; n++) {
    const expected = n + '-й рейс';
    const actual = formatReis(n);
    if (actual !== expected) wrong.push(`${n}: «${actual}» вместо «${expected}»`);
  }
  assert.deepEqual(wrong, []);
});

test('для всех n ≥ 1 в строке нет «рейса» и «рейсов»', () => {
  for (let n = 1; n <= 20; n++) {
    assert.doesNotMatch(formatReis(n), /рейса|рейсов/,
      `при ${n} рейсах напечатано «${formatReis(n)}»`);
  }
});

test('публичная поверхность не выросла: formatReis остаётся локальной', () => {
  assert.doesNotMatch(SRC, /window\.formatReis/);
  assert.doesNotMatch(SRC, /globalThis\.formatReis/);
  // Ровно одно объявление — внутри IIFE; присваивания наружу нет.
  assert.equal((SRC.match(/function formatReis\s*\(/g) || []).length, 1);
  assert.doesNotMatch(SRC, /formatReis\s*=[^=]/);
  assert.doesNotMatch(SRC, /export\s*\{[^}]*formatReis/);
});
