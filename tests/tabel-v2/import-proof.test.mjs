// Пункт 48, приёмка: проверка самой проверки импорта.
//
// Две группы:
//  1) статический контракт стенда — фактические опции запуска (песочница,
//     headless, точный origin, блокировка service workers, сбор ошибок);
//  2) отрицательные пробы на синтетических данных в памяти — пропущенный общий
//     файл правил материала, два обращения к entry.mjs, классический .js из
//     test-app, чужой порт, отказ локального модуля.
//
// Пробы не открывают браузер, не читают чужие каталоги и не ходят в сеть:
// браузерная часть import-proof-browser.cjs запускается только при прямом
// запуске файла (require.main === module).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const source = readFileSync(new URL("./import-proof-browser.cjs", import.meta.url), "utf8");
const proof = require("./import-proof-browser.cjs");

const ORIGIN = "http://127.0.0.1:45123";

const LIVE_MODULES = [
  "/working-test/tabel-v2/entry.mjs",
  "/working-test/tabel-v2/material-rules.js",
  "/working-test/tabel-v2/backend.mjs",
  "/working-test/tabel-v2/workspace.mjs",
  "/working-test/tabel-v2/ui.mjs",
  "/working-test/tabel-v2/line.mjs",
  "/working-test/tabel-v2/line-materials.mjs",
  "/working-test/tabel-v2/migration.mjs",
  "/working-test/tabel-v2/grid.mjs",
  "/working-test/tabel-v2/store.mjs",
  "/working-test/tabel-v2/domain.mjs",
  "/working-test/tabel-v2/messages.mjs",
  "/working-test/tabel-v2/summary.mjs",
  "/working-test/tabel-v2/shift-cards.mjs",
  "/working-test/tabel-v2/presence.mjs",
  "/working-test/tabel-v2/settings-menu.mjs",
  "/working-test/tabel-v2/permissions.mjs",
  "/working-test/tabel-v2/table-domain.mjs",
  "/working-test/tabel-v2/formula-engine.mjs",
  "/working-test/tabel-v2/formula-catalog.mjs",
  "/working-test/tabel-v2/cell-merge.mjs",
  "/working-test/tabel-v2/number-input.mjs",
];

const ok = (p) => ({ url: ORIGIN + p, status: 200, failure: null });
const base = () => [
  ok("/tests/tabel-v2/harness.html"),
  ...LIVE_MODULES.map(ok),
];

