// Аудит 106, №43: служебные участки CSS принадлежат ровно одному владельцу,
// и владелец закреплён в рабочей модели модулей (working-test/modules.json).
//
// Что закреплено (и чего этот тест НЕ делает):
//   * блок «Сброс таймера ходки» живёт только в styles/owner-reset-hold.css,
//     блок «Хаб настроек» — только в styles/owner-settings-hub.css;
//   * карта владения записана в modules.json (`owners` у модуля style-04):
//     файл стилей → скрипт-владелец → название участка. Таблицы в документе
//     недостаточно: модель читает сборка, поэтому владелец закреплён в коде;
//   * эти файлы входят в тот же модуль style-04, что и styles/style-04.css,
//     и склеиваются в прежнем порядке — каскад и место в <style> не меняются;
//   * скрипт-владелец действительно подключён в modules.json, а его шапка
//     ссылается на свой CSS-файл (иначе следующий перенос ищет блок не там);
//   * ни один другой файл стилей не описывает тех же селекторов владельца
//     (двойное подключение поймано), в shell.html по одному маркеру модуля;
//   * владелец-скрипт не возвращает себе CSS (старые инъекции удалены);
//   * порядок источников проверяется по факту склейки: перестановка меняет
//     байты, поэтому тест чувствителен к перестановке, а не только к наличию.
//
// Тест читает исходники и модель модулей. Сборку не запускает, файлов не
// пишет, сеть и браузер не использует.
// Запуск: node --test working-test/source/core/owner-boundaries.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, '..');
const read = (...parts) => readFileSync(join(source, ...parts), 'utf8');
const model = JSON.parse(readFileSync(join(source, '..', 'modules.json'), 'utf8'));
const modules = model.modules;
const shell = read('shell.html');

const BASE_CSS = 'styles/style-04.css';
const STYLE_MODULE = 'style-04';
const styleModule = modules.find(m => m.name === STYLE_MODULE);
// Карта владения — из рабочей модели, не из этого файла: иначе перенос
// проверял бы сам себя и не заметил бы, что модель разошлась с диском.
const OWNERS = ((styleModule || {}).owners || []).map(owner => ({...owner}));
// Склейка — именно байты файлов подряд, без разделителей. Array#toString
// подставлял бы запятые между файлами: тогда «склейка» не равна собранному
// CSS и перестановка проверялась бы на другом содержимом.
const joinSources = files => Buffer.concat(files.map(file => readFileSync(join(source, file)))).toString('utf8');

// Селекторы правил: комментарии убрать, вложенность @media раскрыть, сами
// служебные блоки @import/@font-face/@media головой селектора не считать.
function selectors(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  let depth = 0;
  let head = '';
  for (const ch of clean) {
    if (ch === '{') {
      const top = head.trim();
      if (top && !top.startsWith('@')) {
        out.push(...top.split(',').map(part => part.trim()).filter(Boolean));
      }
      depth += 1;
      head = '';
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      head = '';
      continue;
    }
    if (ch === ';' && depth === 0) { head = ''; continue; }
    head += ch;
  }
  return out;
}

test('карта владения закреплена в modules.json и ведёт к существующим файлам', () => {
  assert.ok(styleModule, `модуль ${STYLE_MODULE} объявлен в modules.json`);
  assert.equal(styleModule.kind, 'style', `${STYLE_MODULE} остаётся модулем стилей`);
  assert.ok(OWNERS.length >= 2, 'в модели есть карта владельцев CSS-участков');
  for (const owner of OWNERS) {
    assert.match(owner.file, /^styles\/owner-[a-z0-9-]+\.css$/, `файл владельца в styles/: ${owner.file}`);
    assert.match(owner.script, /^features\/[a-z0-9-]+\.js$/, `скрипт владельца в features/: ${owner.script}`);
    assert.ok(owner.section && owner.section.trim().length > 0, `у ${owner.file} назван участок`);
    assert.ok(existsSync(join(source, owner.file)), `файл владельца есть на диске: ${owner.file}`);
    assert.ok(existsSync(join(source, owner.script)), `скрипт владельца есть на диске: ${owner.script}`);
    // Владелец-скрипт подключён в рабочей модели: файл без модуля не грузится.
    const holder = modules.find(m => (m.sources || []).includes(owner.script));
    assert.ok(holder, `скрипт владельца объявлен в modules.json: ${owner.script}`);
    assert.equal(holder.kind, 'script', `владелец ${owner.script} — рабочий скрипт-модуль`);
  }
  // Один владелец — один файл и один скрипт: перекрёстное владение запрещено.
  assert.equal(new Set(OWNERS.map(o => o.file)).size, OWNERS.length, 'каждый файл владельца указан один раз');
  assert.equal(new Set(OWNERS.map(o => o.script)).size, OWNERS.length, 'у каждого участка свой скрипт');
});

