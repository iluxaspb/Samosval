// Юнит-тесты чистых функций службы проверки жалоб: без сети, базы и docker.
// Запуск: node --test tools/bug-diagnose.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractKeywords, parseAiAnswer, buildMatches, parseDockerEnv, moscowStamp,
  formatStep, channelLabel, formatReport, buildMarkdown,
} from './bug-diagnose.mjs';

test('слова для поиска: длиннее 4 букв, без стоп-слов, без повторов, не больше 6', () => {
  const text = 'Нажал кнопку «Погрузка», а пишет, что уже отмечено. Погрузка не прошла, ошибка ERROR';
  const words = extractKeywords(text);
  // Стоп-слова берутся ровно по списку договора; «кнопку» — другая форма и
  // остаётся в поиске (это не мешает, слово реально встречается в коде).
  assert.deepEqual(words, ['кнопку', 'погрузка', 'отмечено', 'прошла', 'ошибка', 'error']);
  assert.equal(words.includes('нажал'), false, 'стоп-слово не должно попадать в поиск');
  assert.equal(words.includes('пишет'), false);
  // Ровно 6 слов: седьмое слово уже не берём, иначе git grep начнёт тормозить.
  assert.equal(extractKeywords('одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать семнадцать').length, 6);
  // Четырёхбуквенные слова отбрасываются: ищем только значимые.
  assert.deepEqual(extractKeywords('тест кода'), []);
  assert.deepEqual(extractKeywords(''), []);
  assert.deepEqual(extractKeywords(null), []);
});

test('ответ нейросети: чистый JSON, ```json-обёртка и текст вокруг разбираются', () => {
  const expected = {verdict: 'confirmed', severity: 'high', value: 4, cause: 'Сломан выбор рейса', next_step: 'Проверить line-store'};
  const plain = JSON.stringify(expected);
  for (const raw of [
    plain,
    '```json\n' + plain + '\n```',
    'Вот ответ:\n```json\n' + plain + '\n```\nГотово.',
    'Пояснение до. ' + plain + ' пояснение после.',
  ]) {
    const answer = parseAiAnswer(raw);
    assert.equal(answer.parsed, true, raw);
    assert.equal(answer.verdict, 'confirmed');
    assert.equal(answer.severity, 'high');
    assert.equal(answer.value, 4);
    assert.equal(answer.cause, 'Сломан выбор рейса');
    assert.equal(answer.next_step, 'Проверить line-store');
  }
});

test('ответ нейросети: мусор не попадает в базу, ценность зажата в 0..5', () => {
  // Неизвестные значения заменяются безопасными по умолчанию.
  const weird = parseAiAnswer('{"verdict":"banana","severity":"apocalypse","value":9,"cause":123}');
  assert.equal(weird.parsed, true);
  assert.equal(weird.verdict, 'unclear');
  assert.equal(weird.severity, 'low');
  assert.equal(weird.value, 5, 'ценность выше 5 зажимается');
  assert.equal(weird.cause, '123');
  assert.equal(parseAiAnswer('{"value":-3}').value, 0);
  assert.equal(parseAiAnswer('{"value":2.6}').value, 3);

  // Совсем не JSON — ответ считается неполученным, но не бросает исключение.
  for (const raw of ['', 'нет ответа', '{"verdict":"confirmed"', '{"a":{"b":1}} хвост']) {
    const answer = parseAiAnswer(raw);
    assert.equal(answer.verdict, 'unclear', raw);
    assert.equal(answer.value, 0);
  }
  assert.equal(parseAiAnswer('{"verdict":"confirmed"').parsed, false);
  // Вложенный объект в строке не должен ломать поиск конца JSON.
  assert.equal(parseAiAnswer('{"cause":"текст {со скобками}","value":1}').value, 1);
});

test('категория разбирается строго: неизвестное значение — «не определена»', () => {
  // Решение владельца 02.12.2026: категорию ставит нейросеть. Мусор от модели
  // не должен попадать в базу — иначе жалоба молча стала бы «багом».
  assert.equal(parseAiAnswer('{"category":"bug"}').category, 'bug');
  assert.equal(parseAiAnswer('{"category":"suggestion"}').category, 'suggestion');
  assert.equal(parseAiAnswer('{"category":"critical"}').category, 'critical');
  assert.equal(parseAiAnswer('{"category":"БАГ"}').category, null);
  assert.equal(parseAiAnswer('{"category":"feature"}').category, null);
  assert.equal(parseAiAnswer('{"verdict":"confirmed"}').category, null);
  assert.equal(parseAiAnswer('').category, null);
});

