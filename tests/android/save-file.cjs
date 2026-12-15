// Сохранение PNG/CSV: проверяется РЕЗУЛЬТАТ записи, а не наличие вызова.
//
// Оболочка APK отвечает строкой JSON: {"ok":true,"uri":…} либо
// {"ok":false,"error":…}. Пока страница этот ответ не читала, любой отказ
// (нет места, запрет, сбой MediaStore) показывался человеку как «Сохранено».
// Здесь мост подменяется целиком: телефон, эмулятор и сеть не нужны.
//
// Проверяются: успешная запись, отказ оболочки, исключение моста, ошибка
// чтения blob, пустой файл, повтор после отказа, старая оболочка без моста,
// обычное скачивание в браузере и не-JSON ответ прежнего контракта.
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const pngSource = read('working-test/source/core/08-png-export.js');
const reportsSource = read('working-test/source/core/09-reports.js');

// Код берётся из источника, а не переписывается в тесте: иначе тест проверял
// бы свою копию, а в сборку уходил бы другой код.
const saveStart = pngSource.indexOf('  function blobToBase64(');
const saveEnd = pngSource.indexOf('  // === STYLUS ===');
assert(saveStart >= 0 && saveEnd > saveStart, 'не найдено сохранение файла в 08-png-export.js');
const saveCode = pngSource.slice(saveStart, saveEnd);

function between(source, from, to) {
  const start = source.indexOf(from);
  assert(start > 0, 'нет начала куска: ' + from);
  const end = source.indexOf(to, start);
  assert(end > start, 'нет конца куска: ' + to);
  return source.slice(start, end);
}

// Мост и окружение страницы: FileReader читает blob, ссылка записывает
// скачивание, showToastEl собирает все сообщения человеку.
function fixture({bridge = null, shell = null, readerError = false, base64 = 'UE5H'} = {}) {
  const toasts = [], links = [], revoked = [], calls = [];
  class FileReader {
    readAsDataURL(blob) {
      Promise.resolve().then(() => {
        if (readerError) {
          this.error = new Error('чтение не удалось');
          if (this.onerror) this.onerror(this.error);
          return;
        }
        this.result = 'data:' + ((blob && blob.type) || 'application/octet-stream') + ';base64,' + base64;
        if (this.onload) this.onload();
      });
    }
  }
  const link = {
    href: '', download: '',
    click() { links.push({name: this.download, href: this.href}); },
    remove() {},
  };
  const context = {
    window: {SamosvalShell: bridge, SAMOSVAL_SHELL: shell},
    FileReader, Blob,
    document: {createElement: () => link, body: {appendChild() {}}},
    URL: {createObjectURL: () => 'blob:file', revokeObjectURL: url => revoked.push(url)},
    // Отзыв ссылки отложен на 1 с: в тесте он выполняется сразу, чтобы не ждать.
    setTimeout: (fn, ms) => (ms === 1000 ? (fn(), 0) : setTimeout(fn, ms)),
    clearTimeout, console, Promise,
    showToastEl: (html, isError) => toasts.push({html: String(html), isError: !!isError}),
    showError: msg => toasts.push({html: String(msg), isError: true}),
    // Заглушки вызывающего кода — сам тест их не запускает.
    generatePNGFromHTML: async () => new Blob(['PNG'], {type: 'image/png'}),
    html2pdf: () => { throw new Error('html2pdf в этом тесте не нужен'); },
    calls,
  };
  vm.createContext(context);
  vm.runInContext(saveCode + '\nthis.__save = saveBlobFile;\nthis.__download = downloadReportPNG;', context);
  return {context, toasts, links, revoked, calls};
}

const successToasts = toasts => toasts.filter(t => !t.isError);
const lastToast = toasts => toasts[toasts.length - 1] || {html: ''};

test('успех: результат оболочки прочитан, сообщение об успехе одно', async () => {
  const calls = [];
  const f = fixture({
    bridge: {
      saveFile: (name, base64, mime) => {
        calls.push({name, base64, mime});
        return '{"ok":true,"uri":"content://1","name":"x.png"}';
      },
    },
  });
  const result = await f.context.__save(new Blob(['PNG'], {type: 'image/png'}), 'x.png');
  assert.deepEqual(calls, [{name: 'x.png', base64: 'UE5H', mime: 'image/png'}], 'в оболочку ушло имя, байты и тип');
  assert.equal(result.ok, true, 'успех записи подтверждён результатом оболочки');
  assert.deepEqual(successToasts(f.toasts).map(t => t.html), ['✅ Сохранено в «Самосвал»'], 'ровно одно сообщение об успехе');
  assert.equal(f.links.length, 0, 'в оболочке ссылка-скачивание не используется');
});

