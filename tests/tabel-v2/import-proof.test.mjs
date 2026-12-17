// Пункт 48, приёмка: проверка самой проверки импорта.
//
// Группы:
//  1) статический контракт стенда — фактические опции запуска (песочница,
//     headless, точный origin, блокировка service workers, сбор ошибок), запрет
//     намеренного включения программной графики и определение hosted-раннера;
//  2) решения о видеокарте в памяти: локально требуется положительный Radeon
//     RADV GFX1150, на hosted Actions конкретный GPU не требуется;
//  3) отрицательные пробы на синтетических данных в памяти — пропущенный общий
//     файл правил материала, порог ≥20 только по .mjs, два обращения к
//     entry.mjs, классический .js из test-app, чужой порт, отказ модуля;
//  4) журнал печатает фактические числа машин и рейсов.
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

// Фактическая строка видеокарты этого сервера (прогон GREEN 17.12.2026).
const RADV =
  "ANGLE (AMD, Vulkan 1.4.318 (AMD Radeon 890M Graphics (RADV GFX1150) (0x0000150E)), radv)";
const SWIFTSHADER =
  "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)";
const LLVMPIPE = "llvmpipe (LLVM 15.0.7, 256 bits)";
const NVIDIA = "ANGLE (NVIDIA, Vulkan 1.3.0 (NVIDIA GeForce RTX 3060 (0x00002504)), NVIDIA)";
const OTHER_RADEON = "ANGLE (AMD, Vulkan 1.4.318 (AMD Radeon 780M (RADV GFX1103)), radv)";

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
const LIVE_MJS = LIVE_MODULES.filter((p) => p.endsWith(".mjs"));

const ok = (p) => ({ url: ORIGIN + p, status: 200, failure: null });
const base = () => [ok("/tests/tabel-v2/harness.html"), ...LIVE_MODULES.map(ok)];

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

test("подтверждение песочницы fail-closed: отрицание и пустой статус — не успех", () => {
  // RED на 6f59811b: подстрочный regex принимал «You are not adequately sandboxed.»,
  // потому что искал подстроку «adequately sandboxed» в отрицательной строке.
  for (const [text, why] of [
    ["You are not adequately sandboxed.", "отрицание с подстрокой"],
    ["Sandbox Status\nYou are not adequately sandboxed.", "отрицание после заголовка"],
    ["Sandbox is disabled.", "выключенная песочница"],
    ["sandbox disabled", "выключенная песочница без is"],
    ["Sandboxing is disabled.", "выключена через sandboxing"],
    ["Sandbox is not enabled.", "явное is not enabled"],
    ["", "пустой ответ"],
    ["   \n\t", "только пробелы"],
    [null, "нет текста"],
    [undefined, "нет аргумента"],
    ["Sandbox Status", "один заголовок"],
  ]) {
    const status = proof.sandboxStatus(text);
    assert.equal(status.ok, false, "песочница принята как включённая: " + why);
    assert.ok(status.reason.length > 0, "отказ без причины: " + why);
  }
});

test("явная положительная строка песочницы проходит", () => {
  for (const text of [
    "You are adequately sandboxed.",
    "Sandbox Status\nYou are adequately sandboxed.\nPID namespaces\tYes",
    "Sandbox is enabled",
    "Sandbox Status\r\nSandbox is enabled\r\n",
  ]) {
    const status = proof.sandboxStatus(text);
    assert.equal(status.ok, true, "положительный статус отклонён: " + text);
  }
});

