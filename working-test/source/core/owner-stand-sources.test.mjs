// Аудит 106, №43: помощник стендов берёт тот же состав style-04, что и сборка.
//
// Зачем отдельный тест: стенды `tests/global` и `tests/direction` собирают
// страницу в памяти и сами решают, какой CSS положить на место первого
// блока `<style>`. Если помощник разойдётся с `working-test/modules.json`,
// стенд тихо проверит неполную страницу: правила владельца на экране есть,
// а в проверяемом источнике нет (или наоборот).
//
// Тест ничего не запускает из стендов, сборку не собирает, браузер не
// открывает. Стенды разбираются как текст Python (модуль `ast`): проверка
// ищет настоящий вызов помощника, а не слово в комментарии, и ловит прямое
// чтение `styles/style-04.css` в любой прежней форме записи.
// Запуск: node --test working-test/source/core/owner-stand-sources.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, '..');
const repo = join(source, '..', '..');
const model = JSON.parse(readFileSync(join(source, '..', 'modules.json'), 'utf8'));
const helperPath = join(repo, 'tests', 'global', 'style_module_sources.py');
const helper = readFileSync(helperPath, 'utf8');

const styleModule = model.modules.find(m => m.name === 'style-04');
const sources = styleModule.sources;
const owners = styleModule.owners || [];

const stands = [
  'tests/global/line-touch-targets-browser.py',
  'tests/global/line-caption-size-browser.py',
  'tests/global/log-buttons-browser.py',
  'tests/global/nav-order-browser.py',
  'tests/global/paper-scroll-hint-browser.py',
  'tests/global/paper-sticky-truck-browser.py',
  'tests/global/paper-viewer-zoom-restore-browser.py',
  'tests/global/line-btn-contrast-browser.py',
  'tests/global/line-keyboard-hold-browser.py',
  'tests/global/back-layer-browser.py',
  'tests/global/focus-return-browser.py',
  'tests/global/header-compact-browser.py',
  'tests/direction/material-modal-browser.py',
  'tests/direction/report-edit-material-browser.py',
];

// Разбор Python без запуска стендов: настоящие вызовы помощника, порядок
// «импорт раньше использования» и прямое чтение базового файла.
const PROBE = String.raw`
import ast, json, sys
items = json.load(sys.stdin)
READERS = {"read_text", "read_bytes", "open", "readFileSync", "read_text_sync"}
out = {}
for name, text in items.items():
    tree = ast.parse(text)
    import_line, uses, before, direct = None, [], [], []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "style_module_sources":
                    import_line = node.lineno if import_line is None else min(import_line, node.lineno)
        if isinstance(node, ast.ImportFrom) and (node.module or "") == "style_module_sources":
            import_line = node.lineno if import_line is None else min(import_line, node.lineno)
        if isinstance(node, ast.Name) and node.id == "style_module_sources" and isinstance(node.ctx, ast.Load):
            uses.append(node.lineno)
            if import_line is None or node.lineno < import_line:
                before.append(node.lineno)
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str) \
                and "style-04.css" in node.value.value:
            direct.append(node.lineno)
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
            consts = [n.value for n in ast.walk(node) if isinstance(n, ast.Constant) and isinstance(n.value, str)]
            if any("style-04.css" in c for c in consts):
                direct.append(node.lineno)
        if isinstance(node, ast.Call):
            func = node.func
            fname = func.id if isinstance(func, ast.Name) else (func.attr if isinstance(func, ast.Attribute) else "")
            if fname in READERS:
                consts = [n.value for n in ast.walk(node) if isinstance(n, ast.Constant) and isinstance(n.value, str)]
                if any("style-04.css" in c for c in consts):
                    direct.append(node.lineno)
    out[name] = {"import_line": import_line, "uses": uses,
                 "before_import": before, "direct_reads": sorted(set(direct))}
print(json.dumps(out, ensure_ascii=False))
`;

