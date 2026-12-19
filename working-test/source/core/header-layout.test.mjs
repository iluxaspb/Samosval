// Шапка приложения: три плотные строки по 28 px (решение владельца
// 01.12.2026): настройки и монеты слева, связь и человек справа; дата и
// действия по смене; адрес объекта и цифры линии. Прежняя шапка занимала
// 203 px и съедала полстраницы 393×852.
//
// Здесь проверяется связка разметки, стилей и модулей, а не отрисовка
// отдельных элементов (её держит 50-lobby-header-compact.test.mjs):
//   * в shell.html три строки шапки и нужные идентификаторы;
//   * стили задают высоты 28 px и не тянут старые растягивающие правила;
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

test('разметка шапки: строка состояния внизу, первая строка и строка линии выше', () => {
  const header = headerBlock();
  assert.ok(header, 'шапка найдена');
  // Нулевая строка состояния: версия закреплена, сообщение едет бегущей строкой.
  assert.match(header, /class="hdr-status-row" id="hdrStatusRow"/);
  assert.match(header, /id="hdrStatusRow"[\s\S]*?id="hdrVersionLabel"/);
  assert.match(header, /id="hdrStatusRow"[\s\S]*?id="hdrStatusText"/);
  // Текст едет внутри обрезки: он не наезжает на номер версии.
  assert.match(header, /class="hdr-status-track"/);
  assert.match(header, /class="hdr-status-move" id="hdrStatusMove"/);
  assert.doesNotMatch(header, /sessionSyncNotice/, 'прежней жёлтой полосы нет');
  assert.match(header, /class="top-row"/);
  assert.doesNotMatch(header, /class="hdr-actions-row"/, 'прежней второй строки нет');
  assert.match(header, /class="hdr-line-row"/);
  assert.match(header, /id="headerObject"/);
  assert.match(header, /id="userBadgeLabel"/);
  assert.match(header, /id="shiftDate"/);
  assert.match(header, /id="shiftKind"/);
  assert.match(header, /id="activeLineCount"/);
  assert.match(header, /id="totalTrips"/);
  assert.match(header, /id="totalVolume"/);
  // Номер версии в шапке — нулевая строка, а не скрытый слот.
  assert.doesNotMatch(header, /id="hdrVersionSlot"/, 'скрытого слота версии больше нет');
  // Связь и «Кто онлайн» — один значок: обводка состояния и число людей.
  assert.match(header, /id="hdrConnBtn"/);
  assert.match(header, /id="hdrConnBtn"[\s\S]*?id="syncDot"/);
  assert.match(header, /id="hdrConnBtn"[\s\S]*?id="hdrOnlineCount"/);
  assert.match(header, /id="hdrConnBtn"[\s\S]*?id="syncBadge"/);
  // Первая строка в порядке владельца: связь, человек, дальше монеты и игры
  // (их ставят игровые модули), последняя — настройки.
  assert.match(header, /class="top-row">[\s\S]{0,400}?class="hdr-conn"/);
  assert.match(header, /class="top-row">[\s\S]*?id="userBadgeLabel"[\s\S]*?class="gear-btn"/);
  // Шестерёнка настройки линии стоит сразу после адреса объекта.
  assert.match(header, /id="headerObject"[\s\S]*?class="tabel-object-gear"/);
  // Прежних растягивающих строк в разметке нет.
  assert.doesNotMatch(header, /class="stats-bar-compact"/);
  assert.doesNotMatch(header, /class="header-main-row/);
  assert.doesNotMatch(header, /class="hdr-stats-row"/);
});

test('нулевая строка: бегущая строка обрезана дорожкой и не наезжает на версию', () => {
  const formatting = readFileSync(here + '03-formatting.js', 'utf8');
  // Рисование строки вынесено в paintHeaderStatus(): в ней живут и состояние
  // связи, и сообщения обновления (решение владельца 01.12.2026).
  const body = formatting.slice(formatting.indexOf('function paintHeaderStatus()'),
                                formatting.indexOf('function updateSyncUI()'));
  // Две копии текста едут на 50% дорожки: стык незаметен, текст обрезан.
  assert.match(body, /hdrStatusMove/, 'вторая копия ставится в дорожку');
  assert.match(body, /classList\.toggle\('is-marquee'/, 'бегущая строка включается классом строки');
  assert.match(body, /dataset\.text !== text/, 'текст сравнивается без лишних перерисовок');
  assert.match(rule(style04, '.hdr-status-track'), /overflow:\s*hidden/, 'дорожка обрезает текст');
  assert.match(rule(style04, '.hdr-status-row.is-marquee .hdr-status-move'), /animation:/);
  assert.match(rule(style04, '.hdr-status-row .version-text'), /color:\s*var\(--muted\)\s*!important/,
    'номер версии серый, а не красный');
});

test('стили: нулевая строка 16 px и две строки по 28 px, шапка укладывается в 74 px', () => {
  // Строка подросла с 14 до 16 px: в ней теперь все сообщения, включая
  // «устанавливаю обновление», и шрифт должен читаться (решение владельца
  // 01.12.2026).
  const status = rule(style04, '.hdr-status-row');
  assert.match(status, /height:\s*16px/, 'нулевая строка 16 px');
  assert.match(status, /display:\s*flex/);
  assert.match(status, /overflow:\s*hidden/);
  for (const selector of ['.top-row', '.hdr-line-row']) {
    const row = rule(style04, selector);
    assert.match(row, /height:\s*28px/, selector + ' должен быть 28 px');
    assert.match(row, /display:\s*flex/, selector + ' — flex-строка');
    assert.match(row, /align-items:\s*center/);
    assert.match(row, /min-width:\s*0/);
  }
  assert.equal(rule(style04, '.hdr-actions-row'), '', 'прежней второй строки нет');
  const top = rule(style04, '.top-row');
  assert.match(top, /gap:\s*4px/);
  assert.match(top, /flex-wrap:\s*nowrap/);
  assert.match(top, /padding:\s*0 6px/);
  assert.match(top, /margin:\s*0/);

  const line = rule(style04, '.hdr-line-row');
  assert.match(line, /overflow:\s*hidden/);
  assert.match(line, /white-space:\s*nowrap/);

  // 16 + 28 + 28 = 72 px содержимого; рамки дают 74 px.
  assert.equal(16 + 28 * 2 <= 74, true);
  assert.match(rule(style04, '.header-inner'), /padding:\s*0/);
});

test('стили: порядок первой строки задан явно', () => {
  // Решение владельца 01.12.2026: связь и онлайн, имя пользователя, дальше
  // монеты, игры и настройки. Модули вставляют свои значки в разное время,
  // поэтому место в строке задаёт CSS (order), а не очерёдность вставки.
  const expected = [
    ['.top-row > .hdr-conn', '1'],
    ['.top-row > .user-badge', '2'],
    ['.top-row > .hdr-grow', '3'],
    ['.top-row > #undoRedoGroup', '4'],
    ['.top-row > #game-wallet', '5'],
    ['.top-row > #arcade-entry', '6'],
    ['.top-row > .gear-btn', '7']
  ];
  for (const [selector, order] of expected) {
    assert.match(rule(style04, selector), new RegExp('order:\\s*' + order + '\\b'),
      selector + ' должен стоять на месте ' + order);
  }
});

test('стили: значки шапки 28×28, одинаковые во всех строках', () => {
  const icon = rule(style04, '.gear-btn, .hdr-icon');
  assert.match(icon, /width:\s*28px/);
  assert.match(icon, /height:\s*28px/);
  assert.match(icon, /border-radius:\s*7px/);
  assert.match(icon, /font-size:\s*13px/);
  assert.match(icon, /border:\s*1px solid var\(--border\)/);
  assert.match(icon, /background:\s*var\(--bg\)/);
  assert.match(icon, /color:\s*var\(--text\)/);

  const back = rule(style05, '.lobby-return-btn');
  assert.match(back, /width:\s*28px/);
  assert.match(back, /height:\s*28px/);
  assert.doesNotMatch(back, /margin:\s*2px 0 4px/, 'прежний отступ растягивал шапку');

  const lobby = rule(style05, '.lobby-header-lobby');
  assert.match(lobby, /display:\s*inline-flex/);
  assert.match(lobby, /flex-wrap:\s*nowrap/);

  // Прежние значки смены и онлайна в шапке убраны (решение владельца
  // 01.12.2026): их стилей больше нет.
  assert.equal(rule(style05, '.lobby-header-change, .lobby-header-online'), '');
  // Кружок заявок живёт на объединённом значке связи.
  const badge = rule(style05, '.lobby-header-badge');
  assert.match(badge, /position:\s*absolute/);
  assert.match(badge, /border-radius:\s*999px/);
});

test('стили: старые растягивающие правила убраны', () => {
  for (const selector of ['.stats-bar-compact', '.stat-item', '.header-main-row', '.header-main-row-top',
    '.lobby-header-indicator', '.hdr-stats-row']) {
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

test('дата в шапке короткая, тип смены — значок ☀️/🌙', () => {
  const line = readFileSync(here + '18-line-ui.js', 'utf8');
  assert.match(line, /const SHIFT_TYPE_ICON = \{ day: '☀️', night: '🌙' \}/,
    'день и ночь — значки, а не слова');
  assert.match(line, /function shiftHeaderDate\(\)/, 'дата шапки собирается отдельно');
  assert.match(line, /iso\[3\] \+ '\.' \+ iso\[2\]/, 'дата без года: «01.12»');
  assert.match(line, /id="shiftKind"|getElementById\('shiftKind'\)/, 'значок типа смены ставится в узел');
  assert.doesNotMatch(navigation, /HEADER_DATE_PREFIX/, 'отдельного сокращателя текста больше нет');
});

test('версия канала совпадает во всех шести источниках', () => {
  // Пять мест из правил проекта плюс копия объявления релиза в начале
  // release-history.js: тест истории читает версию именно оттуда, и при
  // рассинхроне выпуск молча уезжал с прошлым номером (выпуск 1.17.0).
  const history = readFileSync(here + '../features/release-history.js', 'utf8');
  const release = readFileSync(here + '../features/working-test-release.js', 'utf8');
  const verify = readFileSync(new URL('../../../tools/verify-working-test.py', import.meta.url), 'utf8');
  const meta = /<meta name="working-test-version" content="([^"]+)"/.exec(shell)[1];
  assert.equal(/id="authVersionText">Версия: ([0-9.]+)</.exec(shell)[1], meta, 'экран входа');
  assert.equal(/id="hdrVersionLabel"[^>]*>([0-9.]+)</.exec(shell)[1], meta, 'шапка');
  assert.equal(/version:'([^']+)'/.exec(release)[1], meta, 'модуль релиза');
  assert.equal(/window\.WORKING_TEST_RELEASE=\{version:'([^']+)'/.exec(history)[1], meta,
    'копия релиза в release-history.js');
  assert.equal(/\{version:'([^']+)',date:/.exec(history)[1], meta, 'первая запись истории');
  assert.equal(/REQUIRED_VERSION = '([^']+)'/.exec(verify)[1], meta, 'verify-working-test.py');
});

