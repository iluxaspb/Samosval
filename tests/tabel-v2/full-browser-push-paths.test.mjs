// Пункт 48, приёмка: область запуска рабочего процесса Full browser integration.
//
// Доказанный пробел: push paths содержали working-test/tabel-v2/** (строка 11),
// но не содержали готовую сборку линии — working-test/build/**, исходники
// working-test/source/**, метаданные сборки и корневые файлы опубликованной
// версии. Правка любого из этих файлов не запускала проверку вовсе, и зелёный
// прогон на кандидате ничего не доказывал.
//
// Группы:
//  1) каждый нужный путь проверяется отдельно: изменение файла в этом каталоге
//     обязано запускать рабочий процесс (по одной пробе на путь);
//  2) отрицательный контроль: путь, которого в push paths нет, не запускает
//     рабочий процесс, и почти совпадающий соседний каталог тоже — значит,
//     сопоставление не отвечает «да» на всё подряд;
//  3) разбор читает именно блок push, а не pull_request, и не трогает шаги.
//
// Только чтение файла рабочего процесса: сеть, сборка, браузер и прогоны не
// запускаются.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const WORKFLOW = fileURLToPath(
  new URL("../../.github/workflows/full-browser-integration.yml", import.meta.url),
);
const source = readFileSync(WORKFLOW, "utf8");

// Список того, что обязано запускать проверку: путь и зачем он нужен.
const REQUIRED = [
  ["tests/tabel-v2/import-proof-browser.cjs", "стенды и тесты Табеля"],
  ["working-test/tabel-v2/entry.mjs", "рабочая линия, которую открывает harness"],
  ["working-test/build/app.js", "готовая сборка линии"],
  ["working-test/source/shell.html", "исходники сборки линии"],
  ["working-test/build-manifest.json", "манифест сборки линии"],
  ["index-working-test.html", "опубликованная страница линии"],
  ["sw-working-test.js", "service worker линии"],
  ["manifest-working-test.webmanifest", "манифест PWA линии"],
  ["tools/build-working-test.py", "сборщик линии"],
  ["tools/verify-working-test.py", "проверка сборки линии"],
];

// Блок paths у push — единственное место, которое здесь читается.
// Соседний pull_request и шаги jobs в список путей не попадают.
function pushPaths(text) {
  const result = [];
  let inPush = false;
  let inPaths = false;
  for (const line of text.split("\n")) {
    const body = line.trim();
    if (body === "" || body.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= 2 && /^[A-Za-z_]+:/.test(body)) {
      inPush = /^push:/.test(body);
      inPaths = false;
      continue;
    }
    if (inPush && /^paths:/.test(body)) {
      inPaths = true;
      continue;
    }
    if (inPush && inPaths && body.startsWith("- ")) {
      result.push(body.replace(/^-\s*/, "").replace(/^['"]|['"]$/g, "").trim());
    }
  }
  return result;
}

// Шаблон GitHub Actions: ** перекрывает каталоги, * не переходит через «/».
function globToRegExp(pattern) {
  let out = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*" && pattern[i + 1] === "*") {
      out += ".*";
      i += 1;
      if (pattern[i + 1] === "/") i += 1;
      continue;
    }
    if (ch === "*") {
      out += "[^/]*";
      continue;
    }
    out += ch.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

function triggersPush(paths, file) {
  return paths.some((pattern) => globToRegExp(pattern).test(file));
}

const paths = pushPaths(source);

test("разбор берёт блок push, а не pull_request", () => {
  assert.ok(paths.length > 0, "в блоке push нет ни одного paths");
  assert.equal(paths.some((p) => p.includes("modules.json")), false,
    "разбор захватил пути из pull_request");
  assert.equal(triggersPush(paths, "working-test/tabel-v2/entry.mjs"), true,
    "рабочий Табель не запускает проверку");
});

for (const [file, why] of REQUIRED) {
  test(`push запускается при правке: ${file}`, () => {
    assert.equal(triggersPush(paths, file), true, `нет пути push для ${file} (${why})`);
  });
}

test("явный путь рабочей линии сохранён отдельной строкой", () => {
  assert.ok(paths.includes("working-test/tabel-v2/**"),
    "явный путь working-test/tabel-v2/** потерян");
});

test("отрицательный контроль: посторонний путь не запускает проверку", () => {
  assert.equal(triggersPush(paths, "test-app/source/features/shell.js"), false,
    "путь из pull_request попал в push");
  assert.equal(triggersPush(paths, "docs/readme.md"), false,
    "посторонний документ запускает браузерную проверку");
  assert.equal(triggersPush(paths, "working-test/tabel-v2-old/entry.mjs"), false,
    "соседний каталог с похожим именем запускает проверку");
  assert.equal(triggersPush(paths, "index-working-test.html.bak"), false,
    "неточное имя файла считается совпадением");
});

test("шаги и pull_request не изменены этим разбором", () => {
  assert.match(source, /node --test tests\/tabel-v2\/\*\.test\.mjs/,
    "потерян шаг юнит-проверок");
  assert.match(source, /node tests\/tabel-v2\/import-proof-browser\.cjs/,
    "потерян шаг проверки импорта");
  assert.match(source, /^\s{2}pull_request:/m, "потерян блок pull_request");
});