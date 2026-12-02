#!/usr/bin/env node
// Карта приложения для разбора жалоб (решение владельца 02.12.2026).
//
// Зачем: служба проверки жалоб должна понимать, ГДЕ в приложении находится то,
// о чём написал человек, а не гадать по словам. Раньше файлы искались через
// git grep и ранжировались по числу совпадений — поэтому огромный
// release-history.js «совпадал» почти со всем и вытеснял настоящий модуль.
//
// Здесь карта собирается из двух проверяемых источников:
//   1. working-test/modules.json — реальные модули и их файлы (что собрано);
//   2. working-test/source/shell.html — реальные вкладки (id="tab-*").
// И одного рукописного справочника working-test/app-map.notes.md — какие
// элементы есть на экранах и какой модуль их рисует. Человеческое знание
// остаётся в notes, машинная часть (модули, вкладки) — из кода.
//
// Результат — working-test/app-map.json. Его читает служба (tools/bug-understand.mjs)
// и он же попадает в сборку как обычный ассет, чтобы карта была версионной.
//
// Режимы:
//   (без флагов) — пересобрать app-map.json;
//   --check      — сверить app-map.json с текущими modules.json и shell.html,
//                  exit 1 при расхождении (для проверки перед выпуском).

import {readFile, writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Корень рабочей копии: tools/app-map.mjs → на уровень выше.
export const REPO = path.resolve(HERE, '..');

export const NOTES_FILE = 'working-test/app-map.notes.md';
export const MAP_FILE = 'working-test/app-map.json';
export const MODULES_FILE = 'working-test/modules.json';
export const SHELL_FILE = 'working-test/source/shell.html';

// Экраны, которых нет среди вкладок shell.html: «Табель» открывается кнопкой
// nav-tabel-v2 и грузит модули tabel-v2, «Кто онлайн» — лист поверх экрана,
// «Смена» — экран выбора смены. Они законные, поэтому объявляются здесь, а не
// считаются ошибкой «экрана нет в shell.html».
export const EXTRA_SCREENS = ['tabel', 'online', 'lobby'];

// Списки в notes пишутся через запятую. Пустые значения и лишние пробелы
// убираем: карта не должна зависеть от того, как человек расставил пробелы.
function splitList(value) {
  return String(value || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

// Разбор рукописного справочника. Формат намеренно простой: раздел
// `## Экран <id>` или `## Элемент <id>`, дальше строки `поле: значение`.
// Всё, что не похоже на поле, пропускается — notes остаются читаемыми.
export function parseNotes(text) {
  const screens = [];
  const elements = [];
  let current = null;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/\s+$/, '');
    const screen = line.match(/^##\s+Экран\s+(\S+)\s*$/);
    if (screen) {
      current = {kind: 'screen', id: screen[1]};
      screens.push(current);
      continue;
    }
    const element = line.match(/^##\s+Элемент\s+(\S+)\s*$/);
    if (element) {
      current = {kind: 'element', id: element[1]};
      elements.push(current);
      continue;
    }
    if (line.startsWith('## ')) { current = null; continue; }
    if (!current) continue;
    const field = line.match(/^([a-z_]+):\s*(.*)$/);
    if (!field) continue;
    current[field[1]] = field[2].trim();
  }
  const shapeScreen = (row) => ({
    id: row.id,
    title: row.title || row.id,
    purpose: row.purpose || '',
    modules: splitList(row.modules),
  });
  const shapeElement = (row) => ({
    id: row.id,
    name: row.name || row.id,
    screens: splitList(row.screens),
    modules: splitList(row.modules),
    files: splitList(row.files),
    data_source: row.data_source || '',
    note: row.note || '',
  });
  return {
    screens: screens.map(shapeScreen),
    elements: elements.map(shapeElement),
  };
}

// Вкладки приложения — реальные id="tab-*" из shell.html. Читаем только этот
// узкий шаблон: карта не должна зависеть от разметки вокруг.
export function parseTabs(html) {
  const tabs = [];
  const re = /id="tab-([a-z0-9-]+)"/g;
  let match;
  while ((match = re.exec(String(html || '')))) {
    if (!tabs.includes(match[1])) tabs.push(match[1]);
  }
  return tabs;
}

// Модули из modules.json: имя и реальные файлы. Стили (kind='style') в карту
// не идут — жалобы почти всегда про поведение, а не про CSS, и без них карта
// короче и точнее.
export function parseModules(spec) {
  const list = Array.isArray(spec?.modules) ? spec.modules : [];
  return list
    .filter((module) => module?.kind !== 'style')
    .map((module) => ({
      name: module.name,
      files: (Array.isArray(module.sources) ? module.sources : []).map((source) => `working-test/source/${source}`),
    }));
}

// Сборка карты из трёх источников. Порядок сохраняем как в notes и modules.json:
// карта должна быть читаемой глазами и стабильной между запусками.
export function buildMap({notes, modules, tabs, baseline, generatedAt}) {
  const extra = EXTRA_SCREENS.filter((id) => !tabs.includes(id));
  return {
    schema: 1,
    generated_at: generatedAt || new Date().toISOString(),
    baseline_commit: baseline || '',
    tabs: [...tabs, ...extra],
    screens: notes.screens,
    elements: notes.elements,
    modules,
  };
}

// Проверка карты: то, что должно ловить рассинхрон до выпуска. Возвращает
// список проблем по-русски; пустой список — всё сходится.
export function validateMap(map, {modules, tabs, repo = REPO} = {}) {
  const problems = [];
  const knownTabs = new Set([...tabs, ...EXTRA_SCREENS]);
  for (const tab of tabs) {
    if (!map.screens.some((screen) => screen.id === tab)) {
      problems.push(`экран «${tab}» есть в shell.html, но не описан в notes`);
    }
  }
  for (const screen of map.screens) {
    if (!knownTabs.has(screen.id)) problems.push(`экран «${screen.id}» в notes, но его нет ни в shell.html, ни в известных экстра-экранах`);
  }
  const moduleNames = new Set((modules || []).map((module) => module.name));
  // tabel-v2 — отдельная группа модулей (табель грузится своими ES-модулями,
  // их нет в modules.json), поэтому её имя разрешено как группа.
  moduleNames.add('tabel-v2');
  for (const element of map.elements) {
    if (!element.files.length) problems.push(`у элемента «${element.id}» нет файлов — склейка не найдёт место в коде`);
    for (const file of element.files) {
      if (!existsSync(path.join(repo, file))) problems.push(`у элемента «${element.id}» файл не существует: ${file}`);
    }
    for (const module of element.modules) {
      if (!moduleNames.has(module)) problems.push(`у элемента «${element.id}» неизвестный модуль: ${module}`);
    }
  }
  return problems;
}

// Чтение собранной карты. Служба берёт карту из рабочей копии: она проверяет
// жалобы на том коде, который лежит рядом, а не на том, что отдан сайту.
export async function loadMap(repo = REPO) {
  const raw = await readFile(path.join(repo, MAP_FILE), 'utf8');
  return JSON.parse(raw);
}

// Индекс для разбора: экран → элементы, элемент → карточка. Строится один раз,
// чтобы не перебирать массивы в каждом промпте.
export function indexMap(map) {
  const byId = new Map();
  for (const element of map.elements || []) byId.set(element.id, element);
  return {
    element: (id) => byId.get(id) || null,
    byScreen(screen) {
      return (map.elements || []).filter((element) => element.screens.includes(screen));
    },
    ids() {
      return [...byId.keys()];
    },
  };
}

// Сравнение собранной карты с файлом на диске: смотрим только содержимое.
// Время сборки и commit, на котором карта собрана, — отметки «когда и от чего»;
// они меняются при каждом запуске и к рассинхрону карты с кодом отношения не
// имеют. Иначе проверка краснела бы сразу после каждого коммита карты.
export function mapsMatch(current, built) {
  const content = (value) => JSON.stringify({...value, generated_at: '', baseline_commit: ''});
  return content(current) === content(built);
}

async function readSources(repo = REPO) {
  const [notesText, modulesText, shellText] = await Promise.all([
    readFile(path.join(repo, NOTES_FILE), 'utf8'),
    readFile(path.join(repo, MODULES_FILE), 'utf8'),
    readFile(path.join(repo, SHELL_FILE), 'utf8'),
  ]);
  return {
    notes: parseNotes(notesText),
    modules: parseModules(JSON.parse(modulesText)),
    tabs: parseTabs(shellText),
  };
}

function gitBaseline(repo = REPO) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {cwd: repo, encoding: 'utf8'}).trim();
  } catch {
    return '';
  }
}

