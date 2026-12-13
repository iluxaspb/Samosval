// Пункт 48: доказательство фактического импорта действующего табеля.
//
// Проверка не читает исходники и не ищет строки: она открывает harness.html в
// Chromium и записывает РЕАЛЬНО загруженные ресурсы. Требование — ноль обращений
// к мёртвой линии test-app и загрузка модулей именно из working-test/tabel-v2.
//
// Запуск (локально, изоляция: только 127.0.0.1, без внешней сети):
//   CODEX_PRIMARY_RUNTIME_NODE_MODULES=<node_modules с playwright> \
//   CHROMIUM_PATH=<chromium> node tests/tabel-v2/import-proof-browser.cjs
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
// Явная подсказка вместо «Cannot find module undefined/playwright»: без пути к
// модулям проверку нельзя запустить, и человек должен сразу видеть, что задать.
if (!process.env.PLAYWRIGHT_PACKAGE && !process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES)
  throw Error(
    "Задайте CODEX_PRIMARY_RUNTIME_NODE_MODULES (каталог node_modules с playwright) или PLAYWRIGHT_PACKAGE.",
  );
const { chromium } = require(
  process.env.PLAYWRIGHT_PACKAGE ||
    process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES + "/playwright",
);

const ROOT = path.resolve(__dirname, "../..");
const executablePath =
  process.env.CHROMIUM_PATH ||
  (fs.existsSync("/tmp/tabel-chromium") ? "/tmp/tabel-chromium" : undefined);

// Свой локальный HTTP только на loopback и на свободном порту: сервер сам
// выбирает порт (0) и печатает его, поэтому проверка не конфликтует с другими.
const serverScript = `
import http.server, socketserver, sys, functools
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=sys.argv[1])
class Quiet(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=sys.argv[1], **kw)
    def log_message(self, *a):
        pass
httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Quiet)
print(httpd.server_address[1], flush=True)
httpd.serve_forever()
`;
const server = spawn("python3", ["-c", serverScript, ROOT], {
  stdio: ["ignore", "pipe", "ignore"],
});

const waitPort = () =>
  new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("HTTP-сервер не поднялся за 10 с")), 10000);
    server.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      const line = buf.split("\n")[0].trim();
      if (/^\d+$/.test(line)) {
        clearTimeout(timer);
        resolve(Number(line));
      }
    });
    server.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("HTTP-сервер завершился с кодом " + code));
    });
  });

(async () => {
  let browser;
  try {
    const port = await waitPort();
    // Песочница Chromium включена (как в CI); отключается только явно —
    // на хостах, где AppArmor запрещает непривилегированные user namespaces.
    const sandbox = process.env.PLAYWRIGHT_CHROMIUM_SANDBOX !== "0";
    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: [...(sandbox ? [] : ["--no-sandbox"]), "--disable-dev-shm-usage"],
    });
    const context = await browser.newContext({
      viewport: { width: 393, height: 852 },
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();
    const errors = [];
    const requests = [];
    const external = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.hostname !== "127.0.0.1") {
        external.push(request.url());
        return;
      }
      requests.push(url.pathname);
    });
    // Никаких обращений за пределы локального стенда.
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.hostname === "127.0.0.1") return route.continue();
      return route.abort();
    });

    await page.goto(`http://127.0.0.1:${port}/tests/tabel-v2/harness.html`);
    await page.waitForFunction(() => window.ready === true);
    await page.locator("#open").click();
    await page.locator(".tn-app").waitFor();
    // Дать догрузиться отложенным модулям, затем закрыть табель штатным путём.
    await page.waitForTimeout(300);
    assert.equal(await page.locator(".tn-app").count(), 1, "табель не открылся");
    // Закрытие тем же методом, что нижняя панель хоста: instance.hide().
    // Табель остаётся в разметке скрытым, поэтому ждём hidden, а не detached.
    await page.evaluate(() => window.closeTabel());
    await page.locator(".tn-app").waitFor({ state: "hidden" });

    const modules = [...new Set(requests)].filter((u) => u.endsWith(".mjs"));
    const fromDeadLine = modules.filter((u) => u.includes("/test-app/"));
    const fromLiveLine = modules.filter((u) => u.startsWith("/working-test/tabel-v2/"));

    console.log("Журнал загруженных модулей (" + modules.length + "):");
    for (const url of modules.sort()) console.log("  " + url);

    assert.deepEqual(external, [], "обращения за пределы локального стенда");
    assert.deepEqual(errors, [], "ошибки страницы при загрузке действующего табеля");
    assert.deepEqual(
      fromDeadLine,
      [],
      "harness загрузил мёртвую линию test-app: " + fromDeadLine.join(", "),
    );
    assert.ok(
      fromLiveLine.length >= 20,
      "ожидалось ≥20 модулей из working-test/tabel-v2, загружено " +
        fromLiveLine.length +
        ": " +
        fromLiveLine.join(", "),
    );
    assert.ok(
      fromLiveLine.some((u) => u.endsWith("/working-test/tabel-v2/entry.mjs")),
      "точка входа табеля загружена не из working-test/tabel-v2",
    );
    assert.equal(
      modules.filter((u) => u.endsWith("/working-test/tabel-v2/entry.mjs")).length,
      1,
      "entry.mjs должен загрузиться ровно один раз",
    );
    console.log(
      "PASS фактический импорт: " +
        fromLiveLine.length +
        " модулей из working-test/tabel-v2, ноль из test-app, внешних запросов нет",
    );
  } finally {
    await browser?.close();
    server.kill();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
