import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// Проверяем тот самый файл, который уходит в сборку, а не его копию.
const file = fileURLToPath(new URL('./33-link-hint.js', import.meta.url));
const context = vm.createContext({});
vm.runInContext(readFileSync(file, 'utf8'), context, { filename: file });
const hint = context.WorkingTestLinkHint;

test('№97: «нет сети» от браузера не верит, когда сервер только что ответил', () => {
  const now = 1000000;
  assert.equal(
    hint.hintOffline({ onLine: false, lastSuccessAt: now - 5000, now }),
    false,
    'сервер ответил 5 с назад — подсказка «нет сети» ложная'
  );
});

test('№97: подсказке верим, когда сервер молчит дольше окна доверия', () => {
  const now = 1000000;
  assert.equal(hint.hintOffline({ onLine: false, lastSuccessAt: now - 120000, now }), true);
  assert.equal(hint.hintOffline({ onLine: false, lastSuccessAt: 0, now }), true, 'успеха не было вовсе');
});

test('№97: «сеть есть» от браузера не создаёт ложного офлайна', () => {
  const now = 1000000;
  assert.equal(hint.hintOffline({ onLine: true, lastSuccessAt: now - 120000, now }), false);
  assert.equal(hint.hintOffline({ onLine: undefined, lastSuccessAt: 0, now }), false, 'подсказки нет — не мешаем');
});

test('№97: окно доверия задаётся и по умолчанию тридцать секунд', () => {
  assert.equal(hint.TRUST_MS, 30000);
  const now = 1000000;
  assert.equal(hint.hintOffline({ onLine: false, lastSuccessAt: now - 29000, now }), false);
  assert.equal(hint.hintOffline({ onLine: false, lastSuccessAt: now - 31000, now }), true);
});
