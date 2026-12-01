// Бейдж пользователя в шапке: администратору — окно аккаунта, остальным — выход.
//
// Тест читает фактические исходники сборки: обработчик бейджа в
// core/05-authentication.js, саму оболочку shell.html и модуль отладочной
// смены аккаунта. Проверяется, что простая роль не получает отладочный вход,
// а администратор не теряет обычный выход.
//
// Запуск: node --test working-test/source/core/account-badge.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('./', import.meta.url));
const auth = readFileSync(here + '05-authentication.js', 'utf8');
const shell = readFileSync(here + '../shell.html', 'utf8');
const debug = readFileSync(here + '../features/debug-accounts.js', 'utf8');

test('бейдж в шапке вызывает обработчик, а не выход напрямую', () => {
  const badge = shell.match(/id="userBadgeLabel"[^>]*onclick="([^"]+)"/);
  assert.ok(badge, 'бейдж есть в оболочке');
  assert.equal(badge[1], 'handleUserBadgeClick()', 'нажатие идёт через общий обработчик');
  assert.equal((shell.match(/onclick="handleLogout\(\)"/g) || []).length >= 1, true, 'обычный выход остался на экранах доступа');
});

test('бейдж открывает меню аккаунта, а не выходит сразу', () => {
  const start = auth.indexOf('function handleUserBadgeClick()');
  assert.ok(start >= 0, 'обработчик бейджа объявлен');
  const body = auth.slice(start, auth.indexOf('\n  }', start));
  assert.match(body, /wtOpenAccountMenu\(\)/, 'нажатие открывает окно аккаунта');
  assert.doesNotMatch(body, /handleLogout\(\)/, 'прямого выхода из бейджа больше нет');
});

test('меню аккаунта содержит нужные действия и условия', () => {
  const start = auth.indexOf('function wtOpenAccountMenu()');
  assert.ok(start >= 0, 'окно аккаунта объявлено');
  const menu = auth.slice(start);
  assert.match(menu, /'Выйти с линии'/, 'выход с линии есть');
  assert.match(menu, /'Выйти из аккаунта'/, 'выход из аккаунта есть');
  // Решение владельца 01.12.2026: история версий переехала в номер версии
  // нулевой строки, в меню её нет.
  assert.doesNotMatch(menu, /'История версий'/, 'истории версий в меню нет');
  assert.match(menu, /'Мой рейтинг и таблица команды'/, 'свой рейтинг и таблица команды');
  assert.match(menu, /'Лавка дорожника'/, 'магазин тем');
  assert.match(menu, /'Достижения и движение монет'/, 'достижения и движение монет');
  assert.match(menu, /'Сменить смену'/, 'смена смены переехала в меню');
  assert.match(menu, /'Выйти в лобби'/, 'выход в лобби переехал в меню');
  assert.match(menu, /canLeaveShift\(\)/, 'пункт «Выйти с линии» показывается по правам');
  assert.match(menu, /canAdmin\(\)/, 'смена аккаунта — только администратору');
  assert.match(menu, /openDebugAccounts\(\)/, 'отладочная смена аккаунта осталась');
  assert.match(auth, /last-shift-member/, 'отказ единственного участника объясняется словами');
});

