// Жалоба №93 (06.12.2026): «Резерв» в версии Ubuntu показывал технический
// текст «Firebase SDK не загружен: рабочая версия использует Ubuntu API».
// Причина: часть кнопок раздела («Резерв») ходила в Firestore-заглушку, хотя
// копии и их метаданные живут на сервере Ubuntu. Проверяем, что каждая
// операция с копиями в режиме Ubuntu идёт на сервер, а недоступные действия
// говорят понятными словами, а не текстом про Firebase.
//
// Запуск: node --test working-test/source/features/auto-backup-nas.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'auto-backup.js'), 'utf8');

function body(name) {
  const start = source.indexOf('async function ' + name);
  assert.ok(start >= 0, 'есть функция ' + name);
  return source.slice(start, start + 4000);
}

test('№93: список, чтение, создание, удаление и восстановление копий идут на сервер Ubuntu', () => {
  const expected = {
    createBackup: 'nasBackupCommand',
    listBackups: 'nasBackupRead',
    readBackupData: 'nasBackupRead',
    deleteBackup: 'nasBackupCommand',
    restoreBackup: 'nasBackupCommand'
  };
  for (const [name, call] of Object.entries(expected)) {
    const text = body(name);
    assert.match(text, /isNasRuntime\(\)/, name + ': проверяет режим Ubuntu');
    assert.ok(text.includes(call), name + ': вызывает ' + call);
  }
});

test('№93: окно восстановления в Ubuntu читает метаданные с сервера, а не из Firestore', () => {
  const text = body('openRestoreModal');
  assert.match(text, /isNasRuntime\(\)/, 'есть ветка Ubuntu');
  assert.match(text, /nasBackupRead\(id\)/, 'метаданные копии берутся с сервера');
  // Firestore-чтение остаётся только в ветке «не Ubuntu».
  const firestoreRead = text.indexOf('BACKUPS_COLL.doc(id).get');
  const nasRead = text.indexOf('nasBackupRead(id)');
  assert.ok(nasRead >= 0 && firestoreRead > nasRead, 'Firestore-чтение идёт после серверной ветки');
});

test('№93: отметка «важно» в Ubuntu сохраняется на сервере', () => {
  const idx = source.indexOf("c.querySelectorAll('[data-important-id]')");
  assert.ok(idx >= 0, 'обработчик кнопки «важно» найден');
  const text = source.slice(idx, idx + 1200);
  assert.match(text, /isNasRuntime\(\)/, 'есть ветка Ubuntu');
  assert.match(text, /nasBackupCommand\(id, \{ type: 'backup.mark'/, 'отметка уходит на сервер');
});

test('№93: экспорт файла и импорт в Ubuntu объясняют отказ без слов про Firebase', () => {
  assert.match(body('exportFileData'), /В версии Ubuntu файл на диск не выгружается/,
    'экспорт файла объясняет, что делать вместо него');
  assert.match(body('importRows'), /В версии Ubuntu импорт файла отключён/,
    'импорт файла объясняет, что делать вместо него');
  assert.doesNotMatch(source, /'Firebase SDK не загружен/,
    'в разделе «Резерв» нет технического текста про Firebase в сообщениях');
});
