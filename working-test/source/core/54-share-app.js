// «Поделиться приложением» (решение владельца 01.12.2026): в админке
// отдельная вкладка со ссылками на три приложения и QR-кодами к ним.
//
// Зачем: ссылку можно отправить человеку (кнопка «Отправить» — системное
// меню «Поделиться»), скопировать в сообщение или просто показать QR-код
// с экрана телефона — второй человек наведёт камеру и откроет приложение.
//
// QR-код рисуем сами: внешние библиотеки и картинки запрещены (страница
// живёт под строгой политикой безопасности, сеть и data-URL картинок не
// нужны). Кодировщик ниже — обычный QR байтового режима (UTF-8), уровень
// коррекции M, версии 1–10, маски 0–7 с выбором по штрафам. Структура
// полная: finder/separator, timing, alignment, format info, version info,
// тихая зона 4 модуля. Поэтому код читается настоящим сканером.
//
// Экран компактный, только переменные темы (--bg/--card/--text/--muted/
// --border/--primary/--success): читается и в тёмной, и в светлой теме.
// Под QR — белая подложка, иначе в тёмной теме код не читается.
//
// Файл — classic script (IIFE → globalThis). Чистая функция кодировщика
// доступна как window.SamosvalShareQr.encode(text) и проверяется тестом
// без DOM и без браузера.
(function (root) {
  'use strict';

  const APPS = Object.freeze([
    Object.freeze({
      id: 'prod',
      name: 'Рабочая версия',
      url: 'https://iluxaspb.github.io/Samosval/',
      description: 'Основное приложение для работы на линии'
    }),
    Object.freeze({
      id: 'test',
      name: 'Тестовая версия',
      url: 'https://iluxaspb.github.io/samosval-working-test/',
      description: 'Новая версия на проверку: лобби, заявки, кто онлайн'
    }),
    Object.freeze({
      id: 'printer',
      name: 'Печать бланков',
      url: 'https://iluxaspb.github.io/wincor-printer/',
      description: 'Приложение для печати бумажных бланков на принтере'
    })
  ]);

  // ===================== Кодировщик QR (байтовый режим, M) =====================

  // Таблицы стандарта QR для уровня коррекции M, версии 1–10.
  // Индекс 0 — заглушка, чтобы номер версии совпадал с индексом.
  const EC_CODEWORDS_PER_BLOCK_M = Object.freeze([-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26]);
  const NUM_EC_BLOCKS_M = Object.freeze([-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5]);
  const TOTAL_CODEWORDS = Object.freeze([-1, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346]);
  const ALIGNMENT_CENTERS = Object.freeze([
    null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]
  ]);

  // Поле Галуа GF(256), многочлен 0x11D — как в стандарте QR.
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (function buildGaloisField() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
  })();

  function gfMultiply(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function utf8Bytes(text) {
    const value = String(text);
    if (typeof TextEncoder !== 'undefined') {
      return Array.from(new TextEncoder().encode(value));
    }
    const out = [];
    for (const ch of value) {
      let cp = ch.codePointAt(0);
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) {
        out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      } else if (cp < 0x10000) {
        out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      } else {
        out.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f)
        );
      }
    }
    return out;
  }

  function dataCodewordCount(version) {
    return TOTAL_CODEWORDS[version]
      - EC_CODEWORDS_PER_BLOCK_M[version] * NUM_EC_BLOCKS_M[version];
  }

  function pickVersion(byteLength) {
    for (let version = 1; version <= 10; version++) {
      // В версиях 1–9 счётчик байтов — 8 бит, с 10-й — 16 бит.
      const countBits = version < 10 ? 8 : 16;
      const capacityBits = dataCodewordCount(version) * 8;
      const needBits = 4 + countBits + byteLength * 8;
      if (needBits <= capacityBits) return version;
    }
    throw new Error('Текст слишком длинный для QR-кода');
  }

  function buildDataCodewords(bytes, version) {
    const capacity = dataCodewordCount(version);
    const bits = [];
    const pushBits = (value, length) => {
      for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
    };
    pushBits(0b0100, 4); // байтовый режим
    pushBits(bytes.length, version < 10 ? 8 : 16);
    for (const byte of bytes) pushBits(byte, 8);

    // Терминатор: до 4 нулей, затем выравнивание по байту.
    const capacityBits = capacity * 8;
    const terminator = Math.min(4, capacityBits - bits.length);
    for (let i = 0; i < terminator; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const codewords = [];
    for (let i = 0; i < bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
      codewords.push(byte);
    }
    // Байты заполнения — 0xEC и 0x11 по кругу.
    let pad = 0xec;
    while (codewords.length < capacity) {
      codewords.push(pad);
      pad = pad === 0xec ? 0x11 : 0xec;
    }
    return codewords;
  }

  function reedSolomonGenerator(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMultiply(poly[j], GF_EXP[i]);
      }
      poly = next;
    }
    return poly;
  }

  function reedSolomonRemainder(data, degree) {
    const generator = reedSolomonGenerator(degree);
    const remainder = new Array(degree).fill(0);
    for (const byte of data) {
      const factor = byte ^ remainder[0];
      remainder.shift();
      remainder.push(0);
      for (let i = 0; i < degree; i++) {
        remainder[i] ^= gfMultiply(generator[i + 1], factor);
      }
    }
    return remainder;
  }

  function splitAndInterleave(dataCodewords, version) {
    const blockCount = NUM_EC_BLOCKS_M[version];
    const ecLength = EC_CODEWORDS_PER_BLOCK_M[version];
    const shortLength = Math.floor(dataCodewords.length / blockCount);
    const longCount = dataCodewords.length % blockCount;
    const blocks = [];
    let offset = 0;
    for (let i = 0; i < blockCount; i++) {
      const length = shortLength + (i >= blockCount - longCount ? 1 : 0);
      const data = dataCodewords.slice(offset, offset + length);
      offset += length;
      blocks.push({ data, ec: reedSolomonRemainder(data, ecLength) });
    }

    const result = [];
    const maxDataLength = Math.max(...blocks.map(block => block.data.length));
    for (let i = 0; i < maxDataLength; i++) {
      for (const block of blocks) {
        if (i < block.data.length) result.push(block.data[i]);
      }
    }
    for (let i = 0; i < ecLength; i++) {
      for (const block of blocks) result.push(block.ec[i]);
    }
    return result;
  }

  // Условия масок 0–7 (x — столбец, y — строка).
  const MASKS = Object.freeze([
    (x, y) => (x + y) % 2 === 0,
    (x, y) => y % 2 === 0,
    (x, y) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
    (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
    (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0,
    (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0
  ]);

  function formatBits(mask) {
    // Уровень M в форматной информации — 00, затем 3 бита маски.
    const data = mask; // (0 << 3) | mask
    let remainder = data;
    for (let i = 0; i < 10; i++) {
      remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
    }
    return ((data << 10) | remainder) ^ 0x5412;
  }

  function versionBits(version) {
    let remainder = version;
    for (let i = 0; i < 12; i++) {
      remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
    }
    return (version << 12) | remainder;
  }

  function buildMatrix(version, codewords, mask) {
    const size = version * 4 + 17;
    const modules = Array.from({ length: size }, () => new Array(size).fill(false));
    const isFunction = Array.from({ length: size }, () => new Array(size).fill(false));

    function setFunction(x, y, dark) {
      modules[y][x] = !!dark;
      isFunction[y][x] = true;
    }

    // Timing-паттерны: строка и столбец 6, тёмные модули через один.
    for (let i = 0; i < size; i++) {
      setFunction(6, i, i % 2 === 0);
      setFunction(i, 6, i % 2 === 0);
    }

    // Finder-паттерны 7×7 вместе с разделителями (кольцо на расстоянии 4).
    function drawFinder(centerX, centerY) {
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const x = centerX + dx;
          const y = centerY + dy;
          if (x < 0 || x >= size || y < 0 || y >= size) continue;
          const distance = Math.max(Math.abs(dx), Math.abs(dy));
          setFunction(x, y, distance !== 2 && distance !== 4);
        }
      }
    }
    drawFinder(3, 3);
    drawFinder(size - 4, 3);
    drawFinder(3, size - 4);

    // Alignment-паттерны 5×5 (кроме мест, занятых finder-паттернами).
    const centers = ALIGNMENT_CENTERS[version];
    for (const centerX of centers) {
      for (const centerY of centers) {
        const nearFinder =
          (centerX === 6 && centerY === 6) ||
          (centerX === 6 && centerY === size - 7) ||
          (centerX === size - 7 && centerY === 6);
        if (nearFinder) continue;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const distance = Math.max(Math.abs(dx), Math.abs(dy));
            setFunction(centerX + dx, centerY + dy, distance !== 1);
          }
        }
      }
    }

    // Тёмный модуль и версионная информация (версии 7 и старше).
    setFunction(8, size - 8, true);
    if (version >= 7) {
      const bits = versionBits(version);
      for (let i = 0; i < 18; i++) {
        const dark = ((bits >>> i) & 1) !== 0;
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        setFunction(a, b, dark);
        setFunction(b, a, dark);
      }
    }

    // Место под форматную информацию резервируем заранее (значение временное,
    // итоговое запишем после выбора маски).
    function writeFormat(maskNumber) {
      const bits = formatBits(maskNumber);
      // Первая копия: биты 0–5 вниз по столбцу 8, затем уголок и биты 9–14
      // влево по строке 8.
      for (let i = 0; i <= 5; i++) setFunction(8, i, ((bits >>> i) & 1) !== 0);
      setFunction(8, 7, ((bits >>> 6) & 1) !== 0);
      setFunction(8, 8, ((bits >>> 7) & 1) !== 0);
      setFunction(7, 8, ((bits >>> 8) & 1) !== 0);
      for (let i = 9; i < 15; i++) {
        setFunction(14 - i, 8, ((bits >>> i) & 1) !== 0);
      }
      for (let i = 0; i < 8; i++) {
        setFunction(size - 1 - i, 8, ((bits >>> i) & 1) !== 0);
      }
      for (let i = 8; i < 15; i++) {
        setFunction(8, size - 15 + i, ((bits >>> i) & 1) !== 0);
      }
      setFunction(8, size - 8, true);
    }
    writeFormat(0);

    // Данные укладываем зигзагом по два столбца справа налево.
    let bitIndex = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      const upward = ((right + 1) & 2) === 0;
      for (let vert = 0; vert < size; vert++) {
        const y = upward ? size - 1 - vert : vert;
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          if (isFunction[y][x]) continue;
          if (bitIndex < codewords.length * 8) {
            const byte = codewords[bitIndex >>> 3];
            modules[y][x] = ((byte >>> (7 - (bitIndex & 7))) & 1) !== 0;
            bitIndex++;
          }
        }
      }
    }

    // Маска накладывается только на модули данных (не на служебные).
    const maskFn = MASKS[mask];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (!isFunction[y][x] && maskFn(x, y)) modules[y][x] = !modules[y][x];
      }
    }

    writeFormat(mask);
    return modules;
  }

  function penaltyScore(modules) {
    const size = modules.length;
    let score = 0;

    // N1: серии одинаковых модулей от 5 подряд.
    for (let y = 0; y < size; y++) {
      let runColor = modules[y][0];
      let runLength = 1;
      for (let x = 1; x < size; x++) {
        if (modules[y][x] === runColor) {
          runLength++;
          if (runLength === 5) score += 3;
          else if (runLength > 5) score += 1;
        } else {
          runColor = modules[y][x];
          runLength = 1;
        }
      }
    }
    for (let x = 0; x < size; x++) {
      let runColor = modules[0][x];
      let runLength = 1;
      for (let y = 1; y < size; y++) {
        if (modules[y][x] === runColor) {
          runLength++;
          if (runLength === 5) score += 3;
          else if (runLength > 5) score += 1;
        } else {
          runColor = modules[y][x];
          runLength = 1;
        }
      }
    }

    // N2: блоки 2×2 одного цвета.
    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const color = modules[y][x];
        if (
          modules[y][x + 1] === color &&
          modules[y + 1][x] === color &&
          modules[y + 1][x + 1] === color
        ) score += 3;
      }
    }

    // N3: рисунок, похожий на finder (1011101 с четырьмя светлыми сбоку).
    const patternA = [true, false, true, true, true, false, true, false, false, false, false];
    const patternB = [false, false, false, false, true, false, true, true, true, false, true];
    function matches(line, start, pattern) {
      for (let i = 0; i < 11; i++) {
        if (line[start + i] !== pattern[i]) return false;
      }
      return true;
    }
    for (let y = 0; y < size; y++) {
      const row = modules[y];
      for (let x = 0; x + 11 <= size; x++) {
        if (matches(row, x, patternA) || matches(row, x, patternB)) score += 40;
      }
    }
    for (let x = 0; x < size; x++) {
      const column = [];
      for (let y = 0; y < size; y++) column.push(modules[y][x]);
      for (let y = 0; y + 11 <= size; y++) {
        if (matches(column, y, patternA) || matches(column, y, patternB)) score += 40;
      }
    }

    // N4: перекос доли тёмных модулей от 50%.
    let darkCount = 0;
    for (const row of modules) for (const cell of row) if (cell) darkCount++;
    const total = size * size;
    const deviation = Math.abs(darkCount * 20 - total * 10);
    score += Math.floor(deviation / total) * 10;
    return score;
  }

  function encode(text) {
    const bytes = utf8Bytes(text);
    const version = pickVersion(bytes.length);
    const data = buildDataCodewords(bytes, version);
    const codewords = splitAndInterleave(data, version);

    let bestModules = null;
    let bestMask = 0;
    let bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      const modules = buildMatrix(version, codewords, mask);
      const score = penaltyScore(modules);
      if (score < bestScore) {
        bestScore = score;
        bestMask = mask;
        bestModules = modules;
      }
    }
    return { version, size: bestModules.length, mask: bestMask, modules: bestModules };
  }

  // ============================== Экран админки ==============================

  const CSS = [
    '.share-app{display:flex;flex-direction:column;gap:8px;min-width:0}',
    '.share-app__note{font-size:12px;line-height:1.35;color:var(--muted)}',
    '.share-card{display:flex;flex-direction:column;gap:6px;padding:8px;min-width:0;',
    'background:var(--card);border:1px solid var(--border);border-radius:10px}',
    '.share-card__head{display:flex;flex-direction:column;gap:2px;min-width:0}',
    '.share-card__title{font-size:14px;font-weight:700;line-height:1.2;color:var(--text)}',
    '.share-card__desc{font-size:12px;line-height:1.35;color:var(--muted)}',
    '.share-card__link{font-size:12px;line-height:1.35;color:var(--primary);',
    'word-break:break-all;overflow-wrap:anywhere;text-decoration:underline;',
    'user-select:text;-webkit-user-select:text}',
    '.share-card__actions{display:flex;flex-wrap:wrap;gap:6px;min-width:0}',
    '.share-btn{flex:1 1 calc(50% - 3px);min-width:0;min-height:44px;padding:6px 8px;',
    'border-radius:8px;border:1px solid var(--border);background:var(--bg);',
    'color:var(--text);font-size:12px;font-weight:600;line-height:1.1;cursor:pointer;',
    'user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;',
    '-webkit-tap-highlight-color:transparent}',
    '.share-btn:active{opacity:.8}',
    '.share-btn--open{border-color:var(--primary);color:var(--primary)}',
    '.share-btn--qr[aria-expanded="true"]{border-color:var(--success);color:var(--success)}',
    '.share-card__qr{display:none;align-self:center;padding:4px;border-radius:8px;',
    'background:#fff}',
    '.share-card__qr.is-open{display:block}',
    '.share-card__qr canvas{display:block;width:auto;height:auto;max-width:100%}'
  ].join('');

  function injectStyle() {
    if (typeof document === 'undefined') return;
    if (document.getElementById('share-app-css')) return;
    const style = document.createElement('style');
    style.id = 'share-app-css';
    style.textContent = CSS;
    document.head.append(style);
  }

  function makeElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function toast(message, isError) {
    if (typeof root.showToastEl === 'function') {
      try { root.showToastEl(message, !!isError); return; } catch (error) { /* ignore */ }
    }
  }

  function fallbackCopy(text) {
    if (typeof document === 'undefined') return false;
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.top = '0';
      area.style.left = '-9999px';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      area.setSelectionRange(0, text.length);
      const ok = typeof document.execCommand === 'function'
        ? document.execCommand('copy')
        : false;
      area.remove();
      return !!ok;
    } catch (error) {
      return false;
    }
  }

  function copyText(text) {
    const nav = root.navigator;
    if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
      return Promise.resolve(nav.clipboard.writeText(text))
        .then(() => true)
        .catch(() => fallbackCopy(text));
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function copyLink(url) {
    return copyText(url).then(ok => {
      toast(ok ? 'Ссылка скопирована' : 'Не удалось скопировать ссылку', !ok);
      return ok;
    });
  }

  function shareLink(app) {
    const nav = root.navigator;
    if (nav && typeof nav.share === 'function') {
      try {
        const result = nav.share({ title: app.name, url: app.url });
        if (result && typeof result.catch === 'function') {
          result.catch(error => {
            if (error && error.name === 'AbortError') return;
            return copyText(app.url).then(ok => {
              toast(ok
                ? 'Ссылка скопирована — вставьте в сообщение'
                : 'Не удалось скопировать ссылку', !ok);
            });
          });
        }
        return;
      } catch (error) { /* переходим к копированию */ }
    }
    copyText(app.url).then(ok => {
      toast(ok
        ? 'Ссылка скопирована — вставьте в сообщение'
        : 'Не удалось скопировать ссылку', !ok);
    });
  }

  function drawQr(canvas, text) {
    const qr = encode(text);
    const quietZone = 4;
    const moduleCount = qr.size + quietZone * 2;
    const scale = Math.max(2, Math.ceil(180 / moduleCount));
    const pixels = moduleCount * scale;
    canvas.width = pixels;
    canvas.height = pixels;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, pixels, pixels);
    ctx.fillStyle = '#000000';
    for (let y = 0; y < qr.size; y++) {
      for (let x = 0; x < qr.size; x++) {
        if (!qr.modules[y][x]) continue;
        ctx.fillRect(
          (x + quietZone) * scale,
          (y + quietZone) * scale,
          scale,
          scale
        );
      }
    }
  }

  function buildCard(app) {
    const card = makeElement('section', 'share-card');
    card.setAttribute('data-app', app.id);

    const head = makeElement('div', 'share-card__head');
    head.append(makeElement('div', 'share-card__title', app.name));
    head.append(makeElement('div', 'share-card__desc', app.description));
    card.append(head);

    const link = makeElement('a', 'share-card__link', app.url);
    link.href = app.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    card.append(link);

    const actions = makeElement('div', 'share-card__actions');

    const openButton = makeElement('button', 'share-btn share-btn--open', 'Открыть');
    openButton.type = 'button';
    openButton.addEventListener('click', () => {
      const win = root.open(app.url, '_blank', 'noopener');
      if (!win) root.location.href = app.url;
    });

    const copyButton = makeElement('button', 'share-btn', 'Скопировать');
    copyButton.type = 'button';
    copyButton.addEventListener('click', () => { copyLink(app.url); });

    const qrButton = makeElement('button', 'share-btn share-btn--qr', 'QR-код');
    qrButton.type = 'button';
    qrButton.setAttribute('aria-expanded', 'false');

    const shareButton = makeElement('button', 'share-btn', 'Отправить');
    shareButton.type = 'button';
    shareButton.addEventListener('click', () => { shareLink(app); });

    actions.append(openButton, copyButton, qrButton, shareButton);
    card.append(actions);

    const qrBox = makeElement('div', 'share-card__qr');
    const canvas = document.createElement('canvas');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'QR-код: ' + app.url);
    qrBox.append(canvas);
    card.append(qrBox);

    let drawn = false;
    qrButton.addEventListener('click', () => {
      const isOpen = qrBox.classList.toggle('is-open');
      qrButton.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      if (isOpen && !drawn) {
        try {
          drawQr(canvas, app.url);
          drawn = true;
        } catch (error) {
          toast('Не удалось построить QR-код', true);
        }
      }
    });

    return card;
  }

  function renderShareAppAdmin() {
    if (typeof document === 'undefined') return false;
    const host = document.getElementById('shareAppRoot');
    if (!host) return false;
    injectStyle();
    host.textContent = '';
    const wrapper = makeElement('div', 'share-app');
    wrapper.append(makeElement(
      'div',
      'share-app__note',
      'Ссылки на приложения и QR-коды: отправьте ссылку или покажите QR-код с экрана.'
    ));
    for (const app of APPS) wrapper.append(buildCard(app));
    host.append(wrapper);
    return true;
  }

  root.SamosvalShareQr = Object.freeze({ encode });
  root.renderShareAppAdmin = renderShareAppAdmin;
})(typeof window !== 'undefined' ? window : globalThis);
