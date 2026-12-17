// Пункт 48, фаза 2: проверка самой проверки «Настройки линии».
//
// Две группы:
//  1) статический контракт стенда tests/tabel-v2/line-settings-browser.py —
//     корень от расположения теста, явная песочница, headless, видеокарта,
//     без DISPLAY, точный loopback-origin до навигации, блокировка service
//     workers, журнал отказов, предел данных 30×20, источник табеля;
//  2) отрицательные пробы чистых функций (check_limits, same_origin,
//     classify_requests) на синтетических данных в памяти — без браузера,
//     без чтения чужих каталогов и без сети.
//
// Python-модуль исполняется с заглушками playwright/gpu_browser: проверяются
// только чистые функции, окно не открывается.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const FILE = fileURLToPath(new URL("./line-settings-browser.py", import.meta.url));
const source = readFileSync(FILE, "utf8");

test("стенд берёт корень текущего репозитория, а не чужое дерево", () => {
  assert.match(source, /ROOT = Path\(__file__\)\.resolve\(\)\.parents\[2\]/,
    "корень не выводится из расположения теста");
  assert.equal(source.includes("testline-direction-material"), false,
    "в стенде осталась ссылка на чужой worktree");
  assert.equal(/Path\('\/home\//.test(source), false,
    "корень задан абсолютным чужим путём");
});

test("песочница подтверждается явной строкой, а не заголовком", () => {
  assert.match(source, /POSITIVE_SANDBOX_LINE = 'You are adequately sandboxed\.'/,
    "нет явной положительной строки статуса песочницы");
  assert.match(source, /def sandbox_status\(/, "разбор статуса песочницы не вынесен в функцию");
  assert.match(source, /sandbox = sandbox_status\(sandbox_text\)/, "статус песочницы не разбирается");
  assert.equal(source.includes("'Sandbox' not in"), false,
    "успех песочницы выводится из подстроки заголовка");
  assert.equal(source.includes("splitlines()[0]"), false,
    "пустой ответ песочницы уронит IndexError вместо отказа");
  assert.match(source, /NEGATIVE_SANDBOX_HINTS/, "нет отдельного признака отрицания песочницы");
  assert.match(source, /REQUIRED_SANDBOX = \('PID namespaces', 'Seccomp-BPF sandbox'\)/,
    "нет обязательных подтверждённых слоёв песочницы");
});

test("отказ до сценария без Radeon RADV GFX1150", () => {
  assert.match(source, /REQUIRED_RENDERER = \('radv', 'gfx1150'\)/,
    "видеокарта не сверяется с Radeon RADV GFX1150");
  assert.match(source, /def renderer_status\(/, "проверка рендерера не вынесена в функцию");
  const refuse = source.indexOf("ОТКАЗ ДО СЦЕНАРИЯ");
  const context = source.indexOf("browser.new_context");
  const page = source.indexOf("page.goto(origin + PAGE");
  assert.ok(refuse > 0, "нет отказа до сценария");
  assert.ok(context > 0 && page > 0, "не найден сценарий");
  assert.ok(refuse < context && refuse < page,
    "сценарий открывается до подтверждения видеокарты и песочницы");
  assert.match(source, /raise SystemExit\(2\)/, "отказ не завершает прогон сразу");
  assert.match(source, /if not gpu\['ok'\] or not sandbox\['ok'\]/, "отказ не учитывает обе проверки");
});

test("снимки пишутся в собственный уникальный каталог", () => {
  assert.match(source, /tempfile\.mkdtemp\(prefix='line-settings-'/,
    "каталог снимков не уникальный (прежние прогоны перезаписываются)");
  assert.equal(source.includes("SHOTS / "), false, "снимки пишутся в общий каталог напрямую");
  assert.equal(/SHOTS = Path\('\/tmp\/opencode\/shots'\)/.test(source), false,
    "общий каталог снимков оставлен константой вывода");
  assert.match(source, /shots \/ 'gear-settings\.png'/, "снимки не в своём каталоге");
});

test("предел данных проверяется только скалярами и без дубля", () => {
  assert.match(source, /LIMIT_TRUCKS, LIMIT_LOGS = 30, 20/, "нет предела 30×20");
  assert.match(source, /def check_limits\(/, "нет проверки предела данных");
  assert.match(source, /check_limits\(state\)/, "предел не проверяется на фактических числах");
  assert.equal(/state\['trucks'\] < 0/.test(source), false,
    "оставлен отдельный дубль проверки отсутствия чисел");
  assert.equal(/range\(31|trucks\.append/.test(source), false,
    "стенд создаёт нагрузку сверх предела");
});

test("песочница, headless и видеокарта включены явно", () => {
  assert.match(source, /chromium_sandbox=True/, "нет явного chromium_sandbox=True");
  assert.equal(source.includes("chromium_sandbox=False"), false,
    "в стенде есть отключение песочницы");
  assert.equal(source.includes("PLAYWRIGHT_CHROMIUM_SANDBOX"), false,
    "песочница управляется переменной окружения");
  assert.equal(source.includes("--no-sandbox"), false, "в стенде есть --no-sandbox");
  assert.match(source, /headless=True/, "нет явного headless=True");
  assert.equal(source.includes("headless=False"), false, "стенд умеет открывать окно");
  assert.match(source, /from gpu_browser import launch, renderer_of/,
    "нет запуска через gpu_browser (видеокарта Radeon)");
  assert.match(source, /SOFTWARE_RENDERERS = \(/, "нет списка программных рендереров");
  for (const hint of ["swiftshader", "llvmpipe", "softpipe"])
    assert.equal(source.includes(hint), true, "не проверяется программная отрисовка: " + hint);
  for (const flag of ["--use-angle=swiftshader", "--disable-gpu", "LIBGL_ALWAYS_SOFTWARE"])
    assert.equal(source.includes(flag), false, "в стенде программная отрисовка: " + flag);
});

test("стенд не читает DISPLAY и не открывает окна на :99", () => {
  for (const env of ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"])
    assert.equal(source.includes("'" + env + "'") || source.includes('"' + env + '"'), false,
      "стенд читает " + env);
  assert.equal(source.includes(":99"), false, "в стенде адрес экрана :99");
  assert.equal(source.includes("os.environ"), false,
    "стенд берёт окружение вместо явных параметров");
});

test("только свой loopback-origin, проверка до навигации", () => {
  assert.match(source, /http\.server\.ThreadingHTTPServer\(\('127\.0\.0\.1', 0\)/,
    "сервер не привязан к 127.0.0.1 и свободному порту");
  assert.equal(/https?:\/\/(?!127\.0\.0\.1)/.test(source), false,
    "в стенде есть внешний адрес");
  assert.equal(source.includes("0.0.0.0"), false, "сервер слушает все интерфейсы");
  assert.match(source, /def same_origin\(/, "origin сравнивается не функцией с портом");
  assert.match(source, /\(a\.scheme, a\.hostname, a\.port\) == \(b\.scheme, b\.hostname, b\.port\)/,
    "origin сравнивается не целиком (схема, хост и порт)");
  const route = source.indexOf("context.route('**/*', guard)");
  const goto = source.indexOf("page.goto(origin + PAGE");
  assert.ok(route > 0, "нет фильтра запросов");
  assert.ok(goto > 0, "нет навигации на свою страницу");
  assert.ok(route < goto, "фильтр origin ставится после навигации");
  assert.match(source, /blocked\.append\(route\.request\.url\)/, "заблокированные запросы не учтены");
  assert.match(source, /route\.abort\(\)/, "чужие запросы не блокируются");
});

test("service workers блокируются, журнал отказов собирается с начала", () => {
  assert.match(source, /service_workers='block'/, "service workers не блокируются");
  assert.match(source, /page\.on\('pageerror'/, "не собираются ошибки страницы");
  assert.match(source, /page\.on\('console'/, "не собираются ошибки консоли");
  assert.match(source, /page\.on\('requestfailed'/, "не собираются отказы запросов");
  assert.match(source, /page\.on\('response'/, "не собираются статусы ответов");
  assert.match(source, /if blocked:/, "заблокированные обращения не попадают в итог");
  assert.match(source, /if page_errors:/, "ошибки страницы не валят проверку");
  assert.match(source, /if console_errors:/, "ошибки консоли не валят проверку");
  assert.match(source, /raise SystemExit\(1 if failures else 0\)/,
    "код выхода не следует итогу проверки");
});

test("предел данных 30×20 и источник действующего табеля", () => {
  assert.match(source, /LIMIT_TRUCKS, LIMIT_LOGS = 30, 20/, "нет предела 30×20");
  assert.match(source, /def check_limits\(/, "нет проверки предела данных");
  assert.match(source, /check_limits\(state\)/, "предел не проверяется на фактических числах");
  assert.match(source, /ENTRY = '\/working-test\/tabel-v2\/entry\.mjs'/,
    "не назван источник действующего табеля");
  assert.match(source, /DEAD_LINE = '\/test-app\/'/, "не названа мёртвая линия test-app");
  assert.match(source, /if audit\['entry_loads'\] != 1/, "число входов табеля не проверяется");
  assert.match(source, /if audit\['dead'\]/, "загрузка test-app не проверяется");
});

test("сценарий настроек сохранён без ослабления", () => {
  for (const marker of [".tabel-object-gear", "Настройки объекта", "nav-tabel-v2", "navActive"])
    assert.equal(source.includes(marker), true, "потерян шаг сценария: " + marker);
  assert.match(source, /if not state\['lineTabActive'\]/, "не проверяется активная «Линия»");
  assert.match(source, /if state\['tabelVisible'\]/, "не проверяется скрытый табель");
  assert.match(source, /повторно окно настроек не открылось/, "нет повторного нажатия ⚙");
  assert.match(source, /повторно открылся табель/, "повтор не проверяет скрытый табель");
});

const GOOD_SANDBOX = [
  "Sandbox Status",
  "Layer 1 Sandbox\tNamespace",
  "PID namespaces\tYes",
  "Network namespaces\tYes",
  "Seccomp-BPF sandbox\tYes",
  "Seccomp-BPF sandbox supports TSYNC\tYes",
  "",
  "You are adequately sandboxed.",
].join("\n");

// Отрицательные пробы чистых функций стенда на синтетических данных в памяти.
const PROBE = `
import json, sys, types, importlib.util

playwright = types.ModuleType("playwright")
sync_api = types.ModuleType("playwright.sync_api")
sync_api.sync_playwright = lambda: None
playwright.sync_api = sync_api
gpu = types.ModuleType("gpu_browser")
gpu.launch = lambda *a, **k: None
gpu.renderer_of = lambda *a, **k: ""
sys.modules["playwright"] = playwright
sys.modules["playwright.sync_api"] = sync_api
sys.modules["gpu_browser"] = gpu

spec = importlib.util.spec_from_file_location("line_settings", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

ORIGIN = "http://127.0.0.1:45123"
def ok(path):
    return {"url": ORIGIN + path, "status": 200, "failure": None}

clean = [ok("/index-working-test.html"), ok("/working-test/tabel-v2/entry.mjs"),
         ok("/working-test/tabel-v2/workspace.mjs")]
dead = clean + [ok("/test-app/tabel-v2/workspace.js")]
twice = clean + [ok("/working-test/tabel-v2/entry.mjs")]
broken = clean + [{"url": ORIGIN + "/working-test/tabel-v2/ui.mjs", "status": 404, "failure": None}]
foreign = clean + [{"url": "http://127.0.0.1:45124/working-test/tabel-v2/entry.mjs",
                    "status": 200, "failure": None}]

GOOD_SANDBOX = ${JSON.stringify(GOOD_SANDBOX)}

print(json.dumps({
    "limits": [mod.check_limits({"trucks": 30, "logs": 20}),
               mod.check_limits({"trucks": 31, "logs": 4}),
               mod.check_limits({"trucks": 30, "logs": 21}),
               mod.check_limits({"trucks": -1, "logs": -1}),
               mod.check_limits({"trucks": None, "logs": None}),
               mod.check_limits({"trucks": True, "logs": 0})],
    "origin": [mod.same_origin("http://127.0.0.1:45123/a", ORIGIN),
               mod.same_origin("http://127.0.0.1:45124/a", ORIGIN),
               mod.same_origin("http://localhost:45123/a", ORIGIN),
               mod.same_origin("https://127.0.0.1:45123/a", ORIGIN)],
    "sandbox": [mod.sandbox_status(""),
                mod.sandbox_status(None),
                mod.sandbox_status("Sandbox Status"),
                mod.sandbox_status("Sandbox Status\\nYou are adequately sandboxed."),
                mod.sandbox_status("Sandbox Status\\nNetwork namespaces\\tNo\\nYou are not adequately sandboxed."),
                mod.sandbox_status("Sandbox Status\\nPID namespaces\\tYes"),
                mod.sandbox_status(GOOD_SANDBOX),
                mod.sandbox_status("Sandbox Status\\nPID namespaces\\tYes\\nSeccomp-BPF sandbox\\tNo\\nYou are adequately sandboxed.")],
    "renderer": [mod.renderer_status("ANGLE (AMD, Vulkan 1.4.318 (AMD Radeon 890M Graphics (RADV GFX1150)), radv)"),
                 mod.renderer_status("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader)"),
                 mod.renderer_status(""),
                 mod.renderer_status(None),
                 mod.renderer_status("ANGLE (Intel, Mesa Intel(R) UHD Graphics (RADV GFX1200), radv)"),
                 mod.renderer_status("llvmpipe (LLVM 15.0.7, 256 bits)")],
    "clean": mod.classify_requests(clean, ORIGIN),
    "dead": mod.classify_requests(dead, ORIGIN),
    "twice": mod.classify_requests(twice, ORIGIN),
    "broken": mod.classify_requests(broken, ORIGIN),
    "foreign": mod.classify_requests(foreign, ORIGIN),
}))
`;

function probe() {
  const out = execFileSync("python3", ["-c", PROBE, FILE], {
    encoding: "utf8",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  return JSON.parse(out);
}

test("предел 30×20 проверяется на фактических числах", () => {
  const got = probe().limits;
  assert.deepEqual(got[0], []);
  assert.equal(got[1].length, 1, "31 машина не поймана");
  assert.equal(got[2].length, 1, "21 рейс не пойман");
  assert.equal(got[3].length, 2, "отрицательные числа не пойманы");
  assert.equal(got[4].length, 2, "отсутствие чисел (None) не поймано");
  assert.equal(got[5].length, 1, "True вместо числа принят за машину");
});

test("песочница не подтверждается пустым ответом и заголовком", () => {
  const got = probe().sandbox;
  assert.equal(got[0].ok, false, "пустой ответ признан песочницей");
  assert.match(got[0].reason, /пустой ответ/, "причина пустого ответа не названа");
  assert.equal(got[1].ok, false, "None признан песочницей");
  assert.equal(got[2].ok, false, "один заголовок «Sandbox Status» признан песочницей");
  assert.equal(got[3].ok, false, "одна строка без слоёв признана песочницей");
  assert.equal(got[4].ok, false, "отрицание признано песочницей");
  assert.match(got[4].reason, /отрицает/, "отрицание не названо причиной");
  assert.equal(got[5].ok, false, "частичное подтверждение без положительной строки");
  assert.equal(got[7].ok, false, "слой с ответом No пропущен");
});

test("песочница подтверждается только полным положительным статусом", () => {
  const got = probe().sandbox[6];
  assert.equal(got.ok, true, "положительный статус не принят: " + got.reason);
  assert.deepEqual(got.markers, ["PID namespaces", "Seccomp-BPF sandbox"]);
});

test("видеокарта принимается только Radeon RADV GFX1150", () => {
  const got = probe().renderer;
  assert.equal(got[0].ok, true, "Radeon RADV GFX1150 отклонён: " + got[0].reason);
  assert.equal(got[1].ok, false, "SwiftShader принят за видеокарту");
  assert.equal(got[2].ok, false, "пустой рендерер принят");
  assert.equal(got[3].ok, false, "None принят");
  assert.equal(got[4].ok, false, "другая видеокарта (GFX1200) принята");
  assert.equal(got[5].ok, false, "llvmpipe принят за видеокарту");
});

test("origin сравнивается вместе с портом и схемой", () => {
  assert.deepEqual(probe().origin, [true, false, false, false],
    "сравнение только по имени хоста пропустило чужой origin");
});

test("чистый журнал проходит, а мёртвая линия и повтор входа — нет", () => {
  const got = probe();
  assert.deepEqual(got.clean.failed, [], "ложные отказы: " + got.clean.failed.join("; "));
  assert.equal(got.clean.entry_loads, 1);
  assert.deepEqual(got.clean.dead, []);
  assert.deepEqual(got.dead.dead, ["/test-app/tabel-v2/workspace.js"]);
  assert.equal(got.twice.entry_loads, 2, "повторная загрузка entry.mjs потеряна");
  assert.equal(got.broken.failed.length, 1, "404 модуля не пойман");
  assert.equal(got.broken.entry_loads, 1, "404 не должен ломать подсчёт входа");
  assert.equal(got.foreign.failed.length, 0,
    "чужой origin должен учитываться блокировкой, а не отказом локального файла");
});