test('значок связи круглый 28×28, шестерёнка линии — часть адреса объекта', () => {
  // Решение владельца 01.12.2026: значок связи и онлайна — круг, а не
  // квадрат; шестерёнка настройки линии стоит вплотную к адресу и того же
  // цвета, что адрес (наследует цвет, без своего фона и рамки-квадрата).
  // rule() берёт первое совпадение, а выше стоит `.top-row > .hdr-conn { order }`,
  // поэтому правило значка ищем по началу строки.
  const conn = (/\n\s{4}\.hdr-conn\s*\{([^}]*)\}/.exec(style04) || [])[1] || '';
  assert.match(conn, /border-radius:\s*50%/, 'значок связи круглый');
  assert.match(conn, /width:\s*28px/);
  assert.match(conn, /height:\s*28px/);
  const gear = rule(style04, '#mainHeader .tabel-object-gear');
  assert.match(gear, /color:\s*inherit/, 'шестерёнка того же цвета, что адрес');
  assert.match(gear, /border-radius:\s*50%/, 'круглая кнопка настройки линии');
  assert.match(gear, /background:\s*none/, 'без своей плашки');
  assert.match(gear, /width:\s*18px/, 'маленькая шестерёнка');
  // Адрес не растягивается: шестерёнка не уезжает к правому краю строки.
  assert.match(rule(style04, '.object-banner-compact #headerObject'), /flex:\s*0 1 auto/);
});