test("стенд подтверждает песочницу явной строкой, а не подстрокой", () => {
  assert.match(source, /sandboxStatus\(/, "стенд не использует разбор статуса песочницы");
  assert.equal(
    source.includes("adequately sandboxed|sandbox is enabled"),
    false,
    "остался подстрочный regex, принимающий отрицание",
  );
  const neg = source.indexOf("for (const hint of SANDBOX_NEGATIVE)");
  const pos = source.indexOf("for (const explicit of SANDBOX_POSITIVE)");
  assert.ok(neg > 0 && pos > neg, "отрицания проверяются не до положительной строки");
});

test("стенд не включает программную графику намеренно", () => {
  for (const flag of [
    "--enable-unsafe-swiftshader",
    "--use-angle=swiftshader",
    "--use-gl=swiftshader",
    "--disable-gpu",
    "LIBGL_ALWAYS_SOFTWARE",
    "GALLIUM_DRIVER",
  ])
    assert.equal(source.includes(flag), false, "стенд содержит " + flag);
  assert.match(source, /--use-angle=vulkan/, "стенд не просит Vulkan/видеокарту");
  assert.match(source, /--ignore-gpu-blocklist/, "стенд не снимает блокировку видеокарты");
});

test("hosted-раннер определяется по двум признакам, а не по CI", () => {
  assert.equal(
    proof.isHostedActions({ GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" }),
    true,
  );
  assert.equal(proof.isHostedActions({ GITHUB_ACTIONS: "true" }), false, "хватило GITHUB_ACTIONS");
  assert.equal(proof.isHostedActions({ CI: "true" }), false, "обычный CI принят за hosted Actions");
  assert.equal(
    proof.isHostedActions({ CI: "true", GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" }),
    false,
    "self-hosted принят за hosted Actions",
  );
  assert.equal(proof.isHostedActions({ RUNNER_ENVIRONMENT: "github-hosted" }), false);
  assert.equal(proof.isHostedActions({}), false);
  assert.match(source, /RUNNER_ENVIRONMENT/, "стенд не смотрит на RUNNER_ENVIRONMENT");
  assert.match(source, /GITHUB_ACTIONS/, "стенд не смотрит на GITHUB_ACTIONS");
});

test("локально требуется положительный Radeon RADV GFX1150", () => {
  const good = proof.graphicsGate(RADV, false);
  assert.equal(good.ok, true, "свой Radeon не прошёл локальную пробу: " + good.reason);
  assert.equal(good.software, false, "свой Radeon назван программным");
  for (const [renderer, why] of [
    [SWIFTSHADER, "SwiftShader"],
    [LLVMPIPE, "llvmpipe"],
    ["NO-WEBGL", "отсутствие WebGL"],
    ["", "пустая строка"],
    [undefined, "нет строки"],
    [NVIDIA, "чужая видеокарта"],
    [OTHER_RADEON, "другая модель Radeon"],
    ["ANGLE (AMD, Vulkan 1.4.318 (AMD Radeon 890M Graphics), radeonsi)", "нет RADV/GFX1150"],
  ]) {
    const gate = proof.graphicsGate(renderer, false);
    assert.equal(gate.ok, false, "локально пропущено: " + why);
    assert.equal(gate.mode, "local");
    assert.ok(gate.reason.length > 0, "отказ без причины: " + why);
  }
});

test("hosted Actions не требует конкретный GPU, но и не прячет программный", () => {
  assert.equal(proof.graphicsGate(RADV, true).ok, true);
  assert.equal(proof.graphicsGate(NVIDIA, true).ok, true, "hosted потребовал конкретный GPU");
  assert.equal(proof.graphicsGate("NO-WEBGL", true).ok, true, "hosted упал на отсутствии GPU");
  const software = proof.graphicsGate(SWIFTSHADER, true);
  assert.equal(software.ok, true, "hosted упал из-за выбора раннера");
  assert.equal(software.software, true, "программный рендерер раннера не отмечен");
  assert.ok(
    software.reason.includes("SwiftShader"),
    "журнал не назовёт программный рендерер: " + software.reason,
  );
  assert.match(source, /graphicsGate\(/, "стенд не использует решение о видеокарте");
});

test("hosted Actions не навязывает Vulkan-флаги, локально путь Radeon/Vulkan сохранён", () => {
  const hostedArgs = proof.launchArgs(true);
  for (const flag of [
    "--use-angle=vulkan",
    "--use-vulkan=native",
    "--ignore-gpu-blocklist",
    "--enable-gpu",
  ])
    assert.equal(hostedArgs.includes(flag), false, "hosted получил навязанный флаг " + flag);
  const localArgs = proof.launchArgs(false);
  for (const flag of [
    "--use-angle=vulkan",
    "--use-vulkan=native",
    "--ignore-gpu-blocklist",
    "--enable-gpu",
  ])
    assert.equal(localArgs.includes(flag), true, "локальный путь потерял флаг " + flag);
  assert.deepEqual(
    hostedArgs.filter((a) => /angle|vulkan|gl=|gpu|swiftshader|llvmpipe|disable-gpu/i.test(a)),
    [],
    "hosted получил флаг графики или программной отрисовки: " + hostedArgs.join(" "),
  );
  assert.deepEqual(
    localArgs.filter((a) => /swiftshader|llvmpipe|disable-gpu/i.test(a)),
    [],
    "локальный путь содержит программную графику: " + localArgs.join(" "),
  );
  // Статически: аргументы запуска идут через launchArgs(hosted), а hosted
  // вычисляется до запуска браузера; сырого списка Vulkan в вызове launch нет.
  assert.match(source, /args:\s*launchArgs\(hosted\)/, "launch не использует launchArgs(hosted)");
  const hostedAt = source.indexOf("const hosted = isHostedActions(process.env)");
  const launchAt = source.indexOf("chromium.launch(");
  assert.ok(hostedAt > 0 && launchAt > 0 && hostedAt < launchAt, "hosted вычисляется не до launch");
  const launchBlock = source.slice(launchAt, source.indexOf("});", launchAt));
  assert.equal(
    launchBlock.includes("--use-angle"),
    false,
    "Vulkan-флаги всё ещё переданы в launch безусловно",
  );
  assert.match(launchBlock, /chromiumSandbox:\s*true/, "hosted потерял песочницу");
  assert.match(launchBlock, /headless:\s*true/, "hosted потерял headless");
});

test("чистый журнал проходит без нарушений", () => {
  const audit = proof.classifyRequests(base(), { origin: ORIGIN });
  assert.deepEqual(audit.violations, [], "ложные нарушения: " + audit.violations.join("; "));
  assert.equal(audit.entryLoads, 1, "entry.mjs посчитан неверно");
  assert.equal(audit.sharedRules, true, "material-rules.js не увиден");
  assert.equal(audit.deadLine.length, 0, "в чистом журнале есть test-app");
  assert.equal(audit.external.length, 0, "в чистом журнале есть внешний origin");
  assert.equal(audit.liveMjsModules.length, LIVE_MJS.length, "не все .mjs учтены");
});

test("порог ≥20 считает только .mjs, material-rules.js отдельно", () => {
  // 19 .mjs + общий классический .js: порог обязан не пройти.
  const raw = [
    ok("/tests/tabel-v2/harness.html"),
    ...LIVE_MJS.slice(0, 19).map(ok),
    ok("/working-test/tabel-v2/material-rules.js"),
  ];
  const audit = proof.classifyRequests(raw, { origin: ORIGIN });
  assert.equal(audit.liveMjsModules.length, 19, "число .mjs посчитано неверно");
  assert.equal(audit.sharedRules, true, "material-rules.js не увиден");
  assert.ok(
    audit.violations.some((v) => v.includes("≥20") && v.includes(".mjs")),
    "порог посчитал .js за .mjs: " + audit.violations.join("; "),
  );
  // Ровно 20 .mjs и общий .js сверх порога — чисто.
  const exactly20 = [
    ok("/tests/tabel-v2/harness.html"),
    ...LIVE_MJS.slice(0, 20).map(ok),
    ok("/working-test/tabel-v2/material-rules.js"),
  ];
  assert.deepEqual(
    proof.classifyRequests(exactly20, { origin: ORIGIN }).violations,
    [],
    "ровно 20 .mjs не прошли порог",
  );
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

test("журнал печатает фактические числа машин и рейсов", () => {
  assert.equal(
    proof.formatCounts({ trucks: 3, logs: 4 }),
    "Данные стенда: машин 3 из 30, рейсов 4 из 20",
    "числа в журнале не фактические",
  );
  assert.equal(
    proof.formatCounts({ trucks: 30, logs: 20 }),
    "Данные стенда: машин 30 из 30, рейсов 20 из 20",
  );
  assert.match(
    source,
    /console\.log\(formatCounts\(counts\)\)/,
    "журнал не печатает числа машин и рейсов",
  );
});