test('отказ оболочки: успех не объявлен, причина показана', async () => {
  const f = fixture({bridge: {saveFile: () => '{"ok":false,"error":"не удалось создать файл"}'}});
  const result = await f.context.__save(new Blob(['PNG'], {type: 'image/png'}), 'x.png');
  assert.equal(result.ok, false);
  assert.equal(successToasts(f.toasts).length, 0, 'при отказе успех не объявляется');
  assert.match(lastToast(f.toasts).html, /не удалось создать файл/, 'человек видит причину отказа');
  assert.equal(f.links.length, 0, 'отказ не подменяется скачиванием');
});

test('отказ по машинному коду: причина переведена на русский', async () => {
  const f = fixture({bridge: {saveFile: () => '{"ok":false,"code":"no-space"}'}});
  const result = await f.context.__save(new Blob(['PNG'], {type: 'image/png'}), 'x.png');
  assert.equal(result.ok, false);
  assert.match(lastToast(f.toasts).html, /места/i, 'код отказа объяснён понятным текстом');
  assert.equal(successToasts(f.toasts).length, 0);
});

test('исключение моста не теряется и не объявляет успех', async () => {
  const f = fixture({bridge: {saveFile: () => { throw new Error('bridge exploded'); }}});
  const result = await f.context.__save(new Blob(['PNG'], {type: 'image/png'}), 'x.png');
  assert.equal(result.ok, false);
  assert.equal(successToasts(f.toasts).length, 0, 'падение моста не выдаётся за сохранение');
  assert.match(lastToast(f.toasts).html, /не ответила|не удалось/i);
});

test('ошибка чтения файла видна человеку, в оболочку ничего не уходит', async () => {
  let called = 0;
  const f = fixture({readerError: true, bridge: {saveFile: () => { called += 1; return '{"ok":true}'; }}});
  const result = await f.context.__save(new Blob(['PNG'], {type: 'image/png'}), 'x.png');
  assert.equal(called, 0, 'непрочитанный файл не отправляется в оболочку');
  assert.equal(result.ok, false);
  assert.equal(successToasts(f.toasts).length, 0);
  assert.equal(lastToast(f.toasts).isError, true, 'отказ показан как ошибка');
});

test('пустой файл не отправляется в оболочку и не выдаётся за успех', async () => {
  let called = 0;
  const f = fixture({base64: '', bridge: {saveFile: () => { called += 1; return '{"ok":true}'; }}});
  const result = await f.context.__save(new Blob([], {type: 'image/png'}), 'x.png');
  assert.equal(called, 0, 'пустой base64 не уходит в оболочку (иначе файл 0 байт)');
  assert.equal(result.ok, false);
  assert.match(lastToast(f.toasts).html, /пуст/i);
});

test('повтор после отказа: второй вызов сохраняет и даёт одно сообщение', async () => {
  let attempt = 0;
  const f = fixture({
    bridge: {
      saveFile: () => {
        attempt += 1;
        return attempt === 1 ? '{"ok":false,"error":"нет места"}' : '{"ok":true,"uri":"content://2"}';
      },
    },
  });
  const blob = new Blob(['PNG'], {type: 'image/png'});
  const first = await f.context.__save(blob, 'x.png');
  const second = await f.context.__save(blob, 'x.png');
  assert.equal(first.ok, false, 'первый раз сохранение не удалось');
  assert.equal(second.ok, true, 'повтор после отказа сохраняет');
  assert.deepEqual(successToasts(f.toasts).map(t => t.html), ['✅ Сохранено в «Самосвал»'], 'успех объявлен ровно один раз — за удачную попытку');
  assert.equal(f.links.length, 0);
});

