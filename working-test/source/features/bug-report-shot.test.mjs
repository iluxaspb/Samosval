// Жалоба №54 (05.12.2026): «Не даёт сделать скриншот».
//
// html2canvas внутри html2pdf не знает современных функций цвета: Chrome
// отдаёт вычисленное значение color-mix() строкой color(srgb …), а разборщик
// html2canvas падает с «Attempting to parse an unsupported color function
// "color"». На экране «Линия» такие цвета есть у вкладок смены и списка людей,
// поэтому снимок не получался вовсе, а человек видел «Скриншот на этом
// устройстве недоступен».
//
// Здесь проверяются чистые помощники: перевод таких цветов в rgb()/rgba() и
// честный текст причины. Сам снимок в браузере проверяет
// tests/global/bug-report-browser.py.
//
// Запуск: node --test working-test/source/features/bug-report-shot.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'bug-report.js'), 'utf8');

function loadModule() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'bug-report.js' });
  return sandbox.SamosvalBugReport;
}

const report = loadModule();

test('№54: цвет color(srgb …) переводится в привычный rgb()', () => {
  // Ровно то, что Chrome отдаёт для color-mix(in srgb, …).
  assert.equal(
    report.shotCssColors('color(srgb 0.795529 0.824863 0.854196)'),
    'rgb(203, 210, 218)');
});

test('№54: прозрачность из color(srgb … / a) сохраняется как rgba()', () => {
  assert.equal(
    report.shotCssColors('color(srgb 1 0 0 / 0.2)'),
    'rgba(255, 0, 0, 0.2)');
});

test('№54: проценты вместо долей тоже понимаются', () => {
  assert.equal(report.shotCssColors('color(srgb 100% 50% 0%)'), 'rgb(255, 128, 0)');
});

test('№54: color(srgb-linear …) переводится в обычный sRGB', () => {
  // 0.5 в линейном пространстве — это 0.7354 в обычном, то есть 188.
  assert.equal(report.shotCssColors('color(srgb-linear 0.5 0.5 0.5)'), 'rgb(188, 188, 188)');
});

test('№54: цвет внутри тени или градиента тоже переводится', () => {
  const shadow = report.shotCssColors('color(srgb 1 0 0 / 0.2) 0px 0px 0px 2px');
  assert.equal(shadow, 'rgba(255, 0, 0, 0.2) 0px 0px 0px 2px');
  const gradient = report.shotCssColors('linear-gradient(color(srgb 0 0 1), color(srgb 1 1 1))');
  assert.equal(gradient, 'linear-gradient(rgb(0, 0, 255), rgb(255, 255, 255))');
  assert.ok(!gradient.includes('color('), 'в градиенте остался непонятный цвет');
});

test('№54: обычные цвета не трогаются', () => {
  assert.equal(report.shotCssColors('rgb(1, 2, 3)'), 'rgb(1, 2, 3)');
  assert.equal(report.shotCssColors('rgba(1, 2, 3, 0.5)'), 'rgba(1, 2, 3, 0.5)');
  assert.equal(report.shotCssColors('#0f172a'), '#0f172a');
  assert.equal(report.shotCssColors('transparent'), 'transparent');
});

test('№54: причина сбоя снимка объясняется по-русски, а не английской ошибкой', () => {
  const text = report.shotFailReason('Attempting to parse an unsupported color function "color"');
  assert.ok(!/unsupported color function/i.test(text), 'английская ошибка осталась: ' + text);
  assert.match(text, /цвет/, text);
});

test('№54: неизвестная причина показывается как есть, но коротко', () => {
  const text = report.shotFailReason('x'.repeat(500));
  assert.ok(text.length <= 160, 'причина не обрезана: ' + text.length);
  assert.equal(report.shotFailReason(''), 'причина неизвестна');
});
