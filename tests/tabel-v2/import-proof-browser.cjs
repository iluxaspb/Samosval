// Пункт 48: доказательство фактического импорта действующего табеля.
//
// Проверка не читает исходники и не ищет строки: она открывает harness.html в
// Chromium и записывает РЕАЛЬНО загруженные ресурсы. Требование — ноль обращений
// к мёртвой линии test-app и загрузка модулей именно из working-test/tabel-v2.
//
// Изоляция (qa-launch.md): свой HTTP только на точном loopback-origin
// http://127.0.0.1:<порт>, остальное блокируется и учитывается; Chromium строго
// headless с ЯВНО включённой песочницей (chromiumSandbox: true), без DISPLAY;
// service workers блокируются; ошибки страницы, скриптов, модулей, консоли и
// запросов собираются с начала.
//
// Запуск (локально, без DISPLAY):
//   CODEX_PRIMARY_RUNTIME_NODE_MODULES=<node_modules с playwright> \
//   CHROMIUM_PATH=<chromium> node tests/tabel-v2/import-proof-browser.cjs
//
// Видеокарта: локально обязательна положительная проверка Radeon RADV GFX1150
// (программный рендерер, отсутствие WebGL и неизвестная строка — отказ). Только
// на hosted Actions (GITHUB_ACTIONS=true и RUNNER_ENVIRONMENT=github-hosted)
// конкретный GPU не требуется, но программную графику стенд сам не включает.
//
// Чистые функции разбора вынесены в module.exports и проверяются синтетическими
// отрицательными пробами в tests/tabel-v2/import-proof.test.mjs. Браузер
// запускается только при прямом запуске файла (require.main === module).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "../..");

// Рабочая линия, мёртвая линия и общий классический файл правил материала.
const LIVE = "/working-test/tabel-v2/";
const DEAD = "/test-app/";
const ENTRY = "/working-test/tabel-v2/entry.mjs";
const SHARED_RULES = "/working-test/tabel-v2/material-rules.js";
const MIN_LIVE_MODULES = 20;
const MODULE_EXT = /\.(mjs|js)$/;

// Предел данных стенда: 30 машин × 20 рейсов на линию в любой момент.
const LIMITS = { trucks: 30, logs: 20 };

const isModulePath = (p) => MODULE_EXT.test(p);
const isMjsPath = (p) => /\.mjs$/.test(p);

// Hosted Actions определяется ровно двумя признаками: обычный CI или
// self-hosted раннер не должны ослаблять локальную проверку видеокарты.
function isHostedActions(env = {}) {
  return env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT === "github-hosted";
}

// Программная графика: её нельзя выбирать самим, но раннер может выбрать её
// без нас — тогда на hosted это видно в журнале, локально — отказ.
const SOFTWARE_RENDERER = /swiftshader|llvmpipe|softpipe|swrast|lavapipe|no-webgl/i;

// Решение о видеокарте — чистая функция, проверяется пробами в памяти.
// Локально требуется положительный Radeon RADV GFX1150; программный рендерер,
// отсутствие WebGL и любая неизвестная строка — отказ, не пропуск.
// На hosted Actions конкретный GPU не требуется: проверка импорта не должна
// превращаться в тест наличия железа; выбор раннера печатается, но не прячется.
function graphicsGate(renderer, hosted) {
  const text = typeof renderer === "string" ? renderer.trim() : "";
  if (!text) {
    return hosted
      ? { ok: true, mode: "hosted", software: true, reason: "строка рендерера пуста" }
      : { ok: false, mode: "local", software: true, reason: "нет строки рендерера" };
  }
  if (/^no-webgl$|^no-extension$/i.test(text) || SOFTWARE_RENDERER.test(text))
    return hosted
      ? {
          ok: true,
          mode: "hosted",
          software: true,
          reason: "программная графика раннера (не требуется hosted): " + text,
        }
      : {
          ok: false,
          mode: "local",
          software: true,
          reason: "WebGL рисуется программно или недоступен: " + text,
        };
  if (hosted) return { ok: true, mode: "hosted", software: false, reason: text };
  const missing = [];
  if (!/radeon/i.test(text)) missing.push("Radeon");
  if (!/radv/i.test(text)) missing.push("RADV");
  if (!/gfx1150/i.test(text)) missing.push("GFX1150");
  if (missing.length)
    return {
      ok: false,
      mode: "local",
      software: false,
      reason: "рендерер не Radeon RADV GFX1150 (нет " + missing.join(", ") + "): " + text,
    };
  return { ok: true, mode: "local", software: false, reason: text };
}