test('старая оболочка без моста: честный отказ вместо ложного успеха', async () => {
  const f = fixture({shell: 'apk', bridge: null});
  const result = await f.context.__save(new Blob(['PNG'], {type: 'image/png'}), 'x.png');
  assert.equal(result.ok, false);
  assert.equal(f.links.length, 0, 'ссылка внутри WebView не сохраняет файл');
  assert.equal(successToasts(f.toasts).length, 0, 'успех не выдумывается');
  assert.match(lastToast(f.toasts).html, /обновите приложение|не удалось сохранить/i);
});

test('оболочка без saveFile (частичный мост): тоже честный отказ', async () => {
  const f = fixture({shell: 'apk', bridge: {}});
  const result = await f.context.__save(new Blob(['PNG'], {type: 'image/png'}), 'x.png');
  assert.equal(result.ok, false);
  assert.equal(f.links.length, 0);
  assert.equal(successToasts(f.toasts).length, 0);
});

test('браузер без моста: обычное скачивание и отзыв ссылки', async () => {
  const f = fixture({bridge: null});
  const result = await f.context.__save(new Blob(['PNG'], {type: 'image/png'}), 'report.png');
  assert.equal(result.ok, true, 'скачивание в браузере работает как раньше');
  assert.deepEqual(f.links.map(l => l.name), ['report.png']);
  assert.deepEqual(f.revoked, ['blob:file']);
});

test('мост ответил не JSON (прежний контракт): успех не выдумывается', async () => {
  for (const answer of [undefined, null, '', 'saved', 42]) {
    const f = fixture({bridge: {saveFile: () => answer}});
    const result = await f.context.__save(new Blob(['PNG'], {type: 'image/png'}), 'x.png');
    assert.equal(result.ok, false, 'неизвестный ответ оболочки не считается сохранением: ' + String(answer));
    assert.equal(successToasts(f.toasts).length, 0, 'успех не объявлен при ответе ' + String(answer));
  }
});

// Вызывающий код проверяется вместе с настоящим сохранением: сообщение об
// успехе должен выдавать один владелец, иначе отказ снова станет «готово».
function exportFixture({bridge}) {
  const toasts = [];
  const element = () => {
    const node = {
      style: {}, className: '', innerHTML: '', children: [], parentNode: null,
      scrollWidth: 1400, scrollHeight: 1000,
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      removeChild(child) { this.children = this.children.filter(n => n !== child); child.parentNode = null; },
      append(child) { return this.appendChild(child); },
      remove() { if (this.parentNode) this.parentNode.removeChild(this); },
      click() {}, removeAttribute() {}, setAttribute() {},
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({left: 0, top: 0, right: 1400, bottom: 1000, width: 1400, height: 1000}),
      querySelector: () => null,
    };
    return node;
  };
  const body = element();
  const context = {
    state: {shift: {objectId: 'obj', objectName: 'Объект', startDate: '2026-12-13'}, truckStatus: {}},
    showToastEl: (html, isError) => toasts.push({html: String(html), isError: !!isError}),
    showError: msg => toasts.push({html: String(msg), isError: true}),
    hasPermission: () => true,
    getLogs: () => [{isGAI: false, truckId: 't1', volume: 7, timestamp: 1}],
    getActiveLineIds: () => ['t1'],
    objectTitle: (_id, fallback) => fallback,
    buildReportHTML: () => '<table></table>',
    generatePNGFromHTML: async () => new Blob(['PNG'], {type: 'image/png'}),
    Blob, Date, Promise, console, clearTimeout,
    setTimeout: (fn, ms) => (ms === 1000 ? (fn(), 0) : setTimeout(fn, ms)),
    URL: {createObjectURL: () => 'blob:png', revokeObjectURL() {}},
    document: {createElement: element, body, getElementById: () => null, fonts: {load: () => Promise.resolve(), ready: Promise.resolve()}},
    window: {SamosvalShell: bridge, SAMOSVAL_SHELL: null},
  };
  class FileReader {
    readAsDataURL(blob) {
      Promise.resolve().then(() => {
        this.result = 'data:' + ((blob && blob.type) || 'application/octet-stream') + ';base64,UE5H';
        if (this.onload) this.onload();
      });
    }
  }
  context.FileReader = FileReader;
  vm.createContext(context);
  vm.runInContext(saveCode, context);
  // Отрисовку PNG подменяем после загрузки источника: проверяем сохранение, а
  // не html2pdf. Иначе падение растеризации маскирует главный дефект.
  context.generatePNGFromHTML = async () => new Blob(['PNG'], {type: 'image/png'});
  context.html2pdf = () => { throw new Error('html2pdf в этом тесте не нужен'); };
  vm.runInContext(between(pngSource, '  async function exportCurrentReportPNG(', '\n  async function exportArchivePNG(')
    + '\nthis.__export = exportCurrentReportPNG;', context);
  return {context, toasts};
}