test('меню аккаунта показывает профиль: имя, роль, монеты, ранг и прогресс', () => {
  const start = auth.indexOf('function wtOpenAccountMenu()');
  const menu = auth.slice(start);
  assert.match(menu, /wtAccountCoins\(\)/, 'игровые данные читаются из экономики');
  assert.match(menu, /WT_ROLE_NAMES\[role\]/, 'роль подписана по-русски');
  assert.match(menu, /wt-acct-bar/, 'полоса прогресса до следующего ранга');
  assert.match(menu, /wt-acct-wallet/, 'монеты в профиле');
  assert.match(menu, /wt-acct-place/, 'место в таблице смены');
  assert.match(auth, /function wtTimeOnLine\(/, 'время на линии считается отдельно');
  assert.match(menu, /wtTimeOnLine\(shift\)/, 'время на линии стоит в подписи роли');
});

test('меню аккаунта открывается из лобби по нажатию на свою карточку', () => {
  const lobby = readFileSync(here + '50-lobby.js', 'utf8');
  assert.match(lobby, /hello\.addEventListener\('click', openAccount\)/, 'карточка приветствия открывает меню');
  assert.match(lobby, /handleUserBadgeClick\(\)/, 'используется то же меню, что и в шапке');
});

test('«Выйти с линии» использует тот же путь выхода из смены', () => {
  assert.match(auth, /lobby\.leaveActiveShift\(shift\)/, 'выход идёт через экран лобби');
  const lobby = readFileSync(here + '50-lobby.js', 'utf8');
  assert.match(lobby, /leaveActiveShift: leaveActiveShift,/, 'лобби отдаёт выход наружу');
  assert.match(lobby, /canLeaveShift: function/, 'лобби решает, кому выход разрешён');
});

test('выход и отладочная смена используют одно завершение сессии', () => {
  assert.match(auth, /async function wtEndSessionQuietly\(\)/, 'завершение сессии вынесено отдельно');
  const logout = auth.slice(auth.indexOf('async function handleLogout('));
  // Выход может прийти с уже заданным вопросом (кнопка «Выйти» в лобби), но
  // завершение сессии остаётся одним и тем же вызовом.
  assert.match(logout.slice(0, 500), /await wtEndSessionQuietly\(\);/, 'обычный выход использует тот же код');
  assert.match(debug, /wtEndSessionQuietly|previousRefreshToken/, 'смена аккаунта гасит прежнюю сессию');
});

test('окно аккаунта есть в оболочке и содержит оба действия', () => {
  assert.match(shell, /id="accountModal"/, 'окно аккаунта объявлено');
  assert.match(shell, /id="accountModal"[\s\S]*?handleLogout\(\)/, 'в окне есть обычный выход');
  assert.match(shell, /id="debugAccountsList"/, 'в окне есть список ролей');
  assert.match(shell, /id="debugAccountPassword"/, 'в окне есть поле пароля тестовых учёток');
  assert.match(shell, /id="debugAccountSavePassword"/, 'в окне есть галочка сохранения пароля');
  assert.match(shell, /id="debugAccountForget"/, 'в окне есть кнопка «Забыть пароль»');
});

test('модуль отладочной смены подключён к сборке', () => {
  const modules = JSON.parse(readFileSync(here + '../../modules.json', 'utf8'));
  const entry = modules.modules.find(m => m.name === 'debug-accounts');
  assert.ok(entry, 'модуль зарегистрирован в modules.json');
  assert.deepEqual(entry.sources, ['features/debug-accounts.js']);
  assert.match(shell, /<!-- TEST-MODULE:debug-accounts -->/, 'место подключения есть в оболочке');
});

test('бейдж — кнопка: на него приходит вибрация интерфейса, как на все кнопки', () => {
  // Замечание владельца 01.12.2026: нажатие на имя пользователя шло без
  // вибрации, потому что это был обычный div. Модуль вибрации
  // (features/global-interface-haptics.js) вешает импульс только на
  // button/[role=button] и подобные элементы, поэтому бейдж обязан быть
  // кнопкой — заодно он стал доступен с клавиатуры.
  const badge = shell.match(/<div class="user-badge"[^>]*id="userBadgeLabel"[^>]*>/);
  assert.ok(badge, 'бейдж в шапке на месте');
  const tag = badge[0];
  assert.match(tag, /role="button"/, 'бейдж помечен как кнопка');
  assert.match(tag, /tabindex="0"/, 'бейдж в порядке табуляции');
  assert.match(tag, /onkeydown=/, 'Enter и пробел открывают меню аккаунта');
  const haptics = readFileSync(here + '../features/global-interface-haptics.js', 'utf8');
  const controls = haptics.match(/const controls='([^']+)'/);
  assert.ok(controls, 'селектор элементов с вибрацией объявлен');
  assert.ok(controls[1].includes('[role="button"]'), 'role=button входит в элементы с вибрацией');
});