test('сборка: короткий номер жалобы совпадает с полным номером манифеста', () => {
  assert.equal(buildMatches('de3f3c40', 'de3f3c40aaaa1111'), true);
  assert.equal(buildMatches('DE3F3C40', 'de3f3c40aaaa1111'), true);
  assert.equal(buildMatches('de3f3c40aaaa1111', 'de3f3c40'), true);
  assert.equal(buildMatches('de3f3c40', 'de3f3c41'), false);
  // Меньше 8 знаков — не сравнение, а угадывание.
  assert.equal(buildMatches('de3f', 'de3f3c40'), false);
  assert.equal(buildMatches('', 'de3f3c40'), false);
  assert.equal(buildMatches(null, undefined), false);
});

test('окружение контейнера разбирается в объект, значения с «=» сохраняются', () => {
  const env = parseDockerEnv(['PGHOST=samosval-postgres-ubuntu', 'POSTGRES_PASSWORD=a=b=c', 'PORT=8080', 'мусор', '=пусто']);
  assert.equal(env.PGHOST, 'samosval-postgres-ubuntu');
  assert.equal(env.POSTGRES_PASSWORD, 'a=b=c');
  assert.equal(env.PORT, '8080');
  assert.equal(env[''], undefined);
  assert.deepEqual(parseDockerEnv(null), {});
});

test('время по Москве: перевод из UTC и полночь', () => {
  assert.equal(moscowStamp('2026-12-01T17:15:00Z'), '01.12 20:15');
  assert.equal(moscowStamp('2026-12-01T21:05:00Z'), '02.12 00:05');
  assert.equal(moscowStamp('мусор'), '—');
});

test('строка шага: ✓ прошло, ✗ не прошло, · не проверялось', () => {
  assert.equal(formatStep({stage: 'версия', ok: true, detail: 'совпадает'}), '✓ версия: совпадает');
  assert.equal(formatStep({stage: 'тест', ok: false, detail: 'упал'}), '✗ тест: упал');
  assert.equal(formatStep({stage: 'тест', ok: null, detail: 'тестов нет'}), '· тест: тестов нет');
  assert.equal(formatStep({}), '· шаг: ');
});

test('заголовок выпуска: тест/прод, версия и первые 8 знаков сборки', () => {
  assert.equal(channelLabel({version: '1.17.9', build: 'de3f3c40aaaa1111', channel: 'working-test'}), 'тест 1.17.9 (de3f3c40)');
  assert.equal(channelLabel({tech: {version: '2.0.0', build: 'abcd1234', channel: 'production'}}), 'прод 2.0.0 (abcd1234)');
  assert.equal(channelLabel({}), 'тест —');
});

const sample = (over = {}) => ({
  number: 12, created_at: '2026-12-01T17:15:00Z', screen: 'line', screen_title: 'Линия',
  version: '1.17.9', build: 'de3f3c40aaaa1111', channel: 'working-test',
  author_name: 'Иван', author_role: 'master', referrer_name: 'Пётр', uid: 'u1',
  message: 'Нажал «Погрузку» — пишет, что уже отмечено', expected: 'Рейс должен сохраниться',
  status: 'checked', value_score: 4, reward_coins: 0,
  steps: [{stage: 'версия', detail: 'версия совпадает', ok: true}, {stage: 'код', detail: 'в коде найдено: core/18-line-ui.js', ok: true}],
  diagnosis: {verdict: 'confirmed', severity: 'high', value: 4, cause: 'Двойная отправка', next_step: 'Проверить очередь'},
  ...over,
});