test('живой PNG: отказ сохранения не даёт второго сообщения об успехе', async () => {
  const f = exportFixture({bridge: {saveFile: () => '{"ok":false,"code":"no-space"}'}});
  await f.context.__export('regular');
  const success = f.toasts.filter(t => !t.isError).map(t => t.html);
  assert.ok(!success.some(html => /PNG готов|Сохранено/i.test(html)), 'после отказа нет сообщения об успехе: ' + success.join(' | '));
  assert.equal(f.toasts[f.toasts.length - 1].isError, true, 'отказ виден человеку');
});

test('живой PNG: успешная запись даёт одно сообщение', async () => {
  const f = exportFixture({bridge: {saveFile: () => '{"ok":true,"uri":"content://3","name":"x.png"}'}});
  await f.context.__export('regular');
  const success = f.toasts.filter(t => !t.isError && /PNG готов|Сохранено/i.test(t.html));
  assert.equal(success.length, 1, 'ровно одно сообщение об успехе, а не два: ' + JSON.stringify(f.toasts));
});

test('CSV: отказ сохранения не выдаётся за «Скачан Excel»', async () => {
  const code = between(reportsSource, '  function exportCSV()', '\n  // === АРХИВ ===');
  const toasts = [];
  const context = {
    state: {shift: {objectId: 'obj'}, truckStatus: {}},
    showGAITable: false,
    getLogs: () => [{isGAI: false, truckId: 't1', volume: 7, timestamp: 1, timeStr: '10:15'}],
    getActiveLineIds: () => ['t1'],
    findTruck: id => ({id, brand: 'Самосвал', number: 'А001АА'}),
    showToastEl: (html, isError) => toasts.push({html: String(html), isError: !!isError}),
    showError: msg => toasts.push({html: String(msg), isError: true}),
    Blob, URL: {createObjectURL: () => 'blob:csv', revokeObjectURL() {}},
    document: {createElement: () => ({click() {}, remove() {}}), body: {appendChild() {}}},
    window: {__saveBlobFile: async () => ({ok: false, reason: 'нет места'})},
    Promise, console,
  };
  vm.createContext(context);
  vm.runInContext(code + '\nthis.__csv = exportCSV;', context);
  await context.__csv();
  assert.equal(toasts.filter(t => !t.isError && /Скачан Excel/i.test(t.html)).length, 0,
    'при отказе записи «Скачан Excel» не показывается');
});

// Архивный PNG (paper-viewer) и PNG плагина — такие же потребители того же
// контракта. Своё сообщение об успехе они обязаны выдавать только после
// подтверждённой записи, иначе отказ снова станет «сохранено».
const paperSource = read('working-test/source/features/paper-viewer.js');
const pluginSource = read('working-test/source/core/04-subscriptions.js');