test('модуль style-04 склеен из базового файла и файлов владельцев в прежнем порядке', () => {
  assert.deepEqual(
    styleModule.sources,
    [BASE_CSS, ...OWNERS.map(owner => owner.file)],
    'источники: база, затем владельцы в том же порядке, что и раньше в одном файле',
  );
  for (const file of styleModule.sources) {
    assert.ok(existsSync(join(source, file)), `исходник модуля есть на диске: ${file}`);
  }
  assert.equal(new Set(styleModule.sources).size, styleModule.sources.length, 'один источник не объявлен дважды');
  // Тот же источник не должен попасть в другой модуль: verify-working-test.py
  // отказывает в повторе, но проверка нужна и до сборки.
  for (const file of styleModule.sources) {
    const others = modules.filter(m => m.name !== STYLE_MODULE && (m.sources || []).includes(file));
    assert.deepEqual(others.map(m => m.name), [], `исходник ${file} подключён только в ${STYLE_MODULE}`);
  }
});

test('порядок владельцев закреплён отдельно: согласованная перестановка не проходит', () => {
  // Канонический порядок — тот, что был в монолитном style-04.css до
  // переноса: сначала блок сброса таймера, затем хаб настроек. Если
  // переставить и `owners`, и `sources` согласованно, проверка «база +
  // владельцы» выше этого не заметит: она берёт порядок из самой карты.
  const CANON = [BASE_CSS, 'styles/owner-reset-hold.css', 'styles/owner-settings-hub.css'];
  const problems = list => {
    const out = [];
    if (!Array.isArray(list)) return ['список источников отсутствует'];
    if (list.length !== CANON.length) out.push(`источников ${list.length}, ожидалось ${CANON.length}`);
    CANON.forEach((want, i) => { if (list[i] !== want) out.push(`место ${i}: ${list[i]}, ожидался ${want}`); });
    if (new Set(list).size !== list.length) out.push('источник повторяется');
    return out;
  };
  assert.deepEqual(problems(styleModule.sources), [], 'порядок источников совпадает с прежним монолитом');

  // Отрицательные контроли: те же правила обязаны отвергать подмены.
  const swappedModels = [
    ['styles/style-04.css', 'styles/owner-settings-hub.css', 'styles/owner-reset-hold.css'],
    ['styles/owner-reset-hold.css', 'styles/style-04.css', 'styles/owner-settings-hub.css'],
    ['styles/style-04.css', 'styles/owner-reset-hold.css'],
    ['styles/style-04.css', 'styles/owner-reset-hold.css', 'styles/owner-settings-hub.css', 'styles/style-05.css'],
  ];
  for (const list of swappedModels) {
    assert.ok(problems(list).length > 0, `подмена отвергнута: ${list.join(', ')}`);
  }
});

test('базовый файл не держит правила владельцев, владельцы держат их полностью', () => {
  const base = read(BASE_CSS);
  const baseSelectors = selectors(base);
  for (const owner of OWNERS) {
    assert.ok(!base.includes(`=== ${owner.section}`), `база больше не содержит блок «${owner.section}»`);
    const css = read(owner.file);
    assert.ok(css.includes(`=== ${owner.section}`), `блок «${owner.section}» лежит в ${owner.file}`);
    assert.ok(css.trim().length > 0, `${owner.file} не пустой`);
    assert.ok(!css.toLowerCase().includes('</style'), `в ${owner.file} нет закрывающего тега style (подстановка стендов)`);
    // Шапка владельца ссылается на свой файл: без этого следующий перенос
    // снова положит правила в общий style-04.css.
    assert.ok(read(owner.script).includes(owner.file), `${owner.script} ссылается на ${owner.file}`);
  }
  // Перенос не должен унести в базу правила владельца и наоборот: сверяем
  // фактические селекторы, а не текст комментария.
  const resetSelectors = selectors(read('styles/owner-reset-hold.css'));
  const hubSelectors = selectors(read('styles/owner-settings-hub.css'));
  assert.ok(resetSelectors.length > 0 && resetSelectors.every(sel => sel.startsWith('.btn-arrive.admin-can-hold')),
    'в блоке сброса только селекторы кнопки удержания: ' + resetSelectors.join(' | '));
  assert.ok(hubSelectors.length > 0
    && hubSelectors.every(sel => sel.startsWith('#settingsModal') || sel.startsWith('#settingsCategoryModal')),
  'в блоке хаба только селекторы окон настроек: ' + hubSelectors.join(' | '));
  assert.ok(!baseSelectors.some(sel => sel.startsWith('.btn-arrive.admin-can-hold')),
    'в базе не осталось правил кнопки удержания');
  assert.ok(!baseSelectors.some(sel => sel.startsWith('#settingsCategoryModal')),
    'в базе не осталось правил окна раздела настроек');
});