const analyse = fileText => JSON.parse(execFileSync(
  'python3', ['-I', '-B', '-c', PROBE],
  { input: JSON.stringify(fileText), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
));

// Помощник обязан давать тот же состав при любом дереве: полный комплект,
// прежняя монолитная база и явная ошибка на неполном комплекте.
const PLAN_PROBE = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
import style_module_sources as helper
legal = {"styles/style-04.css": "base",
         "styles/owner-reset-hold.css": "base /* === Сброс таймера ходки */",
         "styles/owner-settings-hub.css": "base /* === Хаб настроек */"}
monolith = "base /* === Сброс таймера ходки */ /* === Хаб настроек */"
cases = {
  "complete": list(legal),
  "monolithic": ["styles/style-04.css"],
  "incomplete": ["styles/style-04.css", "styles/owner-reset-hold.css"],
  "no_base": ["styles/owner-reset-hold.css", "styles/owner-settings-hub.css"],
  "empty": [],
}
out = {}
for name, present in cases.items():
    base_text = monolith if name == "monolithic" else legal.get("styles/style-04.css")
    try:
        out[name] = list(helper.plan(present, base_text))
    except SystemExit as exc:
        out[name] = "ERR:" + str(exc)
print(json.dumps(out, ensure_ascii=False))
`;

const planCheck = () => JSON.parse(execFileSync(
  'python3', ['-I', '-B', '-c', PLAN_PROBE, join(repo, 'tests', 'global')],
  { encoding: 'utf8' },
));

test('помощник стендов знает те же файлы и участки style-04, что и modules.json', () => {
  const base = helper.match(/^BASE = "([^"]+)"/m);
  const ownersLine = helper.match(/^OWNERS = \(([\s\S]*?)\)$/m);
  const sectionsLine = helper.match(/^OWNER_SECTIONS = \(([\s\S]*?)\)$/m);
  assert.ok(base, 'в помощнике объявлен BASE');
  assert.ok(ownersLine, 'в помощнике объявлен OWNERS');
  assert.ok(sectionsLine, 'в помощнике объявлены названия участков владельцев');
  const ownerFiles = [...ownersLine[1].matchAll(/"([^"]+)"/g)].map(m => m[1]);
  const ownerSections = [...sectionsLine[1].matchAll(/"([^"]+)"/g)].map(m => m[1]);
  assert.equal(base[1], sources[0], 'базовый файл помощника совпадает с первым источником модуля');
  assert.deepEqual(ownerFiles, sources.slice(1),
    'файлы владельцев у помощника идут в том же порядке, что в modules.json');
  assert.deepEqual(ownerSections, owners.map(owner => owner.section),
    'названия участков у помощника те же, что в карте владельцев');
});

test('помощник не подменяет сборку: файлов не пишет и в сеть не ходит', () => {
  for (const forbidden of ['requests', 'urllib', 'http.client', 'open(', 'write_text', 'write_bytes']) {
    assert.ok(!helper.includes(forbidden), `в помощнике нет ${forbidden}`);
  }
});

test('состав модуля: полный комплект, прежняя монолитная база, неполный комплект — ошибка', () => {
  const plan = planCheck();
  assert.deepEqual(plan.complete, sources, 'полный комплект — база и владельцы в порядке modules.json');
  assert.deepEqual(plan.monolithic, [sources[0]],
    'прежняя монолитная база без файлов владельцев даёт только базу: блоки уже внутри неё');
  assert.match(plan.incomplete, /^ERR:/, 'неполный комплект владельцев — явная ошибка, а не тихая потеря');
  assert.match(plan.incomplete, /owner-settings-hub/, 'в ошибке назван недостающий файл');
  assert.match(plan.no_base, /^ERR:/, 'без базового файла модуль не собирается');
  assert.match(plan.empty, /^ERR:/, 'пустое дерево — тоже ошибка');
});

test('разбор стендов чувствителен: ловит старую форму чтения и слово в комментарии', () => {
  // Отрицательные контроли гоняют тот же разбор, что и настоящие стенды.
  const probe = analyse({
    'old_form.py': 'import pathlib\nSOURCE = pathlib.Path(".")\ncss = (SOURCE / "styles/style-04.css").read_text()\n',
    'old_const.py': 'STYLE_FILE = "styles/style-04.css"\ncss = open(STYLE_FILE).read()\n',
    'comment_only.py': '# стили берём через style_module_sources\ncss = "x"\n',
    'before_import.py': 'FILES = style_module_sources.files(".")\nimport style_module_sources\n',
    'good.py': 'import style_module_sources\ncss = style_module_sources.read_text(".")\n',
  });
  assert.deepEqual(probe['old_form.py'].direct_reads.length, 1, 'старая форма (SOURCE / "...").read_text() поймана');
  assert.ok(probe['old_const.py'].direct_reads.length >= 1, 'константа с путём базового файла поймана');
  assert.equal(probe['comment_only.py'].uses.length, 0, 'слово в комментарии не считается использованием помощника');
  assert.deepEqual(probe['before_import.py'].before_import, [1], 'использование до импорта поймано');
  assert.deepEqual(probe['good.py'].direct_reads, [], 'новая форма прямого чтения не содержит');
  assert.deepEqual(probe['good.py'].before_import, [], 'новая форма использует помощник после импорта');
});

test('14 стендов берут весь модуль style-04 через помощника, а не один базовый файл', () => {
  const texts = Object.fromEntries(stands.map(rel => [rel, readFileSync(join(repo, rel), 'utf8')]));
  const probe = analyse(texts);
  for (const rel of stands) {
    const info = probe[rel];
    assert.ok(info.import_line, `${rel} импортирует помощник`);
    assert.ok(info.uses.length > 0, `${rel} действительно вызывает помощник в коде, а не упоминает словом`);
    assert.deepEqual(info.before_import, [],
      `${rel} не использует помощник раньше импорта (иначе NameError на старте)`);
    assert.deepEqual(info.direct_reads, [],
      `${rel} не читает styles/style-04.css напрямую — только через помощник модуля`);
  }
});

test('оба стенда вставляют CSS модуля в порядке склейки: без set и без сортировки', () => {
  // Раунд 2/5: `set(style_module_sources.files(root))` и `list(...)` теряют
  // порядок правил. Для CSS порядок блоков — это каскад, поэтому оба стенда
  // обязаны брать упорядоченный кортеж помощника как есть и дописывать
  // остальные стили после него.
  const ORDER_PROBE = String.raw`
import ast, json, sys
items = json.load(sys.stdin)
out = {}
for name, text in items.items():
    tree = ast.parse(text)
    info = {"assignment": None, "set_calls": [], "loops": [], "other": None}
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == "module_files":
                    info["assignment"] = ast.unparse(node.value).strip()
                if isinstance(target, ast.Name) and target.id == "OTHER_STYLE_FILES":
                    try:
                        info["other"] = list(ast.literal_eval(node.value))
                    except Exception:
                        info["other"] = ast.unparse(node.value)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "set":
            text_args = " ".join(ast.unparse(a) for a in node.args)
            if "style_module_sources" in text_args:
                info["set_calls"].append(text_args)
        if isinstance(node, (ast.For, ast.comprehension)):
            it = ast.unparse(node.iter).strip() if isinstance(node, ast.For) else ast.unparse(node.iter).strip()
            if "module_files" in it:
                info["loops"].append(it)
    out[name] = info
print(json.dumps(out, ensure_ascii=False))
`;
  const both = ['tests/global/back-layer-browser.py', 'tests/global/focus-return-browser.py'];
  const expectedOther = ['styles/style-05.css', 'styles/bug-report.css',
    'styles/chat.css', 'styles/game-coins-style.css'];

  // Один и тот же разбор и одни и те же правила судят и настоящие стенды, и
  // отрицательные контроли. Проверка возвращает список нарушений, поэтому её
  // видно и на «хорошем» файле (пусто), и на подставленной старой форме.
  const orderProblems = (info, expected = expectedOther) => {
    const out = [];
    if (!info) return ['разбор не дал результата'];
    if (info.set_calls.length) out.push(`файлы модуля завёрнуты в set (${info.set_calls[0]}) — порядок CSS теряется`);
    if (info.assignment !== 'style_module_sources.files(root)') {
      out.push(`состав модуля: ${info.assignment}, ожидался упорядоченный кортеж помощника`);
    }
    if (JSON.stringify(info.other) !== JSON.stringify(expected)) {
      out.push(`остальные стили: ${JSON.stringify(info.other)}, ожидались ${JSON.stringify(expected)}`);
    }
    const loop = info.loops.find(it => it.includes('OTHER_STYLE_FILES'));
    if (!loop) out.push('остальные стили не добавляются к файлам модуля');
    else if (loop !== 'module_files + OTHER_STYLE_FILES') {
      out.push(`порядок вставки: ${loop}, ожидался module_files + OTHER_STYLE_FILES`);
    }
    if (loop && /sorted\(/.test(loop)) out.push('сортировка меняет порядок каскада');
    return out;
  };

  const analyseOrder = texts => JSON.parse(execFileSync('python3', ['-I', '-B', '-c', ORDER_PROBE], {
    input: JSON.stringify(texts),
    encoding: 'utf8',
  }));

  const probe = analyseOrder(Object.fromEntries(both.map(rel => [rel, readFileSync(join(repo, rel), 'utf8')])));
  for (const rel of both) {
    assert.deepEqual(orderProblems(probe[rel]), [], `${rel}: порядок блоков CSS модуля нарушен`);
  }

  // Отрицательные контроли: старая форма подаётся тому же разбору в памяти.
  // Множество при этом не исполняется — порядок `set` не воспроизводится и не
  // зависит от PYTHONHASHSEED; проверяется сама форма записи.
  const fixtures = {
    'old_set.py': [
      'import style_module_sources',
      'OTHER_STYLE_FILES = ("styles/style-05.css", "styles/bug-report.css", "styles/chat.css", "styles/game-coins-style.css")',
      'def source_page(root):',
      '    module_files = set(style_module_sources.files(root))',
      '    for rel in list(module_files) + list(OTHER_STYLE_FILES):',
      '        pass',
    ].join('\n'),
    'old_list.py': [
      'import style_module_sources',
      'OTHER_STYLE_FILES = ("styles/style-05.css", "styles/bug-report.css", "styles/chat.css", "styles/game-coins-style.css")',
      'def source_page(root):',
      '    module_files = style_module_sources.files(root)',
      '    for rel in list(module_files) + list(OTHER_STYLE_FILES):',
      '        pass',
    ].join('\n'),
    'sorted_form.py': [
      'import style_module_sources',
      'OTHER_STYLE_FILES = ("styles/style-05.css", "styles/bug-report.css", "styles/chat.css", "styles/game-coins-style.css")',
      'def source_page(root):',
      '    module_files = style_module_sources.files(root)',
      '    for rel in sorted(module_files + OTHER_STYLE_FILES):',
      '        pass',
    ].join('\n'),
    'other_first.py': [
      'import style_module_sources',
      'OTHER_STYLE_FILES = ("styles/style-05.css", "styles/bug-report.css", "styles/chat.css", "styles/game-coins-style.css")',
      'def source_page(root):',
      '    module_files = style_module_sources.files(root)',
      '    for rel in OTHER_STYLE_FILES + module_files:',
      '        pass',
    ].join('\n'),
    'new_form.py': [
      'import style_module_sources',
      'OTHER_STYLE_FILES = ("styles/style-05.css", "styles/bug-report.css", "styles/chat.css", "styles/game-coins-style.css")',
      'def source_page(root):',
      '    module_files = style_module_sources.files(root)',
      '    for rel in module_files + OTHER_STYLE_FILES:',
      '        pass',
    ].join('\n'),
  };
  const fixturesProbe = analyseOrder(fixtures);
  assert.match(orderProblems(fixturesProbe['old_set.py']).join('; '), /set \(/,
    'разбор отвергает прежнюю форму с set(style_module_sources.files(root))');
  assert.match(orderProblems(fixturesProbe['old_list.py']).join('; '), /порядок вставки/,
    'разбор отвергает list(module_files) + list(OTHER_STYLE_FILES)');
  assert.match(orderProblems(fixturesProbe['sorted_form.py']).join('; '), /сортировка/,
    'разбор отвергает sorted(module_files + OTHER_STYLE_FILES)');
  assert.match(orderProblems(fixturesProbe['other_first.py']).join('; '), /порядок вставки/,
    'разбор отвергает вставку остальных стилей раньше модуля');
  assert.deepEqual(orderProblems(fixturesProbe['new_form.py']), [],
    'правильная форма проходит тот же разбор — контроль не «красный всегда»');

  // Фактическая последовательность блоков: база, владельцы, затем остальные
  // стили. Значения берутся из помощника, а не из ожиданий теста.
  const SEQ_PROBE = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
import style_module_sources as helper
data = json.load(sys.stdin)
print(json.dumps(list(helper.files(data["root"])) + list(data["other"]), ensure_ascii=False))
`;
  const seq = JSON.parse(execFileSync('python3', ['-I', '-B', '-c', SEQ_PROBE, join(repo, 'tests', 'global')], {
    input: JSON.stringify({ root: source, other: expectedOther }), encoding: 'utf8',
  }));
  assert.deepEqual(seq, [
    'styles/style-04.css', 'styles/owner-reset-hold.css', 'styles/owner-settings-hub.css',
    ...expectedOther,
  ], 'порядок блоков: база → владельцы → остальные стили');
});

test('в базовом файле не осталось владельцев, а помощник возвращает весь модуль', () => {
  const base = readFileSync(join(source, sources[0]), 'utf8');
  for (const owner of owners) {
    assert.ok(!base.includes(`=== ${owner.section}`),
      `базовый файл не содержит блок «${owner.section}»`);
  }
});
