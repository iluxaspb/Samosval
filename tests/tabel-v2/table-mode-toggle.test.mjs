// Жалоба №4 (02.12.2026): переключатель «только числа / полный вид» должен
// стоять в одной строке с импортом Excel, экспортом Excel и «Поделиться PDF».
// Проверка по тексту исходника — как в line-sync-entry.test.mjs: контракт
// виден в коде, а сборка этих файлов DOM не требует.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

const grid = read('working-test/tabel-v2/grid.mjs');
const css = read('working-test/tabel-v2/workspace.css');

// Строка сборки панели обмена: импорт, экспорт, PDF и переключатель режима.
function transferRow() {
  const line = grid
    .split('\n')
    .find((l) => l.includes("transferTools.innerHTML=btn('Импорт Excel'"));
  assert.ok(line, 'панель обмена собирается одной строкой');
  return line;
}

test('переключатель режима стоит в строке импорта, экспорта и PDF', () => {
  const row = transferRow();
  for (const action of ['import-excel', 'export-excel', 'pdf', 'table-mode']) {
    assert.match(row, new RegExp("'" + action + "'"), 'в строке обмена есть ' + action);
  }
  assert.ok(
    row.indexOf("'table-mode'") > row.indexOf("'pdf'"),
    'переключатель идёт после кнопок обмена',
  );
});

test('переключатель сохраняет режим в config.tableMode и сразу перерисовывает', () => {
  const handler = grid.slice(
    grid.indexOf("modeButton.onclick="),
    grid.indexOf('let others=[]'),
  );
  assert.match(handler, /s\.config\(\)/, 'берёт текущую настройку объекта');
  assert.match(handler, /c\.tableMode=c\.tableMode==='full'\?'simple':'full'/, 'переключает оба режима');
  assert.match(handler, /await s\.saveConfig\(c,base\)/, 'сохраняет через saveConfig');
  assert.match(handler, /s\.require\('settings','edit'\)/, 'право проверяется при нажатии');
  assert.match(handler, /draw\(\)/, 'сразу перерисовывает таблицу без перезагрузки');
});

test('кнопка показывает текущий режим и скрыта там, где режима нет', () => {
  const draw = grid.slice(grid.indexOf('function draw()'), grid.indexOf('function autoWidth('));
  assert.match(draw, /modeButton\.hidden = sheetId !== "linked" \|\| !modeAllowed\(\)/, 'скрыта на свободных листах и без права');
  assert.match(draw, /modeButton\.textContent = simple\(\) \? "Вид: числа" : "Вид: полный"/, 'надпись называет режим');
  assert.match(draw, /modeButton\.setAttribute\("aria-pressed", String\(simple\(\)\)\)/, 'нажатое состояние равно «только числа»');
});

test('право на переключение — как у окна настроек объекта', () => {
  assert.match(grid, /const modeAllowed=\(\)=>\{try\{s\.require\('settings','edit'\);return true;\}catch\{return false;\}\}/, 'без права settings.edit кнопка не работает');
});

// Жалоба №11 (02.12.2026): на телефоне 393 px четыре кнопки строки обмена
// вместе занимали больше ширины экрана (95+98+114+81 плюс зазоры = 403 px),
// поэтому переключатель с margin-left:auto уезжал на отдельную строку и
// растягивался на всю её ширину. Узкий вариант обязан ужимать кнопки так,
// чтобы все четыре оставались в одном ряду.
function mediaBlock(query) {
  const start = css.indexOf(query);
  assert.ok(start >= 0, 'в workspace.css есть ' + query);
  const open = css.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') {
      depth--;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  assert.fail('блок ' + query + ' не закрыт');
}

test('на узком экране строка обмена ужимается, чтобы четыре кнопки остались в ряд', () => {
  const narrow = mediaBlock('@media(max-width:480px)');
  const row = narrow.match(/\.tn-transfer-tools\s*\{([^}]*)\}/);
  assert.ok(row, 'в узком варианте есть правило .tn-transfer-tools');
  assert.match(row[1], /gap:\s*3px/, 'зазоры между кнопками ужаты до 3 px');
  const button = narrow.match(/\.tn-transfer-tools button\s*\{([^}]*)\}/);
  assert.ok(button, 'в узком варианте есть правило кнопок строки обмена');
  assert.match(button[1], /font-size:\s*11px/, 'шрифт кнопок 11 px');
  assert.match(button[1], /padding:\s*4px 5px/, 'отступы кнопок 4×5 px');
});

// Жалоба №13 (02.12.2026): «Вид числа» снова оказался на отдельной строке.
// Строка обмена собрана из четырёх кнопок фиксированной ширины, а перенос был
// разрешён (flex-wrap:wrap). На телефоне 412 px с крупным системным шрифтом
// сумма 387 px + зазоры уже не помещалась, и последняя кнопка с
// margin-left:auto уезжала вниз одна — выглядело как «кнопка на всю строку».
// Теперь строка не переносится, а кнопки ужимаются и обрезают надпись
// многоточием, поэтому все четыре всегда стоят в один ряд.
test('строка обмена не переносится: кнопки ужимаются, а не уезжают вниз', () => {
  const row = css.match(/\.tn-transfer-tools\s*\{([^}]*)\}/)[1];
  assert.match(row, /flex-wrap:\s*nowrap/, 'строка обмена не переносится');
  assert.doesNotMatch(row, /flex-wrap:\s*wrap/, 'перенос на вторую строку запрещён');
  const button = css.match(/\.tn-transfer-tools button\s*\{([^}]*)\}/)[1];
  assert.match(button, /min-width:\s*0/, 'кнопке разрешено ужиматься');
  assert.match(button, /overflow:\s*hidden/, 'надпись не вылезает за кнопку');
  assert.match(button, /text-overflow:\s*ellipsis/, 'длинная надпись обрезается многоточием');
});

