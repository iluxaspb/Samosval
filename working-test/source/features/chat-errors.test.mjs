// Ошибки отправки в чате: каждый код отказа переводится в понятную фразу.
// Жалоба №98 (07.12.2026): при недоступном хранилище файлов человек видел
// безликое «server-error» и не знал, что делать. Проверка стережёт, чтобы
// новые коды сервера не оставались без объяснения.
//
// Запуск: node --test working-test/source/features/chat-errors.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'chat.js'), 'utf8');

test('ошибка хранилища файлов объяснена человеку', () => {
  assert.match(source, /code === 'chat-files-unavailable'\) return 'Хранилище файлов недоступно — сообщите администратору'/);
});

test('у каждого кода отказа сервера есть своя фраза', () => {
  for (const code of [
    'forbidden', 'chat-forbidden', 'network', 'timeout', 'invalid-chat-file',
    'invalid-chat-text', 'invalid-chat-attachments', 'invalid-chat-empty',
    'chat-files-unavailable',
  ]) {
    assert.match(source, new RegExp("code === '" + code + "'"), code);
  }
});