// Аргументы запуска. Локально нужен путь Radeon через Vulkan (RADV GFX1150);
// на hosted Actions Vulkan не навязывается: GPU там не наш, а флаги ANGLE/Vulkan
// на раннере без видеокарты могут уронить запуск. Программную графику не просим
// ни в одном режиме. Песочница и headless задаются отдельно и всегда явно.
const GPU_ARGS = [
  "--use-angle=vulkan",
  "--use-vulkan=native",
  "--ignore-gpu-blocklist",
  "--enable-gpu",
];

function launchArgs(hosted) {
  return hosted ? ["--disable-dev-shm-usage"] : [...GPU_ARGS, "--disable-dev-shm-usage"];
}

// Проверка песочницы по тексту chrome://sandbox. Подтверждением считаются
// ТОЛЬКО явные положительные строки целиком; страница статуса при любом
// состоянии содержит заголовок «Sandbox Status», поэтому заголовок — не
// признак. Сначала ищутся отрицания: без этого подстрочный поиск «adequately
// sandboxed» принимал «You are not adequately sandboxed.» за успех.
// Пустой или отсутствующий текст — тоже отказ (fail-closed).
const SANDBOX_NEGATIVE = [
  "not adequately sandboxed",
  "sandboxing is disabled",
  "sandbox is disabled",
  "sandbox is not enabled",
  "sandbox disabled",
];
const SANDBOX_POSITIVE = ["You are adequately sandboxed.", "Sandbox is enabled"];

function sandboxStatus(text) {
  if (typeof text !== "string") return { ok: false, reason: "нет текста статуса песочницы" };
  const low = text.toLowerCase();
  for (const hint of SANDBOX_NEGATIVE)
    if (low.includes(hint)) return { ok: false, reason: "песочница отрицает защиту: " + hint };
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return { ok: false, reason: "пустой ответ chrome://sandbox" };
  for (const explicit of SANDBOX_POSITIVE) {
    const wanted = explicit.toLowerCase().replace(/\.$/, "");
    if (lines.some((line) => line.toLowerCase().replace(/\.$/, "") === wanted))
      return { ok: true, reason: explicit };
  }
  return {
    ok: false,
    reason:
      "нет явной строки песочницы (" + SANDBOX_POSITIVE.join(" | ") + "): " + lines.join(" | ").slice(0, 200),
  };
}

// Фактические числа стенда для журнала (не подменяются константами предела).
function formatCounts(counts, limits = LIMITS) {
  return (
    "Данные стенда: машин " +
    counts.trucks +
    " из " +
    limits.trucks +
    ", рейсов " +
    counts.logs +
    " из " +
    limits.logs
  );
}

// Разбор записанных запросов. Ждёт элементы {url, status, failure}.
// Возвращает сводку и список нарушений; решения принимает вызывающий.
function classifyRequests(
  raw,
  { origin, minLiveModules = MIN_LIVE_MODULES, limits = LIMITS } = {},
) {
  const external = new Map();
  const failed = [];
  const successful = [];
  for (const item of raw) {
    let url;
    try {
      url = new URL(item.url);
    } catch {
      failed.push({ url: item.url, status: item.status, failure: "некорректный URL" });
      continue;
    }
    if (url.origin !== origin) {
      // Чужой origin — отдельное нарушение, а не «отказ запроса»: его блокирует
      // сам стенд, и он не должен смешиваться с ошибками локальных файлов.
      external.set(url.origin, (external.get(url.origin) || 0) + 1);
      continue;
    }
    const ok =
      !item.failure &&
      typeof item.status === "number" &&
      item.status >= 200 &&
      item.status < 400;
    if (!ok) {
      // 404 на /favicon.ico — не ошибка сценария: у стенда нет значка.
      if (url.pathname === "/favicon.ico") continue;
      failed.push({ url: item.url, status: item.status, failure: item.failure || null });
      continue;
    }
    successful.push({ url: item.url, path: url.pathname });
  }

  const unique = (list) => [...new Set(list)].sort();
  const modules = unique(successful.filter((x) => isModulePath(x.path)).map((x) => x.path));
  const deadLine = unique(successful.filter((x) => x.path.startsWith(DEAD)).map((x) => x.path));
  const outside = modules.filter(
    (p) => !p.startsWith(LIVE) && !p.startsWith(DEAD),
  );
  const liveModules = modules.filter((p) => p.startsWith(LIVE));
  // Обязательный порог ≥20 считается только по .mjs: общий классический
  // material-rules.js проверяется отдельно и порог не набирает.
  const liveMjsModules = unique(liveModules.filter(isMjsPath));
  // Кратность входа считается по сырым успешным запросам, ДО свёртки в Set:
  // повторная загрузка того же пути иначе выглядела бы как одна загрузка.
  const entryLoads = successful.filter((x) => x.path === ENTRY).length;

  const violations = [];
  for (const [ext, count] of external)
    violations.push("внешний запрос за пределы стенда: " + ext + " (" + count + ")");
  for (const f of failed)
    violations.push(
      "отказ запроса: " + f.url + " (status " + f.status + ", " + (f.failure || "—") + ")",
    );
  for (const p of deadLine) violations.push("загрузка мёртвой линии test-app: " + p);
  for (const p of outside) violations.push("модуль вне рабочей линии: " + p);
  if (entryLoads !== 1)
    violations.push("entry.mjs должен загрузиться ровно один раз, загружен " + entryLoads);
  if (!liveModules.includes(SHARED_RULES))
    violations.push("общий файл правил материала material-rules.js не загружен");
  if (liveMjsModules.length < minLiveModules)
    violations.push(
      "ожидалось ≥" +
        minLiveModules +
        " .mjs-модулей из working-test/tabel-v2, загружено " +
        liveMjsModules.length +
        " (всего с .js: " +
        liveModules.length +
        ")",
    );
  return {
    origin,
    total: raw.length,
    successful: successful.length,
    external: [...external.keys()].sort(),
    failed,
    modules,
    deadLine,
    outside,
    liveModules,
    liveMjsModules,
    entryLoads,
    sharedRules: liveModules.includes(SHARED_RULES),
    violations,
  };
}