test('в шапке короткие имя и роль: «Илья И. 👑 АДМИН»', () => {
  const perms = readFileSync(here + '02-permissions.js', 'utf8');
  const subs = readFileSync(here + '04-subscriptions.js', 'utf8');
  const config = readFileSync(here + '00-config-state.js', 'utf8');
  assert.match(perms, /function shortUserName\(/, 'короткое имя считается отдельно');
  assert.match(perms, /parts\[0\] \+ ' ' \+ initial \+ '\.'/, 'фамилия сокращается до инициала');
  assert.match(subs, /shortUserName\(getUserName\(\)\)/, 'в шапке короткое имя');
  assert.match(subs, /roleInfo\.short \|\| roleInfo\.label/, 'в шапке короткая роль');
  assert.match(config, /admin:\s*\{[^}]*short:\s*'АДМИН'/, 'короткая подпись администратора');
});

test('строка состояния не нажимается: диагностика только из «Кто онлайн»', () => {
  // Решение владельца 01.12.2026: нажатие со строки состояния убрано,
  // подробности соединения открывает кнопка «Диагностика» в листе «Кто онлайн».
  const header = headerBlock();
  const status = header.slice(header.indexOf('id="hdrStatusRow"') - 200,
                              header.indexOf('id="hdrStatusText"'));
  assert.doesNotMatch(status, /onclick=/, 'нажатия на строке нет');
  assert.doesNotMatch(status, /role="button"/, 'строка не кнопка');
  assert.doesNotMatch(status, /tabindex=/, 'строка не в порядке табуляции');
  assert.doesNotMatch(header, /showSyncDiagnostics\(\)/, 'шапка не зовёт диагностику');
  assert.doesNotMatch(rule(style04, '.hdr-status-row'), /cursor:\s*pointer/, 'нет вида «нажимается»');
});

test('строка состояния стоит последней в шапке', () => {
  // Решение владельца 01.12.2026: версию и состояние связи перенесли в самый
  // низ шапки — сверху сразу идут рабочие значки.
  const header = headerBlock();
  const top = header.indexOf('class="top-row"');
  const line = header.indexOf('class="hdr-line-row"');
  const status = header.indexOf('id="hdrStatusRow"');
  assert.ok(top > 0 && line > top && status > line,
    'порядок: первая строка → строка линии → строка состояния');
  assert.match(rule(style04, '.hdr-status-row'), /border-top:/, 'разделитель сверху, а не снизу');
});

test('окно диагностики: прокрутка и «Закрыть» сверху и снизу', () => {
  // Замечание владельца 01.12.2026: данные убегали за экран, кнопки «Закрыть»
  // не было видно. Теперь тело окна прокручивается, а закрыть можно и сверху,
  // и нижней большой кнопкой.
  const formatting = readFileSync(here + '03-formatting.js', 'utf8');
  const body = formatting.slice(formatting.indexOf('function openDiagnosticsDialog('));
  assert.match(body, /wt-diag-overlay/, 'окно диагностики');
  assert.match(body, /wt-diag-body/, 'тело с текстом');
  assert.match(body, /wt-diag-x/, 'крестик сверху');
  assert.match(body, /wt-diag-close/, 'кнопка «Закрыть» снизу');
  assert.match(body, /\'Закрыть\'/, 'подпись нижней кнопки');
  // Окно открывается вместо простого уведомления appNotice.
  const show = formatting.slice(formatting.indexOf('function showSyncDiagnostics('),
                                formatting.indexOf('function openDiagnosticsDialog('));
  assert.match(show, /openDiagnosticsDialog\(lines\.join/, 'диагностика идёт в окно, а не в appNotice');
  assert.doesNotMatch(show, /appNotice\(lines\.join/, 'прежнего уведомления больше нет');
  // Панель разбора неподтверждённых изменений не накрывает диагностику:
  // решение владельца 01.12.2026 — после окна с отказом второго окна быть не
  // должно, а пустой зелёный экран «все изменения подтверждены» тем более.
  assert.doesNotMatch(show, /__wtShowUnsyncedPanel/, 'диагностика не открывает второе окно');

  const css = readFileSync(new URL('../styles/style-05.css', import.meta.url), 'utf8');
  assert.match(rule(css, '.wt-diag-body'), /overflow-y:\s*auto/, 'тело прокручивается');
  assert.match(rule(css, '.wt-diag-body'), /-webkit-overflow-scrolling:\s*touch/, 'прокрутка пальцем');
  assert.match(rule(css, '.wt-diag-card'), /max-height:\s*88vh/, 'окно не выше экрана');
  assert.match(rule(css, '.wt-diag-foot'), /flex:\s*0 0 auto/, 'нижняя кнопка всегда на месте');
  assert.match(rule(css, '.online-diag'), /font-size:\s*11px/, '«Диагностика» в шапке листа — маленькая');
});

test('сообщение об обновлении живёт в третьей строке шапки, а не под ней', () => {
  // Замечание владельца 01.12.2026: «устанавливаю обновление» появлялась
  // отдельной полосой под третьей строкой и сдвигала экран. Теперь все
  // сообщения — в самой строке, через window.__wtHeaderNotice.
  const formatting = readFileSync(here + '03-formatting.js', 'utf8');
  assert.match(formatting, /window\.__wtHeaderNotice\s*=\s*\{/, 'строка принимает сообщения от других модулей');
  const api = formatting.slice(formatting.indexOf('window.__wtHeaderNotice'));
  assert.match(api, /set\(key, text\)/, 'есть set(key, text)');
  assert.match(api, /clear\(key\)/, 'есть clear(key)');
  const paint = formatting.slice(formatting.indexOf('function paintHeaderStatus()'),
                                 formatting.indexOf('function updateSyncUI()'));
  assert.match(paint, /headerNoticeText\(\)/, 'сообщение перекрывает состояние связи');
  assert.match(paint, /marquee = text\.length > 40/, 'длинные сообщения едут, короткие стоят');
  assert.match(paint, /if \(marquee\) \{/, 'вторая копия ставится только в бегущую строку');

  // Обе копии pwa.js: исходник канала и опубликованная копия сборки.
  for (const path of ['../src/pwa.js', '../../../working-test/src/pwa.js']) {
    const pwa = readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.doesNotMatch(pwa, /#mainHeader'\)\?\.after\(statusLine\)/,
      path + ': полоса под шапкой больше не вставляется в документ');
    assert.match(pwa, /__wtHeaderNotice/, path + ': текст обновления уходит в третью строку');
  }
});

// Специфичность селектора (id — 100, класс/атрибут/псевдокласс — 10).
// Нужна, чтобы доказать: сброс номера версии в style-04.css перебивает
// `.version-text` из модуля истории, который вставляется позже в <head>.
function specificity(selector) {
  const ids = (selector.match(/#/g) || []).length;
  const classes = (selector.match(/\./g) || []).length +
    (selector.match(/\[[^\]]*\]/g) || []).length +
    (selector.match(/:(?!:)[a-z-]+/g) || []).length;
  return ids * 100 + classes * 10;
}

test('номер версии — подпись, а не системная кнопка: нет рамки и плашки до загрузки истории', () => {
  // Регрессия аудита 106. Модуль истории приходит по первому нажатию на номер
  // (и только при праве на историю), а сброс `border:0; background:none` жил
  // только в нём. До загрузки браузер рисовал у <button> нативную рамку
  // 2px outset и серую плашку — и на экране входа, и в шапке.
  const rules = [
    ['.hdr-status-row .version-text', rule(style04, '.hdr-status-row .version-text')],
    ['#authVersionText', rule(style04, '#authVersionText')]
  ];
  for (const [selector, css] of rules) {
    assert.ok(css, selector + ': правило есть в style-04.css');
    assert.match(css, /-webkit-appearance:\s*none/, selector + ': без системного вида кнопки');
    assert.match(css, /appearance:\s*none/, selector + ': без системного вида кнопки');
    assert.match(css, /border:\s*0/, selector + ': без рамки браузера');
    assert.match(css, /background:\s*none/, selector + ': без серой плашки');
    assert.match(css, /box-shadow:\s*none/, selector + ': без тени кнопки');
    // Модуль истории вставляет padding 1px 0 и min-height 18px: наш сброс
    // обязан их перебивать, иначе после загрузки кнопка снова станет выше.
    assert.ok(specificity(selector) > specificity('.version-text'),
      selector + ': перебивает .version-text из модуля истории');
  }
});

test('номер версии: одна высота до и после загрузки истории, строка шапки не растёт', () => {
  // Рамка 2px + строка 16px давали 20px кнопки в строке 16px: рамку срезало по
  // 1,5px сверху и 2,5px снизу. Теперь кнопка ровно в строку — до и после
  // загрузки истории, при той же высоте шапки (решение владельца 01.12.2026).
  const row = rule(style04, '.hdr-status-row');
  const header = rule(style04, '.hdr-status-row .version-text');
  const auth = rule(style04, '#authVersionText');
  assert.match(row, /height:\s*16px/, 'нулевая строка остаётся 16px');
  assert.match(row, /overflow:\s*hidden/);
  for (const [name, css] of [['шапка', header], ['вход', auth]]) {
    assert.match(css, /height:\s*16px/, name + ': кнопка ровно в строку 16px');
    assert.match(css, /box-sizing:\s*border-box/, name + ': рамка не добавляет высоту');
    assert.match(css, /padding:\s*0/, name + ': без внутренних отступов кнопки');
    assert.match(css, /min-height:\s*0/, name + ': min-height 18px модуля снят');
  }
  // Стиль номера не меняем: шрифт, отступ и вид на входе прежние.
  assert.match(header, /font-size:\s*10\.5px/, 'шрифт в шапке прежний');
  assert.match(header, /line-height:\s*16px/, 'строка номера по центру 16px');
  assert.match(auth, /font-size:\s*12px/, 'шрифт на входе прежний');
  assert.match(auth, /margin-bottom:\s*10px/, 'отступ под номером на входе прежний');
  // Права и работоспособность не трогаем: номер остаётся нажимаемым.
  // Общий rule() берёт первое совпадение, а выше стоит `.hdr-status-row
  // .version-text`, поэтому базовое правило ищем по началу строки.
  const base = (/\n\s{4}\.version-text\s*\{([^}]*)\}/.exec(style04) || [])[1] || '';
  assert.match(base, /cursor:\s*pointer/, 'номер остаётся нажимаемым');
  assert.doesNotMatch(style04, /\.version-text[^{]*\{[^}]*pointer-events:\s*none/,
    'номер не выключается из нажатий');
});
