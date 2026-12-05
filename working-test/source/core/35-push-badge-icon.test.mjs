// Регрессия значка push-уведомления (дефект 03.12.2026: белый квадрат в шапке
// телефона вместо самосвала).
//
// Причина: в обработчике push в поле badge стоял ЦВЕТНОЙ icon-192.png. Android
// берёт от badge только альфа-канал и красит пиксели в белый, поэтому цветная
// иконка с непрозрачным фоном превращалась в сплошной белый квадрат.
//
// Проверяем по исходникам и по самим PNG, без DOM и сети:
//  (а) badge в push-обработчике указывает на монохромную иконку, icon — на цветную;
//  (б) PNG значка действительно белый силуэт на прозрачном фоне (r=g=b=255,
//      прозрачные пиксели есть, сплошной заливки нет);
//  (в) манифест объявляет монохромную иконку, а не выдаёт цветную за неё.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const read = rel => readFileSync(path.join(root, rel), 'utf8');

const sw = read('working-test/source/service-worker.js');
const manifest = JSON.parse(read('manifest-working-test.webmanifest'));

// Минимальный декодер PNG: 8 бит, RGBA (color type 6), без интерлейса.
// Больше в тесте не нужно, а зависимостей у проекта нет.
function decodeRgba(file) {
  const buf = readFileSync(file);
  assert.equal(buf.readUInt32BE(0), 0x89504e47, file + ': не PNG');
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  let bitDepth = 0;
  const idat = [];
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      assert.equal(data[12], 0, file + ': интерлейс не поддерживается');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  assert.equal(bitDepth, 8, file + ': ожидается 8 бит на канал');
  assert.equal(colorType, 6, file + ': нужен RGBA (color type 6) с альфа-каналом');

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x += 1) {
      const a = x >= 4 ? out[y * stride + x - 4] : 0;
      const b = y > 0 ? out[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y > 0 ? out[(y - 1) * stride + x - 4] : 0;
      let value = line[x];
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += Math.floor((a + b) / 2);
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else assert.equal(filter, 0, file + ': неизвестный фильтр ' + filter);
      out[y * stride + x] = value & 0xff;
    }
  }
  return { width, height, data: out };
}

// 05.12.2026 (решение владельца): в уведомлении был ВТОРОЙ красный значок —
// поле icon дублировало значок приложения, который Android и так рисует слева.
// Остаётся один значок (приложение) и монохромный badge для строки состояния.
test('(а) push-обработчик: один значок — без icon, badge монохромный', () => {
  const block = sw.slice(sw.indexOf("addEventListener('push'"), sw.indexOf("addEventListener('pushnotificationsubscribe'"));
  assert.ok(block, 'не найден обработчик push');
  assert.match(block, /badge: PUSH_BADGE/, 'badge должен браться из PUSH_BADGE');
  assert.doesNotMatch(block, /icon: /,
    'в уведомлении не должно быть второго значка: Android рисует значок приложения сам');
  assert.match(sw, /const PUSH_BADGE = '\.\/working-test\/icons\/icon-monochrome-\d+\.png';/,
    'PUSH_BADGE обязан указывать на icon-monochrome-*.png');
  assert.doesNotMatch(sw, /const PUSH_ICON/,
    'отдельная картинка уведомления больше не нужна');
  assert.doesNotMatch(block, /badge: '\.\/working-test\/icons\/icon-192\.png'/,
    'нельзя возвращать цветной icon-192.png в badge: Android сделает белый квадрат');
});

test('(б) PNG значка: белый силуэт на прозрачном фоне', () => {
  const file = path.join(root, 'working-test/icons/icon-monochrome-192.png');
  assert.ok(existsSync(file), 'нет working-test/icons/icon-monochrome-192.png');
  const { width, height, data } = decodeRgba(file);
  assert.equal(width, height, 'значок должен быть квадратным');

  let opaque = 0;
  let transparent = 0;
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b, a] = [data[i], data[i + 1], data[i + 2], data[i + 3]];
    if (a === 0) { transparent += 1; continue; }
    if (a < 8) continue;
    opaque += 1;
    assert.ok(r === 255 && g === 255 && b === 255,
      `непрозрачный пиксель должен быть белым, а он rgb(${r},${g},${b}) — цветной значок снова станет квадратом`);
  }
  const total = width * height;
  assert.ok(transparent > total * 0.3, 'фон обязан быть прозрачным, иначе Android зальёт квадрат белым');
  assert.ok(opaque > total * 0.05, 'силуэт самосвала слишком мал или отсутствует');
  assert.ok(opaque < total * 0.6, 'силуэт не должен заливать почти весь значок');
});

test('(в) манифест: монохромная иконка объявлена явно', () => {
  const monochrome = manifest.icons.filter(icon => icon.purpose === 'monochrome');
  assert.ok(monochrome.length > 0, 'в манифесте нет иконки с purpose: monochrome');
  for (const icon of monochrome) {
    assert.match(icon.src, /icon-monochrome/, 'монохромная запись должна указывать на icon-monochrome*');
  }
  const svg = read('working-test/icons/icon-monochrome.svg');
  assert.match(svg, /fill="#ffffff"/, 'SVG значка должен быть белым силуэтом');
  assert.doesNotMatch(svg, /<rect[^>]*width="100%"[^>]*fill="#(?!ffffff)/,
    'в SVG не должно быть непрозрачной цветной подложки');
});

test('(г) жалоба №65: в канале working-test нет ни одного зелёного значка', () => {
  // Владелец 05.12.2026: в пуш-уведомлении справа появлялся зелёный самосвал,
  // а приложение ставилось с зелёным значком. Красный — единственный цвет
  // тестовой линии, поэтому зелёных иконок в канале быть не должно вовсе.
  const icons = manifest.icons.filter(icon => icon.purpose !== 'monochrome');
  assert.ok(icons.length > 0, 'в манифесте нет цветных иконок приложения');
  for (const icon of icons) {
    assert.doesNotMatch(icon.src, /green/i, `зелёная иконка в манифесте: ${icon.src}`);
    assert.match(icon.src, /red/i, `иконка приложения должна быть красной: ${icon.src}`);
  }
  for (const size of [192, 512]) {
    const file = `working-test/icons/icon-working-red-${size}.svg`;
    assert.ok(existsSync(path.join(root, file)), `нет красной иконки ${file}`);
    assert.doesNotMatch(read(file), /#22c55e|#15803d/i, `${file} всё ещё зелёный`);
  }
  assert.doesNotMatch(read('working-test/source/shell.html'), /icon-working-green/,
    'favicon страницы снова ведёт на зелёный значок');
  assert.doesNotMatch(sw, /const PUSH_ICON/,
    'отдельной картинки пуша нет: второй значок убран (05.12.2026)');
  for (const old of ['working-test/icons/icon-working-green-192.svg',
                     'working-test/icons/icon-working-green-512.svg',
                     'working-test/icons/icon-192.png',
                     'working-test/icons/icon-512.png']) {
    assert.ok(!existsSync(path.join(root, old)), `зелёный значок не удалён: ${old}`);
  }
});
