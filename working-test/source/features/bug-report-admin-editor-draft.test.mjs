// Жалоба №69 (05.12.2026): «при попытке изменить жалобу окно постоянно
// обновляется, из-за чего не могу ввести текст — меня выбрасывает».
// Причина: админка жалоб перерисовывает карточки каждые 5 секунд через
// innerHTML, а введённый в поле текст не хранился в состоянии — узел input
// создавался заново пустым, фокус терялся.
//
// Проверяем без DOM: черновик полей живёт в состоянии, подставляется обратно
// в разметку, а после перерисовки возвращается фокус и позиция каретки.
//
// Запуск: node --test working-test/source/features/bug-report-admin-editor-draft.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'bug-report-admin.js'), 'utf8');

test('№69: черновик формы действия хранится в состоянии', () => {
  assert.match(source, /let editor = \{ reportId: '', kind: '', value: 3, note: '', duplicateOf: '' \}/,
    'у формы есть поля note и duplicateOf');
  assert.match(source, /function emptyEditor\(\)/, 'есть единая пустая форма');
  const input = /host\.oninput = event => \{[\s\S]*?\n    \};/.exec(source);
  assert.ok(input, 'обработчик ввода найден');
  assert.match(input[0], /\[data-bug-field\]/, 'ввод в поля формы перехватывается');
  assert.match(input[0], /editor\.note = editorField\.value/, 'текст сохраняется в состоянии');
  assert.match(input[0], /editor\.duplicateOf = editorField\.value/, 'номер дубля тоже сохраняется');
});

test('№69: перерисованное поле получает сохранённый текст', () => {
  const editorHtml = /function editorHtml\(id, kind, report\)[\s\S]*?\n  \}/.exec(source);
  assert.ok(editorHtml, 'разметка формы найдена');
  const notes = editorHtml[0].match(/data-bug-field="note" value="' \+ esc\(editor\.note\) \+ '"/g) || [];
  assert.equal(notes.length, 5, 'во всех полях «Комментарий» подставляется черновик: ' + notes.length);
  assert.match(editorHtml[0], /data-bug-field="duplicateOf" value="' \+ esc\(editor\.duplicateOf\) \+ '"/,
    'поле «дубль» тоже помнит введённое');
});

test('№69: нажатие берёт текст из поля, а если поле перерисовалось — из черновика', () => {
  const value = /function fieldValue\(name\)[\s\S]*?\n  \}/.exec(source);
  assert.ok(value, 'чтение поля найдено');
  assert.match(value[0], /node\.value\.trim\(\)/, 'сначала живое поле');
  assert.match(value[0], /String\(editor\[name\] \|\| ''\)\.trim\(\)/, 'иначе сохранённый черновик');
});

test('№69: после перерисовки возвращаются фокус и позиция каретки', () => {
  assert.match(source, /function captureEditorFocus\(\)/, 'есть запоминание фокуса');
  assert.match(source, /selectionStart/, 'запоминается позиция курсора');
  assert.match(source, /function restoreEditorFocus\(saved\)/, 'есть возврат фокуса');
  assert.match(source, /setSelectionRange/, 'курсор ставится на прежнее место');
  const paint = /function paint\(\) \{[\s\S]*?\n  \}/.exec(source);
  assert.ok(paint, 'перерисовка списка найдена');
  assert.match(paint[0], /const focus = captureEditorFocus\(\)/, 'фокус запоминается до замены разметки');
  assert.match(paint[0], /restoreEditorFocus\(focus\)/, 'фокус возвращается после');
  const dash = /function paintDashboard\(\) \{[\s\S]*?\n  \}/.exec(source);
  assert.ok(dash, 'перерисовка сводки найдена');
  assert.match(dash[0], /captureEditorFocus\(\)/, 'сводка тоже помнит фокус');
  assert.match(dash[0], /restoreEditorFocus\(focus\)/, 'сводка возвращает фокус');
});

// Жалоба №94 (06.12.2026): «поле дёргается каждые 10 секунд, голосовой ввод
// сбрасывается». Опрос раз в 5 секунд перерисовывал экран через innerHTML,
// пока человек печатал или было открыто окно жалобы. Пока идёт ввод,
// перерисовку не делаем.
test('№94: перерисовка не мешает вводу и открытому окну жалобы', () => {
  assert.match(source, /function holdRepaint\(\)/, 'есть проверка «сейчас вводят»');
  const hold = /function holdRepaint\(\) \{[\s\S]*?\n  \}/.exec(source);
  assert.ok(hold, 'проверка найдена');
  assert.match(hold[0], /dialog\.bug-report-dialog\[open\]/, 'открытое окно жалобы не перерисовывается');
  assert.match(hold[0], /TEXTAREA/, 'многострочное поле не трогаем');
  assert.match(hold[0], /isContentEditable/, 'голосовой ввод в поле не прерываем');
  const paint = /function paint\(\) \{[\s\S]*?\n  \}/.exec(source);
  assert.match(paint[0], /if \(holdRepaint\(\)\) return;/, 'пока вводят — перерисовки нет');
  const dash = /function paintDashboard\(\) \{[\s\S]*?\n  \}/.exec(source);
  assert.match(dash[0], /if \(holdRepaint\(\)\) return;/, 'сводка тоже ждёт конца ввода');
});

test('№69: черновик очищается после действия, отмены и смены кнопки', () => {
  const operation = /async function operation\(type, payload, okText\)[\s\S]*?\n  \}/.exec(source);
  assert.ok(operation, 'операция найдена');
  assert.match(operation[0], /editor = emptyEditor\(\)/, 'после успешного действия форма пустая');
  const cancel = /if \(target\.closest\('\[data-bug-edit-cancel\]'\)\) \{ editor = emptyEditor\(\)/;
  assert.match(source, cancel, 'отмена очищает черновик');
  const action = /editor = Object\.assign\(emptyEditor\(\), \{ reportId: id, kind: kind/;
  assert.match(source, action, 'переключение действия начинает с пустого поля');
});