async function main() {
  const check = process.argv.slice(2).includes('--check');
  const sources = await readSources();
  const map = buildMap({...sources, baseline: gitBaseline()});
  const problems = validateMap(map, {modules: sources.modules, tabs: sources.tabs});

  if (check) {
    let current = null;
    try {
      current = JSON.parse(await readFile(path.join(REPO, MAP_FILE), 'utf8'));
    } catch {
      current = null;
    }
    if (!current) problems.push('working-test/app-map.json не собран — запусти tools/app-map.mjs');
    else if (!mapsMatch(current, map)) problems.push('working-test/app-map.json устарел — запусти tools/app-map.mjs');
  }

  if (problems.length) {
    console.log('КАРТА ПРИЛОЖЕНИЯ: проблемы');
    for (const problem of problems) console.log(`- ${problem}`);
    process.exitCode = 1;
    return;
  }

  if (!check) {
    await writeFile(path.join(REPO, MAP_FILE), `${JSON.stringify(map, null, 2)}\n`, 'utf8');
    console.log(`карта приложения собрана: экранов ${map.screens.length}, элементов ${map.elements.length}, модулей ${map.modules.length}`);
    return;
  }
  console.log(`карта приложения сходится: экранов ${map.screens.length}, элементов ${map.elements.length}`);
}

// Запуск только при прямом вызове: тесты импортируют чистые функции и не
// должны писать файлы.
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    console.log(`ошибка: ${error?.message || error}`);
    process.exitCode = 1;
  });
}
