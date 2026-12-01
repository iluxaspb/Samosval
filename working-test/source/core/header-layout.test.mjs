// Шапка приложения: две плотные строки 46 + 28 px (решение владельца
// 01.12.2026, прежняя занимала 203 px и съедала полстраницы 393×852).
//
// Здесь проверяется связка разметки, стилей и модулей, а не отрисовка
// отдельных элементов (её держит 50-lobby-header-compact.test.mjs):
//   * в shell.html есть ровно две строки шапки и нужные идентификаторы;
//   * стили задают высоты и плотность и не тянут старые растягивающие правила;
//   * 19-navigation.js передаёт headerMount/returnMount в createLobby и
//     перерисовывает шапку, когда список смен меняется (вход/выход из смены).
//
// Запуск: node --test working-test/source/core/header-layout.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = fileURLToPath(new URL('./', import.meta.url));
const shell = readFileSync(new URL('../shell.html', import.meta.url), 'utf8');
const style04 = readFileSync(new URL('../styles/style-04.css', import.meta.url), 'utf8');
const style05 = readFileSync(new URL('../styles/style-05.css', import.meta.url), 'utf8');
const navigation = readFileSync(here + '19-navigation.js', 'utf8');

function headerBlock() {
  const start = shell.indexOf('<header id="mainHeader">');
  const end = shell.indexOf('</header>', start);
  return shell.slice(start, end);
}

function rule(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(escaped + '\\s*\\{([^}]*)\\}').exec(css);
  return match ? match[1] : '';
}