test("стенд объявляет песочницу, headless и точный origin", () => {
  assert.match(source, /chromiumSandbox:\s*true/, "нет явного chromiumSandbox: true");
  assert.equal(source.includes("--no-sandbox"), false, "в стенде есть отключение песочницы");
  assert.equal(
    source.includes("PLAYWRIGHT_CHROMIUM_SANDBOX"),
    false,
    "песочница управляется переменной окружения",
  );
  assert.match(source, /headless:\s*true/, "нет явного headless: true");
  assert.equal(source.includes("headless: false"), false, "стенд умеет открывать окно");
  for (const env of ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"])
    assert.equal(source.includes("process.env." + env), false, "стенд читает " + env);
  assert.match(source, /url\.origin !== origin/, "origin сравнивается не целиком (с портом)");
  assert.match(source, /serviceWorkers:\s*"block"/, "service workers не блокируются");
  assert.match(source, /requestfailed/, "не собираются отказы запросов");
  assert.match(source, /"response"/, "не собираются ответы (статусы)");
  assert.match(source, /require\.main === module/, "нет чистых функций для отрицательных проб");
  assert.equal(source.includes("(mjs|js)"), true, "фильтр модулей не учитывает классический .js");
});

test("чистый журнал проходит без нарушений", () => {
  const audit = proof.classifyRequests(base(), { origin: ORIGIN });
  assert.deepEqual(audit.violations, [], "ложные нарушения: " + audit.violations.join("; "));
  assert.equal(audit.entryLoads, 1, "entry.mjs посчитан неверно");
  assert.equal(audit.sharedRules, true, "material-rules.js не увиден");
  assert.equal(audit.deadLine.length, 0, "в чистом журнале есть test-app");
  assert.equal(audit.external.length, 0, "в чистом журнале есть внешний origin");
});

test("пропущенный общий файл правил материала обнаруживается", () => {
  const raw = base().filter((x) => !x.url.endsWith("/material-rules.js"));
  const audit = proof.classifyRequests(raw, { origin: ORIGIN });
  assert.equal(audit.sharedRules, false);
  assert.ok(
    audit.violations.some((v) => v.includes("material-rules.js")),
    "пропуск общего .js не обнаружен: " + audit.violations.join("; "),
  );
});

test("два обращения к entry.mjs обнаруживаются по сырым запросам", () => {
  const raw = base();
  raw.push(ok("/working-test/tabel-v2/entry.mjs"));
  const audit = proof.classifyRequests(raw, { origin: ORIGIN });
  assert.equal(audit.entryLoads, 2, "кратность входа потеряна после свёртки в Set");
  assert.ok(
    audit.violations.some((v) => v.includes("entry.mjs") && v.includes("2")),
    "повторный вход не обнаружен: " + audit.violations.join("; "),
  );
});

test("классический .js из test-app обнаруживается", () => {
  const raw = base();
  raw.push(ok("/test-app/tabel-v2/workspace.js"));
  const audit = proof.classifyRequests(raw, { origin: ORIGIN });
  assert.deepEqual(audit.deadLine, ["/test-app/tabel-v2/workspace.js"]);
  assert.ok(
    audit.violations.some((v) => v.includes("/test-app/")),
    "загрузка мёртвой линии не обнаружена",
  );
});

test("чужой порт того же хоста считается внешним запросом", () => {
  const raw = base();
  raw.push({ url: "http://127.0.0.1:45124/working-test/tabel-v2/entry.mjs", status: 200, failure: null });
  raw.push({ url: "http://localhost:45123/working-test/tabel-v2/entry.mjs", status: 200, failure: null });
  const audit = proof.classifyRequests(raw, { origin: ORIGIN });
  assert.deepEqual(
    audit.external,
    ["http://127.0.0.1:45124", "http://localhost:45123"],
    "сравнение только по имени хоста пропустило чужой origin",
  );
  assert.equal(
    audit.violations.some((v) => v.includes("внешний запрос")),
    true,
    "внешний origin не назван нарушением",
  );
});

test("отказ локального модуля (404) не выдаётся за успех", () => {
  const raw = base();
  raw.push({ url: ORIGIN + "/working-test/tabel-v2/backend.mjs", status: 404, failure: null });
  const audit = proof.classifyRequests(raw, { origin: ORIGIN });
  assert.equal(audit.failed.length, 1);
  assert.ok(
    audit.violations.some((v) => v.includes("backend.mjs") && v.includes("404")),
    "404 модуля не обнаружен",
  );
});

test("неудачная загрузка entry.mjs не считается загрузкой", () => {
  const raw = base().map((x) =>
    x.url.endsWith("/entry.mjs") ? { ...x, status: null, failure: "net::ERR_ABORTED" } : x,
  );
  const audit = proof.classifyRequests(raw, { origin: ORIGIN });
  assert.equal(audit.entryLoads, 0, "отказ запроса посчитан как загрузка входа");
  assert.ok(
    audit.violations.some((v) => v.includes("entry.mjs")),
    "отсутствие входа не обнаружено",
  );
});

test("предел 30×20 проверяется на фактических числах", () => {
  assert.deepEqual(proof.checkDataLimits({ trucks: 3, logs: 4 }), []);
  assert.deepEqual(proof.checkDataLimits({ trucks: 30, logs: 20 }), []);
  assert.equal(proof.checkDataLimits({ trucks: 31, logs: 4 }).length, 1);
  assert.equal(proof.checkDataLimits({ trucks: 30, logs: 21 }).length, 1);
  assert.equal(proof.checkDataLimits({ trucks: -1, logs: -1 }).length, 2);
});