// Проверка фактических данных стенда на предел 30×20.
function checkDataLimits(counts, limits = LIMITS) {
  const violations = [];
  if (!Number.isInteger(counts.trucks) || counts.trucks < 0 || counts.trucks > limits.trucks)
    violations.push("машин " + counts.trucks + ", предел " + limits.trucks);
  if (!Number.isInteger(counts.logs) || counts.logs < 0 || counts.logs > limits.logs)
    violations.push("рейсов " + counts.logs + ", предел " + limits.logs);
  return violations;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

// Свой статический сервер только на 127.0.0.1 и свободном порту: порт выбирает
// ядро (0), поэтому проверка не конфликтует с другими стендами.
function startServer(root) {
  const server = http.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405).end();
      return;
    }
    if (req.url === "/favicon.ico") {
      res.writeHead(204).end();
      return;
    }
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const file = path.resolve(root, "." + pathname);
    if (file !== root && !file.startsWith(root + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    fs.stat(file, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        "content-type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
        "content-length": stat.size,
        "cache-control": "no-store",
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      fs.createReadStream(file).pipe(res);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function run() {
  // Явная подсказка вместо «Cannot find module undefined/playwright».
  if (!process.env.PLAYWRIGHT_PACKAGE && !process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES)
    throw Error(
      "Задайте CODEX_PRIMARY_RUNTIME_NODE_MODULES (каталог node_modules с playwright) или PLAYWRIGHT_PACKAGE.",
    );
  const { chromium } = require(
    process.env.PLAYWRIGHT_PACKAGE ||
      process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES + "/playwright",
  );
  const executablePath = process.env.CHROMIUM_PATH || undefined;
  const hosted = isHostedActions(process.env);

  const { server, port } = await startServer(ROOT);
  const origin = `http://127.0.0.1:${port}`;
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      // Песочница включается явно: playwright сам добавляет отключение песочницы
      // всякий раз, когда chromiumSandbox !== true, поэтому одного отсутствия
      // этого аргумента в списке args недостаточно. Отключения здесь нет.
      chromiumSandbox: true,
      executablePath,
      args: launchArgs(hosted),
    });

    // До тяжёлого запуска: песочница реально включена, а видеокарту решает
    // graphicsGate. Локально нужен положительный Radeon RADV GFX1150; на
    // hosted Actions конкретный GPU не требуется, но программную графику мы
    // сами не включаем — если её выбрал раннер, это печатается.
    const preflight = await browser.newPage();
    try {
      await preflight.goto("chrome://sandbox");
      await preflight.waitForTimeout(300);
      const sandboxText = await preflight.evaluate(() => document.body?.innerText || "");
      const sandbox = sandboxStatus(sandboxText);
      if (!sandbox.ok)
        throw Error(
          "Chromium запущен без песочницы: " + sandbox.reason + " — " + sandboxText.slice(0, 200),
        );
      console.log("Песочница: " + sandbox.reason);
      await preflight.goto(
        "data:text/html,<canvas id=c></canvas><script>let t='NO-WEBGL';try{const gl=document.getElementById('c').getContext('webgl2');if(gl){const e=gl.getExtension('WEBGL_debug_renderer_info');t=e?gl.getParameter(e.UNMASKED_RENDERER_WEBGL):'NO-EXTENSION';}}catch(e){t='NO-WEBGL';}document.title=t;</script>",
      );
      await preflight.waitForTimeout(800);
      const renderer = await preflight.title();
      const gate = graphicsGate(renderer, hosted);
      console.log(
        "Хост: " + (hosted ? "hosted Actions" : "локальный") + ", WebGL: " + renderer,
      );
      if (!gate.ok) throw Error("видеокарта: " + gate.reason);
      if (gate.software) console.log("Внимание: " + gate.reason);
      console.log("Chromium: " + browser.version() + ", графика: " + gate.reason);
    } finally {
      await preflight.close();
    }

    const context = await browser.newContext({
      viewport: { width: 393, height: 852 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    const errors = [];
    const consoleErrors = [];
    const raw = [];
    const pending = new Map();
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("request", (request) => {
      const entry = {
        url: request.url(),
        status: null,
        failure: null,
        resourceType: request.resourceType(),
      };
      raw.push(entry);
      pending.set(request, entry);
    });
    page.on("response", (response) => {
      const entry = pending.get(response.request());
      if (entry) entry.status = response.status();
    });
    page.on("requestfailed", (request) => {
      const entry = pending.get(request);
      if (entry) entry.failure = request.failure()?.errorText || "request failed";
    });
    // До навигации: пропускается только точный origin стенда (с портом),
    // остальное блокируется и попадает в учёт как внешний запрос.
    await page.route("**/*", (route) => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      return route.abort();
    });

    await page.goto(origin + "/tests/tabel-v2/harness.html");
    await page.waitForFunction(() => window.ready === true);
    await page.locator("#open").click();
    await page.locator(".tn-app").waitFor();
    // Дать догрузиться отложенным модулям, затем закрыть табель штатным путём.
    await page.waitForTimeout(300);
    assert.equal(await page.locator(".tn-app").count(), 1, "табель не открылся");
    const counts = await page.evaluate(() => ({
      trucks: window.snapshot?.trucks?.length ?? -1,
      logs: window.snapshot?.logs?.length ?? -1,
    }));
    // Закрытие тем же методом, что нижняя панель хоста: instance.hide().
    // Табель остаётся в разметке скрытым, поэтому ждём hidden, а не detached.
    await page.evaluate(() => window.closeTabel());
    await page.locator(".tn-app").waitFor({ state: "hidden" });

    // Сначала — сырые запросы с полными URL и статусами, потом сводка.
    console.log("Сырые запросы (" + raw.length + "):");
    for (const item of raw)
      console.log(
        "  " +
          item.url +
          " → " +
          (item.failure ? "ОШИБКА " + item.failure : item.status ?? "нет ответа"),
      );
    const audit = classifyRequests(raw, { origin });
    console.log("Модули рабочей линии (" + audit.liveModules.length + "):");
    for (const p of audit.liveModules) console.log("  " + p);
    console.log(
      "Сводка: успешных " +
        audit.successful +
        " из " +
        audit.total +
        ", .mjs " +
        audit.liveMjsModules.length +
        " (порог " +
        MIN_LIVE_MODULES +
        "), entry.mjs загрузок " +
        audit.entryLoads +
        ", material-rules.js " +
        (audit.sharedRules ? "загружен" : "НЕТ") +
        ", из test-app " +
        audit.deadLine.length +
        ", внешних origin " +
        audit.external.length,
    );
    console.log(formatCounts(counts));

    assert.deepEqual(errors, [], "ошибки страницы при загрузке действующего табеля");
    assert.deepEqual(consoleErrors, [], "ошибки консоли при загрузке действующего табеля");
    assert.deepEqual(checkDataLimits(counts), [], "данные стенда вышли за предел 30×20");
    assert.deepEqual(audit.violations, [], "нарушения импорта:\n  " + audit.violations.join("\n  "));
    console.log(
      "PASS фактический импорт: " +
        audit.liveMjsModules.length +
        " .mjs и " +
        audit.liveModules.length +
        " модулей всего из working-test/tabel-v2, ноль из test-app, внешних запросов нет",
    );
  } finally {
    await browser?.close();
    server.close();
  }
}

if (require.main === module) {
  run().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}

module.exports = {
  LIVE,
  DEAD,
  ENTRY,
  SHARED_RULES,
  MIN_LIVE_MODULES,
  LIMITS,
  isHostedActions,
  graphicsGate,
  sandboxStatus,
  launchArgs,
  formatCounts,
  classifyRequests,
  checkDataLimits,
  startServer,
};
