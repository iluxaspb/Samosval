// Регрессионный тест (задача №3, 02.12.2026): строка состояния табеля.
// Раньше внизу висела полоса «Убунту подключён · очередь пуста · …», а данные
// дублировались сверху растущим многострочным блоком. Теперь нижней строки нет,
// состояние показывается одной строкой 14 px вверху и только при проблеме;
// длинный текст едет бегущей строкой. Кнопок «↻» и «Конфликты» в шапке нет:
// конфликты показывает автоматическое модальное окно (жалоба №19, 04.12.2026).
// Запуск: node --test working-test/source/core/tabel-status-line.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const mjs = readFileSync(path.join(here, "../../tabel-v2/workspace.mjs"), "utf8");
const css = readFileSync(path.join(here, "../../tabel-v2/workspace.css"), "utf8");

// Кусок разметки шапки: так проверяем, что кнопки действительно внутри неё.
const headerHtml = () => {
  const start = mjs.indexOf('<header class="tn-header');
  const end = mjs.indexOf("</header>", start);
  assert.ok(start >= 0 && end > start, "в workspace.mjs есть разметка tn-header");
  return mjs.slice(start, end);
};

// Тело функции s.status() — от объявления до подписки на события store.
const statusBody = () => {
  const start = mjs.indexOf("s.status = () => {");
  const end = mjs.indexOf("s.store.listeners.add(s.status)", start);
  assert.ok(start >= 0 && end > start, "в workspace.mjs есть s.status()");
  return mjs.slice(start, end);
};

// Блок правила CSS по точному селектору.
const cssBlock = (selector) => {
  const start = css.indexOf(selector + " {");
  assert.ok(start >= 0, `в workspace.css есть правило ${selector}`);
  const end = css.indexOf("}", start);
  return css.slice(start, end);
};

test("нижней строки состояния (footer.tn-status) больше нет", () => {
  assert.equal(mjs.includes('<footer class="tn-status">'), false);
  assert.equal(mjs.includes(".tn-status\").before("), false);
  assert.equal(/\.tn-status\s*\{/.test(css), false, "правило .tn-status удалено");
  assert.equal(/\.tn-alert/.test(css), false, "старое .tn-alert удалено");
});

test("кнопок «↻» и «Конфликты» в шапке больше нет: конфликты показываются сами", () => {
  const header = headerHtml();
  assert.doesNotMatch(header, /btn\("↻",\s*"sync"/);
  assert.doesNotMatch(header, /btn\("Конфликты",\s*"conflicts"/);
  // Обработчики удалены вместе с разметкой: мёртвых querySelector не остаётся.
  assert.equal(mjs.includes('querySelector("[data-action=sync]")'), false);
  assert.equal(mjs.includes('querySelector("[data-action=conflicts]")'), false);
  // Автоматический показ конфликтов по-прежнему подключён к табелю.
  assert.match(mjs, /s\.conflictUI\s*=\s*autoConflicts\(s\)/);
});

test("верхняя строка — компактная tn-status-line высотой 14 px", () => {
  assert.equal(mjs.includes('class="tn-status-line" data-status'), true);
  const block = cssBlock(".tn-status-line");
  assert.match(block, /height:\s*14px/);
  assert.match(block, /overflow:\s*hidden/);
  assert.match(block, /white-space:\s*nowrap/);
  assert.match(cssBlock(".tn-status-line[hidden]"), /display:\s*none\s*!important/);
  assert.match(cssBlock(".tn-status-line.is-error"), /color:\s*#a82020/);
});

test("бегущая строка включается классом is-marquee и уважает reduced-motion", () => {
  const move = css.indexOf(".tn-status-line.is-marquee .tn-status-move {");
  assert.ok(move >= 0, "есть правило анимации для .tn-status-move");
  assert.match(css.slice(move, css.indexOf("}", move)), /animation:\s*tn-status-marquee/);
  assert.match(css, /@keyframes\s+tn-status-marquee/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  const reduced = css.indexOf("@media (prefers-reduced-motion: reduce)");
  assert.match(css.slice(reduced, reduced + 220), /animation:\s*none/);
});

test("s.status() пишет дорожку с текстом и включает бегущий режим длинным сообщениям", () => {
  const body = statusBody();
  assert.match(body, /tn-status-track/);
  assert.match(body, /tn-status-move/);
  assert.match(body, /tn-status-text/);
  assert.match(body, /text\.length\s*>\s*40/);
  assert.match(body, /classList\.toggle\("is-marquee",\s*marquee\)/);
  // Вторая копия текста — только для бегущей строки.
  assert.match(body, /marquee \?[\s\S]*aria-hidden="true"/);
  // Скрытие и красный вариант остались прежними.
  assert.match(body, /target\.hidden = !text/);
  assert.match(body, /classList\.toggle\("is-error"/);
});
