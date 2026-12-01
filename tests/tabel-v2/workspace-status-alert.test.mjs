// Строка состояния табеля — только по нужде (решение владельца 02.12.2026).
//
// Раньше внизу всегда висела строка «Убунту подключён · очередь пуста ·
// локально 0 · конфликты 0»: она ничего не сообщала и занимала место. Теперь
// при порядке элемента нет вовсе, а настоящая проблема (ошибка отправки, нет
// сети, конфликты, неотправленные записи) показывается одной строкой 14 px в
// самом верху экрана.
//
// Запуск: node --test tests/tabel-v2/workspace-status-alert.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', '..', 'working-test', 'tabel-v2', 'workspace.mjs'), 'utf8');

// Берём настоящую функцию из исходника, а не копию: копия разошлась бы с кодом.
function statusArrow() {
  const start = source.indexOf('s.status = () => {');
  assert.ok(start >= 0, 'в workspace.mjs нет s.status');
  const from = source.indexOf('{', source.indexOf('=>', start));
  let depth = 0;
  for (let i = from; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(source.indexOf('()', start), i + 1);
    }
  }
  throw new Error('не найден конец s.status');
}

function makeStatus(overrides = {}) {
  const arrow = statusArrow();
  // eslint-disable-next-line no-new-func
  const build = new Function('s', 'root', 'providerLabel', 'session', 'navigator', 'return ' + arrow + ';');
  const target = { textContent: '', hidden: false, classes: new Set(), classList: null };
  target.classList = {
    toggle(name, on) { if (on) target.classes.add(name); else target.classes.delete(name); },
    contains(name) { return target.classes.has(name); },
  };
  const jobs = overrides.jobs || [];
  const s = {
    remote: overrides.remote !== false,
    store: {
      state: { jobs },
      uploadError: overrides.uploadError || '',
      error: overrides.error || '',
      uploading: overrides.uploading || null,
    },
  };
  const root = { querySelector: selector => (selector === '[data-status]' ? target : null) };
  const fn = build(s, root, () => 'Убунту', { provider: 'ubuntu' }, { onLine: overrides.onLine !== false });
  fn();
  return target;
}

test('порядок: при порядке строки нет вовсе', () => {
  const status = makeStatus();
  assert.equal(status.hidden, true, 'при порядке элемент должен быть скрыт');
  assert.equal(status.textContent, '', 'при порядке текст пустой — без «подключён · очередь пуста»');
});

test('ошибка отправки: строка видна и выделена как ошибка', () => {
  const status = makeStatus({ uploadError: 'сервер вернул 500' });
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /Ошибка отправки/);
  assert.match(status.textContent, /500/);
  assert.equal(status.classList.contains('is-error'), true);
});

test('ошибка синхронизации без отправки: тоже ошибка', () => {
  const status = makeStatus({ error: 'нет доступа' });
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /Ошибка синхронизации/);
  assert.equal(status.classList.contains('is-error'), true);
});

test('нет сети: предупреждение без красного', () => {
  const status = makeStatus({ onLine: false });
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /Нет сети/);
  assert.equal(status.classList.contains('is-error'), false);
});

test('неотправленные записи и конфликты: показаны числами', () => {
  const status = makeStatus({
    jobs: [{ status: 'queued', key: 'a' }, { status: 'queued', key: 'b' }, { status: 'conflict', key: 'c' }],
  });
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /Ждёт отправки: 2/);
  assert.match(status.textContent, /Конфликтов: 1/);
});

test('на устройстве без сервера: строки нет, это штатный режим', () => {
  const status = makeStatus({ remote: false, error: 'На устройстве: сервер не подключён' });
  assert.equal(status.hidden, true, 'режим «на устройстве» не должен занимать строку');
  assert.equal(status.textContent, '');
});

test('ошибка важнее предупреждений: она первая в строке', () => {
  const status = makeStatus({ uploadError: 'boom', onLine: false });
  assert.match(status.textContent, /^Ошибка отправки/);
});

// Разметка: строка стоит в самом верху и до шапки, а внизу её больше нет.
test('разметка: строка проблемы — первый элемент табеля, до шапки', () => {
  const root = source.indexOf('s.root.innerHTML = `');
  assert.ok(root > 0, 'не найден рендер табеля');
  const markup = source.slice(root, source.indexOf('`;', root));
  const alert = markup.indexOf('class="tn-alert" data-status');
  const header = markup.indexOf('<header class="tn-header');
  assert.ok(alert > 0, 'в разметке нет строки проблемы .tn-alert');
  assert.ok(header > alert, 'строка проблемы должна стоять до шапки — в самом верху');
  assert.doesNotMatch(markup, /tn-status"><span data-status/, 'внизу табеля не должно остаться строки состояния');
});

test('стиль: 14 px и скрытие без места', () => {
  const css = readFileSync(join(here, '..', '..', 'working-test', 'tabel-v2', 'workspace.css'), 'utf8');
  const block = css.slice(css.indexOf('.tn-alert {'), css.indexOf('.tn-alert {') + 400);
  assert.match(block, /font-size:\s*14px/, 'строка проблемы — 14 px');
  assert.match(css, /\.tn-alert\[hidden\]\s*\{\s*display:\s*none !important/, 'скрытая строка не занимает место');
});
