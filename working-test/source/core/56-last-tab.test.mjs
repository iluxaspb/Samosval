// Жалоба №32 (04.12.2026): после обновления сайта открывается та же вкладка,
// на которой человек был, а не всегда «Линия». Проверяем чистые правила
// запоминания раздела и подраздела админки.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const file = fileURLToPath(new URL('./56-last-tab.js', import.meta.url));
const context = vm.createContext({});
vm.runInContext(readFileSync(file, 'utf8'), context, { filename: file });
const lastTab = context.WorkingTestLastTab;

const memory = () => {
  const map = new Map();
  return {
    map,
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
  };
};

test('раздел запоминается и читается', () => {
  const store = memory();
  assert.equal(lastTab.saveTab(store, 'archive'), 'archive');
  assert.equal(lastTab.readTab(store), 'archive');
});

test('табель и плагины не подменяют обычную вкладку', () => {
  const store = memory();
  assert.equal(lastTab.saveTab(store, 'tabel-v2'), '');
  assert.equal(lastTab.saveTab(store, 'plugin-foo'), '');
  assert.equal(lastTab.readTab(store), '');
});

test('подраздел админки запоминается отдельно', () => {
  const store = memory();
  lastTab.saveTab(store, 'admin');
  lastTab.saveAdmin(store, 'bugs');
  assert.equal(lastTab.readTab(store), 'admin');
  assert.equal(lastTab.readAdmin(store), 'bugs');
  assert.equal(lastTab.saveAdmin(store, 'чужое'), '');
});

test('возврат открывает сохранённый раздел один раз', () => {
  const store = memory();
  lastTab.saveTab(store, 'analytics');
  const opened = [];
  const tab = lastTab.restore({ storage: store, open: name => opened.push(name) });
  assert.equal(tab, 'analytics');
  assert.deepEqual(opened, ['analytics']);
});

test('без сохранённого раздела ничего не открывается', () => {
  const opened = [];
  assert.equal(lastTab.restore({ storage: memory(), open: name => opened.push(name) }), '');
  assert.deepEqual(opened, []);
});

test('админка не восстанавливается тому, кому она запрещена', () => {
  const store = memory();
  lastTab.saveTab(store, 'admin');
  const opened = [];
  const tab = lastTab.restore({ storage: store, canAdmin: () => false, open: name => opened.push(name) });
  assert.equal(tab, '');
  assert.deepEqual(opened, []);
});

test('живое приложение запоминает вкладку при каждом переходе', () => {
  const navigation = readFileSync(new URL('./19-navigation.js', import.meta.url), 'utf8');
  assert.match(navigation, /WorkingTestLastTab[\s\S]{0,80}saveTab\(/,
    'switchTab сохраняет выбранный раздел');
});

test('админка запоминает свой подраздел', () => {
  const auth = readFileSync(new URL('./05-authentication.js', import.meta.url), 'utf8');
  assert.match(auth, /WorkingTestLastTab[\s\S]{0,80}saveAdmin\(/,
    'switchAdminTab сохраняет подраздел');
});

// Жалоба №72 (05.12.2026): «При обновлении страницы открывается чат». Вторая
// причина — 'chat' был в списке запоминаемых вкладок: перезагрузка возвращала
// человека в чат и открывала окно, хотя он его закрыл. Чат открывается только
// действием человека (иконка, меню, push), поэтому в запоминание не входит.
test('чат не запоминается как последняя вкладка', () => {
  const store = memory();
  assert.equal(lastTab.saveTab(store, 'chat'), '', 'chat не сохраняется');
  assert.equal(store.getItem('wt-last-tab'), null, 'в хранилище ничего не записано');
  assert.equal(lastTab.pickTab('chat'), '', 'chat не считается вкладкой');
  assert.equal(lastTab.TABS.includes('chat'), false, 'chat убран из списка вкладок');
});

test('старое сохранённое значение chat игнорируется', () => {
  const store = memory();
  store.setItem('wt-last-tab', 'chat');
  assert.equal(lastTab.readTab(store), '', 'старое значение не открывает чат');
  let opened = '';
  const tab = lastTab.restore({ storage: store, open: name => { opened = name; } });
  assert.equal(tab, '', 'restore ничего не открыл');
  assert.equal(opened, '', 'switchTab не вызывался');
});
