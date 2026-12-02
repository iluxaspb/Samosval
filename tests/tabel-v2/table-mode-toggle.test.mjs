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