test('ни один другой файл стилей не описывает селекторы владельцев', () => {
  // Двойное подключение поймано: правило владельца, найденное в чужом файле,
  // означает, что каскад зависит от порядка загрузки, а не от владельца.
  const prefixes = {reset: '.btn-arrive.admin-can-hold', hub: '#settingsCategoryModal'};
  for (const [key, prefix] of Object.entries(prefixes)) {
    const ownerFile = key === 'reset' ? 'styles/owner-reset-hold.css' : 'styles/owner-settings-hub.css';
    const duplicate = styleModule.sources
      .filter(file => file !== ownerFile)
      .filter(file => selectors(read(file)).some(sel => sel.startsWith(prefix)));
    assert.deepEqual(duplicate, [], `селекторы «${prefix}» есть только у владельца: ${ownerFile}`);
  }
  // И в других модулях стилей тех же правил нет.
  for (const module of modules.filter(m => m.name !== STYLE_MODULE && m.kind === 'style')) {
    const css = (module.sources || []).map(file => read(file)).join('\n');
    assert.ok(!/\.btn-arrive\.admin-can-hold/.test(css), `селектор удержания не продублирован в ${module.name}`);
    assert.ok(!/#settingsCategoryModal/.test(css), `селектор хаба не продублирован в ${module.name}`);
  }
});

test('каскад: @import остаётся первым, склейка равна прежнему порядку', () => {
  const base = read(BASE_CSS);
  assert.ok(base.replace(/^\s+/, '').startsWith('@import url('), '@import caveat.css по-прежнему первым в базовом файле');
  const joined = joinSources(styleModule.sources);
  // Порядок источников — это порядок правил. Перестановка ТОЛЬКО владельцев
  // (база остаётся первой) меняет склейку: значит проверка чувствительна к
  // порядку, а не только к составу. Проверяем обе стороны, чтобы склейка не
  // была строкой с разделителями между файлами.
  const ownerFirst = joinSources([BASE_CSS, ...styleModule.sources.slice(1).reverse()]);
  assert.notEqual(joined, ownerFirst, 'перестановка владельцев меняет склейку');
  assert.equal(joined, read(BASE_CSS) + styleModule.sources.slice(1).map(file => read(file)).join(''),
    'склейка — байты файлов подряд, без вставленных разделителей');
  const dropped = joinSources(styleModule.sources.slice(1));
  assert.ok(joined.length > dropped.length, 'склейка содержит и базовый файл, и блоки владельцев');
  // Сумма длин файлов совпадает с длиной склейки: лишних байтов нет.
  assert.equal(joined.length, styleModule.sources.reduce((sum, file) => sum + read(file).length, 0),
    'длина склейки равна сумме длин источников');
  // Блок владельца обязан идти после базовых правил: иначе его правила
  // оказались бы в каскаде раньше общих и потеряли бы приоритет.
  for (const owner of OWNERS) {
    assert.ok(joined.indexOf(owner.section) > joined.indexOf('@import url('), `блок «${owner.section}» идёт после @import`);
  }
  // Прежние правила владельцев опирались на стили базы, а не наоборот: имя
  // участка в базе не должно появляться ещё раз.
  for (const owner of OWNERS) {
    assert.equal(joined.split(`=== ${owner.section}`).length, 2, `участок «${owner.section}» описан ровно один раз`);
  }
});

test('shell.html подключает style-04 и каждый скрипт ровно один раз', () => {
  assert.equal((shell.match(/<!--\s*TEST-MODULE:style-04\s*-->/g) || []).length, 1,
    'маркер style-04 один: файлы владельцев склеиваются в тот же блок стилей');
  for (const owner of OWNERS) {
    const name = modules.find(m => (m.sources || []).includes(owner.script))?.name;
    assert.ok(name, `скрипт владельца объявлен в modules.json: ${owner.script}`);
    const markers = (shell.match(new RegExp('<!--\\s*TEST-MODULE:' + name + '\\s*-->', 'g')) || []).length;
    assert.equal(markers, 1, `модуль ${name} подключён один раз`);
  }
  const markers = [...shell.matchAll(/<!--\s*TEST-MODULE:([a-z0-9-]+)\s*-->/g)].map(m => m[1]);
  assert.deepEqual(markers, modules.map(m => m.name),
    'порядок маркеров совпадает с modules.json: перестановка не вводится этим переносом');
});

test('владелец-скрипт не возвращает себе CSS и не плодит обработчики', () => {
  for (const owner of OWNERS) {
    const script = read(owner.script);
    assert.ok(!/createElement\('style'\)/.test(script), `${owner.script} не создаёт стили: вид задан файлом владельца`);
    assert.ok(!/head\.appendChild/.test(script), `${owner.script} не вставляет блок стилей в head`);
  }
  // Повторное исполнение не должно добавлять второй обработчик: у каждого
  // владельца есть свой признак инициализации.
  const resetHold = read('features/reset-hold.js');
  assert.match(resetHold, /if \(window\.__resetHoldV5\) return;/, 'у сброса таймера есть защита от второго запуска');
  const settingsHub = read('features/settings-hub.js');
  assert.match(settingsHub, /document\.getElementById\('settingsCategoryModal'\)\)return;/,
    'у хаба настроек есть защита от второго окна');
  // Наблюдатели и интервалы владельцев живут в их файлах, а не в style-04.
  assert.match(resetHold, /list\.dataset\.resetObsV5 === '1'/, 'наблюдатель списка не подключается дважды');
});
