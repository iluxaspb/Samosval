// Строка состояния табеля — только по нужде (решение владельца 02.12.2026).
//
// Раньше внизу всегда висела строка «Убунту подключён · очередь пуста ·
// локально 0 · конфликты 0»: она ничего не сообщала и занимала место. Потом её
// данные перенесли наверх, но строка росла в многострочный блок на пол-экрана.
// Теперь нижней строки нет вовсе, а настоящая проблема (ошибка отправки, нет
// сети, конфликты, неотправленные записи) показывается ОДНОЙ строкой 14 px в
// самом верху экрана и едет бегущей строкой, как в шапке «Линии».
//
// Запуск: node --test tests/tabel-v2/workspace-status-alert.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', '..', 'working-test', 'tabel-v2', 'workspace.mjs'), 'utf8');
const css = readFileSync(join(here, '..', '..', 'working-test', 'tabel-v2', 'workspace.css'), 'utf8');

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

// Заглушка строки: у настоящего элемента есть dataset, innerHTML, hidden и
// classList. Текст читаем из dataset.text — так s.status() запоминает его,
// чтобы не перезапускать анимацию на каждой перерисовке.
function makeStatus(overrides = {}) {
  const arrow = statusArrow();
  // eslint-disable-next-line no-new-func
  const build = new Function('s', 'root', 'providerLabel', 'session', 'navigator', 'esc', 'return ' + arrow + ';');
  const target = { dataset: {}, hidden: false, innerHTML: '', classes: new Set(), classList: null };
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
  const esc = value => String(value == null ? '' : value)
    .replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const fn = build(s, root, () => 'Убунту', { provider: 'ubuntu' }, { onLine: overrides.onLine !== false }, esc);
  fn();
  // Для проверок удобен «видимый текст»: он лежит в dataset.text.
  target.textContent = target.dataset.text || '';
  return target;
}

test('порядок: при порядке строки нет вовсе', () => {
  const status = makeStatus();
  assert.equal(status.hidden, true, 'при порядке элемент должен быть скрыт');
  assert.equal(status.textContent, '', 'при порядке текст пустой — без «подключён · очередь пуста»');
  assert.equal(status.innerHTML, '', 'скрытая строка не держит разметку');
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

// Длинное сообщение не растягивает строку: оно едет бегущей строкой двумя
// одинаковыми копиями (стык незаметен). Короткое стоит на месте.
test('длинное сообщение едет бегущей строкой, короткое стоит', () => {
  const long = makeStatus({ uploadError: 'сервер вернул 500, повторяем отправку уже несколько минут подряд' });
  assert.equal(long.classList.contains('is-marquee'), true, 'длинное сообщение должно бежать');
  assert.equal((long.innerHTML.match(/tn-status-text/g) || []).length, 2, 'у бегущей строки две копии текста');

  const short = makeStatus({ uploadError: 'boom' });
  assert.equal(short.classList.contains('is-marquee'), false, 'короткое сообщение стоит на месте');
  assert.equal((short.innerHTML.match(/tn-status-text/g) || []).length, 1, 'у стоящего сообщения одна копия');
});

// Разметка: строка стоит в самом верху и до шапки, а внизу её больше нет.
test('разметка: строка проблемы — первый элемент табеля, до шапки', () => {
  const root = source.indexOf('s.root.innerHTML = `');
  assert.ok(root > 0, 'не найден рендер табеля');
  const markup = source.slice(root, source.indexOf('`;', root));
  const line = markup.indexOf('class="tn-status-line" data-status');
  const header = markup.indexOf('<header class="tn-header');
  assert.ok(line > 0, 'в разметке нет строки проблемы .tn-status-line');
  assert.ok(header > line, 'строка проблемы должна стоять до шапки — в самом верху');
  assert.doesNotMatch(markup, /<footer class="tn-status"/, 'нижней строки состояния быть не должно');
});

test('стиль: одна строка 14 px, скрытие без места и бегущий текст', () => {
  const start = css.indexOf('.tn p.tn-status-line {');
  assert.ok(start >= 0, 'нет правила .tn p.tn-status-line');
  const block = css.slice(start, css.indexOf('}', start));
  assert.match(block, /height:\s*14px/, 'строка проблемы — 14 px');
  assert.match(block, /overflow:\s*hidden/, 'лишнее не должно вылезать за строку');
  assert.match(block, /white-space:\s*nowrap/, 'строка обязана оставаться одной строкой');
  assert.match(css, /\.tn-status-line\[hidden\]\s*\{\s*display:\s*none !important/, 'скрытая строка не занимает место');
  assert.match(css, /\.tn-status-line\.is-marquee \.tn-status-move\s*\{\s*animation:/, 'длинный текст должен бежать');
});
