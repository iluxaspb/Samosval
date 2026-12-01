// Тест кодировщика QR из «Поделиться приложением» (54-share-app.js).
//
// Проверяем структуру настоящего QR без DOM и без браузера: размер символа,
// finder-паттерны с разделителями, timing, форматную и версионную информацию.
// Этого достаточно, чтобы поймать поломку геометрии: сканеру нужны именно
// эти служебные блоки, а не «красивая картинка».
//
// Запуск: node --test working-test/source/core/54-share-app.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const file = fileURLToPath(new URL('./54-share-app.js', import.meta.url));
const source = readFileSync(file, 'utf8');
const sandbox = { console };
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: file });

const qr = sandbox.SamosvalShareQr;
const LINKS = [
  'https://iluxaspb.github.io/Samosval/',
  'https://iluxaspb.github.io/samosval-working-test/',
  'https://iluxaspb.github.io/wincor-printer/'
];

function moduleAt(matrix, x, y) {
  return matrix.modules[y][x] === true;
}

function finderIsValid(matrix, left, top) {
  for (let dy = 0; dy < 7; dy++) {
    for (let dx = 0; dx < 7; dx++) {
      const ring = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
      const expected = ring !== 2;
      if (moduleAt(matrix, left + dx, top + dy) !== expected) return false;
    }
  }
  return true;
}

function readFormatBits(matrix) {
  const size = matrix.size;
  const first = [];
  for (let i = 0; i <= 5; i++) first.push(moduleAt(matrix, 8, i));
  first.push(moduleAt(matrix, 8, 7));
  first.push(moduleAt(matrix, 8, 8));
  first.push(moduleAt(matrix, 7, 8));
  for (let i = 9; i < 15; i++) first.push(moduleAt(matrix, 14 - i, 8));

  const second = [];
  for (let i = 0; i < 8; i++) second.push(moduleAt(matrix, size - 1 - i, 8));
  for (let i = 8; i < 15; i++) second.push(moduleAt(matrix, 8, size - 15 + i));
  return { first, second };
}

function readVersionBits(matrix) {
  const size = matrix.size;
  const first = [];
  const second = [];
  for (let i = 0; i < 18; i++) {
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    first.push(moduleAt(matrix, a, b));
    second.push(moduleAt(matrix, b, a));
  }
  return { first, second };
}

function expectedVersionBits(version) {
  let remainder = version;
  for (let i = 0; i < 12; i++) {
    remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
  }
  const bits = (version << 12) | remainder;
  return Array.from({ length: 18 }, (_, i) => ((bits >>> i) & 1) === 1);
}

test('размер квадратный и равен 17 + 4·version', () => {
  for (const link of LINKS) {
    const matrix = qr.encode(link);
    assert.equal(matrix.modules.length, matrix.size);
    for (const row of matrix.modules) assert.equal(row.length, matrix.size);
    assert.equal(matrix.size, 17 + 4 * matrix.version);
    assert.ok(matrix.version >= 1 && matrix.version <= 10);
  }
});

test('три finder-паттерна 7×7 с разделителями в углах', () => {
  const matrix = qr.encode(LINKS[1]);
  const size = matrix.size;
  assert.ok(finderIsValid(matrix, 0, 0), 'верхний левый finder');
  assert.ok(finderIsValid(matrix, size - 7, 0), 'верхний правый finder');
  assert.ok(finderIsValid(matrix, 0, size - 7), 'нижний левый finder');

  // Разделители — светлое кольцо сразу за finder-паттерном.
  for (let i = 0; i <= 7; i++) {
    assert.equal(moduleAt(matrix, i, 7), false, `разделитель сверху, x=${i}`);
    assert.equal(moduleAt(matrix, 7, i), false, `разделитель слева, y=${i}`);
    assert.equal(moduleAt(matrix, size - 1 - i, 7), false, `разделитель сверху справа, x=${i}`);
    assert.equal(moduleAt(matrix, size - 8, i), false, `разделитель справа, y=${i}`);
    assert.equal(moduleAt(matrix, i, size - 8), false, `разделитель снизу, x=${i}`);
    assert.equal(moduleAt(matrix, 7, size - 1 - i), false, `разделитель снизу слева, y=${i}`);
  }
});

test('timing-паттерны по 6-й строке и столбцу чередуются', () => {
  const matrix = qr.encode(LINKS[1]);
  const size = matrix.size;
  const version = matrix.version;
  const centers = {
    1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34],
    7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50]
  }[version] || [];
  // Alignment-паттерны стоят поверх timing, их клетки не проверяем.
  const interior = centers.filter(c => c !== 6 && c !== size - 7);
  const overlaps = x => interior.some(c => Math.abs(x - c) <= 2);

  for (let i = 8; i <= size - 9; i++) {
    if (overlaps(i)) continue;
    assert.equal(moduleAt(matrix, i, 6), i % 2 === 0, `строка 6, x=${i}`);
    assert.equal(moduleAt(matrix, 6, i), i % 2 === 0, `столбец 6, y=${i}`);
  }
});

test('format info есть в обоих местах и совпадает', () => {
  for (const link of LINKS) {
    const matrix = qr.encode(link);
    const { first, second } = readFormatBits(matrix);
    assert.equal(first.length, 15);
    assert.equal(second.length, 15);
    assert.deepEqual(first, second, 'копии форматной информации расходятся');
  }
});

test('все три реальные ссылки кодируются, размер не больше 57', () => {
  for (const link of LINKS) {
    const matrix = qr.encode(link);
    assert.ok(matrix.size <= 57, `${link}: size=${matrix.size}`);
    assert.ok(matrix.modules.some(row => row.some(Boolean)), 'матрица не пустая');
  }
});

test('для версий 7 и старше есть version info в двух местах', () => {
  const matrix = qr.encode('a'.repeat(115));
  assert.ok(matrix.version >= 7, `ожидали версию 7+, получили ${matrix.version}`);
  const { first, second } = readVersionBits(matrix);
  assert.deepEqual(first, expectedVersionBits(matrix.version));
  assert.deepEqual(second, expectedVersionBits(matrix.version));
});

test('слишком длинный текст даёт понятную ошибку', () => {
  assert.throws(() => qr.encode('я'.repeat(400)), /слишком длинный/i);
});
