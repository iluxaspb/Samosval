// Аудит 106, №43: помощник стендов берёт тот же состав style-04, что и сборка.
//
// Зачем отдельный тест: стенды `tests/global` и `tests/direction` собирают
// страницу в памяти и сами решают, какой CSS положить на место первого
// блока `<style>`. Если помощник разойдётся с `working-test/modules.json`,
// стенд тихо проверит неполную страницу: правила владельца на экране есть,
// а в проверяемом источнике нет (или наоборот). Поэтому список файлов
// сверяется с рабочей моделью модулей.
//
// Тест читает файлы и модель модулей; сборку не запускает, браузер не открывает.
// Запуск: node --test working-test/source/core/owner-stand-sources.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, '..');
const repo = join(source, '..', '..');
const model = JSON.parse(readFileSync(join(source, '..', 'modules.json'), 'utf8'));
const helperPath = join(repo, 'tests', 'global', 'style_module_sources.py');
const helper = readFileSync(helperPath, 'utf8');

const styleModule = model.modules.find(m => m.name === 'style-04');
const sources = styleModule.sources;

test('помощник стендов знает те же файлы style-04, что и modules.json', () => {
  // Значения в помощнике — строковые литералы BASE и OWNERS; разбираем их
  // из текста, чтобы не зависеть от импорта Python в тесте Node.
  const base = helper.match(/^BASE = "([^"]+)"/m);
  const owners = helper.match(/^OWNERS = \(([\s\S]*?)\)$/m);
  assert.ok(base, 'в помощнике объявлен BASE');
  assert.ok(owners, 'в помощнике объявлен OWNERS');
  const ownerFiles = [...owners[1].matchAll(/"([^"]+)"/g)].map(m => m[1]);
  assert.equal(base[1], sources[0], 'базовый файл помощника совпадает с первым источником модуля');
  assert.deepEqual(ownerFiles, sources.slice(1),
    'файлы владельцев у помощника идут в том же порядке, что в modules.json');
});

test('помощник не подменяет сборку: файлов не пишет и в сеть не ходит', () => {
  // Стенд собирает страницу в памяти. Запись файлов или сеть сделали бы
  // проверку невоспроизводимой и мешали бы параллельным прогонам.
  for (const forbidden of ['requests', 'urllib', 'http.client', 'open(', 'write_text', 'write_bytes']) {
    assert.ok(!helper.includes(forbidden), `в помощнике нет ${forbidden}`);
  }
});

test('стенды не читают только базовый style-04, когда проверяют правила владельцев', () => {
  // Аудит 106, №43: после переноса базовый файл больше не содержит блоков
  // владельцев. Стенд, который берёт лишь `styles/style-04.css`, потерял бы
  // правила удержания и окна настроек, а его проверки стали бы пустыми.
  const stands = [
    'tests/global/line-touch-targets-browser.py',
    'tests/global/line-caption-size-browser.py',
    'tests/global/log-buttons-browser.py',
    'tests/global/nav-order-browser.py',
    'tests/global/paper-scroll-hint-browser.py',
    'tests/global/paper-sticky-truck-browser.py',
    'tests/global/paper-viewer-zoom-restore-browser.py',
    'tests/global/line-btn-contrast-browser.py',
    'tests/global/line-keyboard-hold-browser.py',
    'tests/global/back-layer-browser.py',
    'tests/global/focus-return-browser.py',
    'tests/global/header-compact-browser.py',
    'tests/direction/material-modal-browser.py',
    'tests/direction/report-edit-material-browser.py',
  ];
  for (const rel of stands) {
    const text = readFileSync(join(repo, rel), 'utf8');
    assert.ok(text.includes('style_module_sources'),
      `${rel} берёт стили через помощник модуля, а не один файл базы`);
    // Прямое чтение базового файла осталось бы обходом помощника.
    assert.ok(!/read_text\(\)[^\n]*styles\/style-04\.css/.test(text),
      `${rel} не читает базовый файл напрямую`);
    assert.ok(!['read_bytes()', 'readFileSync'].some(fn => new RegExp(
      `${fn.replace(/[()]/g, '\\$&')}[^\\n]*style-04\\.css`).test(text)),
      `${rel} не берёт только базовый файл`);
  }
});

test('в базовом файле не осталось владельцев, а помощник возвращает весь модуль', () => {
  // Дешёвая сверка без запуска Python: имя участка живёт в файле владельца,
  // поэтому его наличие в базе означало бы неполный перенос.
  const base = readFileSync(join(source, sources[0]), 'utf8');
  for (const owner of styleModule.owners || []) {
    assert.ok(!base.includes(`=== ${owner.section}`),
      `базовый файл не содержит блок «${owner.section}»`);
  }
});