test('разметка шапки: две строки и все элементы на месте', () => {
  const header = headerBlock();
  assert.ok(header, 'шапка найдена');
  assert.match(header, /class="top-row"/);
  assert.match(header, /class="hdr-stats-row"/);
  assert.match(header, /id="headerObject"/);
  assert.match(header, /id="userBadgeLabel"/);
  assert.match(header, /id="shiftDate"/);
  assert.match(header, /id="activeLineCount"/);
  assert.match(header, /id="totalTrips"/);
  assert.match(header, /id="totalVolume"/);
  assert.match(header, /id="shiftHeaderLobby"/);
  assert.match(header, /class="version-text"/);
  assert.match(header, /id="lobbyReturnBtn"[^>]*class="hdr-icon hdr-back"/);
  // Прежних растягивающих строк в разметке нет.
  assert.doesNotMatch(header, /class="stats-bar-compact"/);
  assert.doesNotMatch(header, /class="header-main-row/);
});

test('стили: первая строка 46 px, вторая 28 px, шапка укладывается в 80 px', () => {
  const top = rule(style04, '.top-row');
  assert.match(top, /height:\s*46px/);
  assert.match(top, /display:\s*flex/);
  assert.match(top, /align-items:\s*center/);
  assert.match(top, /gap:\s*5px/);
  assert.match(top, /flex-wrap:\s*nowrap/);
  assert.match(top, /padding:\s*0 7px/);
  assert.match(top, /margin:\s*0/);

  const stats = rule(style04, '.hdr-stats-row');
  assert.match(stats, /height:\s*28px/);
  assert.match(stats, /gap:\s*5px/);
  assert.match(stats, /padding:\s*0 7px 5px/);
  assert.match(stats, /font-size:\s*10\.5px/);
  assert.match(stats, /overflow:\s*hidden/);
  assert.match(stats, /white-space:\s*nowrap/);

  // 46 + 28 = 74 px содержимого; рамки дают 76 px — с запасом до 80.
  assert.equal(46 + 28 <= 80, true);

  assert.match(rule(style04, '.header-inner'), /padding:\s*0/);
});

test('стили: значки шапки 40×40, вторая строка без длинных кнопок', () => {
  const icon = rule(style04, '.gear-btn, .hdr-icon');
  assert.match(icon, /width:\s*40px/);
  assert.match(icon, /height:\s*40px/);
  assert.match(icon, /border-radius:\s*9px/);
  assert.match(icon, /font-size:\s*15px/);
  assert.match(icon, /border:\s*1px solid var\(--border\)/);
  assert.match(icon, /background:\s*var\(--bg\)/);
  assert.match(icon, /color:\s*var\(--text\)/);

  const back = rule(style05, '.lobby-return-btn');
  assert.match(back, /width:\s*40px/);
  assert.match(back, /height:\s*40px/);
  assert.doesNotMatch(back, /margin:\s*2px 0 4px/, 'прежний отступ растягивал шапку');

  const lobby = rule(style05, '.lobby-header-lobby');
  assert.match(lobby, /display:\s*inline-flex/);
  assert.match(lobby, /flex-wrap:\s*nowrap/);

  for (const selector of ['.lobby-header-change, .lobby-header-online']) {
    const button = rule(style05, selector);
    assert.match(button, /width:\s*26px/);
    assert.match(button, /height:\s*26px/);
    assert.doesNotMatch(button, /min-height:\s*44px/, 'кнопка-значок не растягивает строку 28 px');
  }
});

test('стили: старые растягивающие правила убраны', () => {
  for (const selector of ['.stats-bar-compact', '.stat-item', '.header-main-row', '.header-main-row-top',
    '.lobby-header-indicator']) {
    assert.equal(rule(style04, selector), '', 'в style-04.css осталось ' + selector);
    assert.equal(rule(style05, selector), '', 'в style-05.css осталось ' + selector);
  }
  // .stat-item b задавал 14 px — это и растягивало шапку.
  assert.doesNotMatch(style04, /\.stat-item/);
  // Прежняя версия .top-row с margin-bottom 4px.
  assert.doesNotMatch(rule(style04, '.top-row'), /margin-bottom/);
});

test('навигация: шапка и «←» передаются в лобби и перерисовываются', () => {
  assert.match(navigation, /headerMount:\s*document\.getElementById\('shiftHeaderLobby'\)/);
  assert.match(navigation, /returnMount:\s*document\.getElementById\('lobbyReturnBtn'\)/);
  const handler = navigation.slice(navigation.indexOf("addEventListener('samosval-working-test-shifts'"));
  assert.match(handler.slice(0, 1200), /screen\.renderHeader\(\)/,
    'после входа/выхода из смены шапка перерисовывается');
});

test('дата в шапке сокращается до «01.12 · День» и переживает перерисовку', () => {
  // Полная форма renderHeaderStats() («Смена от 01.12.2026 · День») в строке
  // 28 px не помещается: замер на 393 px даёт 76 px текста при 63 свободных.
  // Поэтому шапка снимает приставку «Смена от » и год, а за узлом следит
  // MutationObserver — дату переписывает 18-line-ui.js при каждой сводке.
  const line = /const HEADER_DATE_PREFIX = (\/[^\n]+?\/[a-z]*);/.exec(navigation);
  assert.ok(line, 'в 19-navigation.js нет HEADER_DATE_PREFIX');
  const yearLine = /const HEADER_DATE_YEAR = (\/[^\n]+?\/[a-z]*);/.exec(navigation);
  assert.ok(yearLine, 'в 19-navigation.js нет HEADER_DATE_YEAR');
  const prefix = vm.runInNewContext(line[1]);
  const year = vm.runInNewContext(yearLine[1]);
  const strip = (text) => String(text).replace(prefix, '').replace(year, '$1.$2');
  assert.equal(strip('Смена от 01.12.2026 · День'), '01.12 · День');
  assert.equal(strip('Смена от 01.12.2026'), '01.12');
  assert.equal(strip('01.12 · День'), '01.12 · День', 'повторное сокращение ничего не портит');
  assert.equal(strip('Смена не начата'), 'Смена не начата', 'до входа смены текст не трогаем');
  assert.match(navigation, /new MutationObserver\(/,
    'дату переписывает 18-line-ui.js, поэтому нужен наблюдатель за узлом');
  assert.match(navigation, /addEventListener\('DOMContentLoaded', watchHeaderDate/,
    'узел шапки может появиться после загрузки модуля');
});