function archiveFixture(saveResult) {
  const toasts = [];
  const element = () => {
    const node = {
      style: {}, children: [], parentNode: null,
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      removeChild(child) { this.children = this.children.filter(n => n !== child); child.parentNode = null; },
      append(child) { return this.appendChild(child); },
      remove() { if (this.parentNode) this.parentNode.removeChild(this); },
      querySelector: () => null,
      getBoundingClientRect: () => ({left: 0, top: 0, right: 1400, bottom: 1000, width: 1400, height: 1000}),
    };
    return node;
  };
  const body = element();
  const button = {disabled: false};
  const canvas = {width: 1400, height: 1000, toBlob: done => done(new Blob(['PNG'], {type: 'image/png'}))};
  const worker = {
    prop: {container: element(), overlay: element()},
    pending: Promise.resolve(),
    set() { return this; },
    from() { return this; },
    toContainer() { this.pending = this.pending.then(() => { this.prop.container = element(); }); return this; },
    then(fn) { this.pending = this.pending.then(() => fn.call(this)); return this; },
    toCanvas() { return {get: () => this.pending.then(() => canvas)}; },
  };
  const context = {
    archiveSnapshot: {date: '2026-12-13'}, viewingArchiveGAITable: false,
    allowed: () => true, gaiAllowed: () => true,
    host: {querySelector: sel => (sel.includes('archive-paper-wrapper') ? element() : button)},
    clonePaper: () => element(),
    showToastEl: (html, isError) => toasts.push({html: String(html), isError: !!isError}),
    showError: msg => toasts.push({html: String(msg), isError: true}),
    console, Blob, Promise, setTimeout, clearTimeout,
    document: {createElement: element, body, fonts: {ready: Promise.resolve()}},
    URL: {createObjectURL: () => 'blob:png', revokeObjectURL() {}},
    window: {html2pdf: () => worker, __saveBlobFile: saveResult},
  };
  vm.createContext(context);
  const start = paperSource.indexOf('window.saveArchivePNG=window.exportArchivePNG=async function()');
  // Конец функции ищем по её собственному закрытию, а не по хвосту всего
  // файла: после №29 за функцией идут обёртка renderReport и syncScrollHints,
  // поэтому прежняя привязка к '\n    };\n  }\n})();' больше не находит конец.
  const end = paperSource.indexOf('\n    };\n', start);
  assert(start > 0 && end > start, 'не найдена функция архивного PNG в paper-viewer.js');
  vm.runInContext(paperSource.slice(start, end + '\n    };'.length)
    + '\nthis.__archive = window.exportArchivePNG;', context);
  return {context, toasts};
}

test('архивный PNG: отказ записи не даёт «Отчёт PNG сохранён»', async () => {
  const f = archiveFixture(async () => {
    // Настоящий saveBlobFile сам показывает причину отказа — повторяем контракт.
    f.toasts.push({html: '⚠️ Не удалось сохранить файл: нет места', isError: true});
    return {ok: false, reason: 'нет места'};
  });
  await f.context.__archive();
  assert.equal(f.toasts.filter(t => !t.isError && /Отчёт PNG сохранён/i.test(t.html)).length, 0,
    'после отказа нет сообщения об успехе');
  assert.equal(f.toasts[f.toasts.length - 1].isError, true, 'отказ виден человеку');
  assert.equal(f.context.host.querySelector('#archiveSavePngBtn,button[onclick="exportArchivePNG()"]').disabled, false,
    'кнопка снова доступна');
});

test('архивный PNG: успешная запись даёт одно сообщение', async () => {
  const f = archiveFixture(async (_blob, _name, successHtml) => {
    f.toasts.push({html: String(successHtml || '✅ Сохранено в «Самосвал»'), isError: false});
    return {ok: true};
  });
  await f.context.__archive();
  const success = f.toasts.filter(t => !t.isError && /Отчёт PNG сохранён/i.test(t.html));
  assert.equal(success.length, 1, 'ровно одно сообщение об успехе: ' + JSON.stringify(f.toasts));
});

test('PNG плагина: отказ записи не даёт «✅ PNG готов»', async () => {
  const toasts = [], host = {innerHTML: '', children: [], appendChild(n) { this.children.push(n); }};
  const context = {
    pluginPdfButtons: [{label: 'PDF плагин', generateHtmlFn: () => '<p>plugin</p>'}],
    document: {getElementById: () => host, createElement: () => ({style: {}, className: '', textContent: '', onclick: null})},
    showToastEl: (html, isError) => toasts.push({html: String(html), isError: !!isError}),
    showError: msg => toasts.push({html: String(msg), isError: true}),
    generatePNGFromHTML: async () => new Blob(['PNG'], {type: 'image/png'}),
    downloadReportPNG: async () => ({ok: false, reason: 'нет места'}),
    Blob, Promise, console, Date,
  };
  vm.createContext(context);
  const start = pluginSource.indexOf('  function renderPluginPdfButtons()');
  const end = pluginSource.indexOf('  function renderPluginsList()', start);
  assert(start > 0 && end > start, 'не найдена renderPluginPdfButtons');
  vm.runInContext(pluginSource.slice(start, end) + '\nthis.__render = renderPluginPdfButtons;', context);
  context.__render();
  await host.children[0].onclick();
  assert.equal(toasts.filter(t => !t.isError && /PNG готов/i.test(t.html)).length, 0,
    'при отказе записи «PNG готов» не показывается');
});