test('запись жалобы собрана по разделу 7 договора', () => {
  const text = formatReport(sample());
  const lines = text.split('\n');
  assert.equal(lines[0], '## №12 · 01.12 20:15 · Линия · тест 1.17.9 (de3f3c40)');
  assert.equal(lines[1], 'Автор: Иван (master) · привёл: Пётр · статус: проверено');
  assert.equal(lines[2], '«Нажал «Погрузку» — пишет, что уже отмечено»');
  assert.match(lines[3], /^Проверка: версия совпадает; в коде найдено/);
  assert.equal(lines[4], 'Вердикт: подтверждается · важность высокая · оценка 4');
  assert.equal(lines[5], 'Причина: Двойная отправка Следующий шаг: Проверить очередь');

  // Категория показывается в строке статуса (решение владельца 02.12.2026).
  assert.match(formatReport(sample({category: 'critical'})),
    /статус: проверено · категория: критическая ошибка/);
  assert.doesNotMatch(formatReport(sample({category: 'unknown'})), /категория/, 'неизвестной категории в файле нет');

  // Пустые/битые поля не ломают запись.
  const bare = formatReport({number: 1, created_at: '2026-12-01T17:15:00Z', message: 'x', status: 'new'});
  assert.match(bare, /^## №1 · 01\.12 20:15 · экран · тест —$/m);
  assert.match(bare, /статус: новая/);
  assert.equal(bare.includes('Вердикт'), false);
});

test('файл жалоб: разделы пути жалобы, новые сверху, счётчики и топ авторов', () => {
  const reports = [
    sample({number: 4, created_at: '2026-12-01T18:30:00Z', status: 'working', diagnosis: null, value_score: null, steps: [], author_name: 'Пётр', uid: 'u2', category: 'bug'}),
    sample({number: 3, created_at: '2026-12-01T18:00:00Z', status: 'new', diagnosis: null, value_score: null, steps: [], author_name: 'Пётр', uid: 'u2', category: 'bug'}),
    sample({number: 2, created_at: '2026-12-01T17:00:00Z', status: 'fixed', uid: 'u1', category: 'suggestion'}),
    sample({number: 1, created_at: '2026-12-01T16:00:00Z', status: 'rejected', uid: 'u3', author_name: 'Сидор', category: 'critical'}),
  ];
  const md = buildMarkdown({reports, worker: {last_run_at: '2026-12-01T17:55:00Z'}, now: new Date('2026-12-01T18:00:00Z')});
  const order = ['# Сводка', '# Ждут проверки', '# В работе', '# Проверено', '# Ждут решения владельца', '# Выпущено', '# В архиве']
    .map((h) => md.indexOf(h));
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'разделы идут по порядку пути');
  assert.ok(order.every((i) => i > 0));

  assert.match(md, /новые: 1 · проверяются: 0 · проверено: 0 · на анализе: 0 · в работе: 1 · ждут решения: 0 · выпущено: 0 · в архиве: 2/);
  // Разбивка по категориям в сводке (решение владельца 02.12.2026).
  assert.match(md, /категории: баги 2 · предложения 1 · критично 1 · не определено 0/);
  // Монет нет (решение владельца 02.12.2026).
  assert.doesNotMatch(md, /монет/i);
  assert.match(md, /служба проверки: работает/);
  assert.deepEqual([...md.matchAll(/^## №(\d+)/gm)].map((m) => Number(m[1])), [3, 4, 2, 1]);
  // Старые «исправлено» и «отклонено» живут в архиве и не теряются.
  const archive = md.slice(order[6]);
  assert.match(archive, /№2/);
  assert.match(archive, /№1/);
  assert.match(archive, /статус: в архиве/);
  assert.match(md, /кто находит: .*Пётр/);
});

// Решение владельца 02.12.2026: в записи видно, что подготовлено и что решил
// владелец — иначе файл не отвечает на вопрос «почему это выпущено».
test('запись жалобы показывает подготовленное и решение владельца', () => {
  const text = formatReport(sample({
    status: 'released',
    candidate: {summary: 'Перенёс ветку member-rights выше чтения тела', version: '1.17.13', build: 'abcdef1234567890'},
    decision: {type: 'bug.release', byName: 'Илья Игоревич', note: 'выпускаем'},
  }));
  assert.match(text, /Подготовлено: Перенёс ветку member-rights/);
  assert.match(text, /Версия 1\.17\.13 · сборка abcdef12/);
  assert.match(text, /Решение владельца: выпуск разрешён · Илья Игоревич · выпускаем/);
  assert.match(text, /статус: выпущено/);
});

test('файл жалоб: пустая база и молчащая служба', () => {
  const md = buildMarkdown({reports: [], worker: null, now: new Date('2026-12-01T18:00:00Z')});
  assert.match(md, /всего жалоб: 0/);
  assert.match(md, /служба проверки ещё не запускалась/);
  assert.equal((md.match(/_пока пусто_/g) || []).length, 6);
  const stale = buildMarkdown({reports: [], worker: {last_run_at: '2026-12-01T17:00:00Z'}, now: new Date('2026-12-01T18:00:00Z')});
  assert.match(stale, /служба проверки: молчит с 01\.12 20:00/);
});
