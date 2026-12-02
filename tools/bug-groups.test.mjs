import assert from 'node:assert/strict';
import test from 'node:test';

import {
  normalizeText, textSimilarity, isNearDuplicate, severityCompatible,
  filesOverlap, groupCandidate, parseGroupAnswer, groupPrompt,
  groupVerdictPrompt, parseGroupVerdict, verdictNeedsRefresh,
} from './bug-groups.mjs';

// Жалоба в том виде, в каком её видит склейка: экран, категория, важность,
// текст и найденные места в коде.
const report = (over = {}) => ({
  screen: 'line',
  category: 'bug',
  severity: 'medium',
  message: 'при закрытии смены не сохраняется табель рейсов на линии',
  expected: '',
  diagnosis: {verdict: 'confirmed', cause: '', files: []},
  ...over,
});

test('normalizeText: нижний регистр, ё→е, знаки препинания, лишние пробелы', () => {
  assert.equal(normalizeText('Кнопка НЕ Работает!'), 'кнопка не работает');
  assert.equal(normalizeText('Ёжик, ёлка и мёд'), 'ежик елка и мед');
  assert.equal(normalizeText('Смена: 12.5% — встала?'), 'смена 12 5 встала');
  assert.equal(normalizeText('  а   б  '), 'а б');
  assert.equal(normalizeText(''), '');
  assert.equal(normalizeText(null), '');
});

test('textSimilarity: одинаковый текст — 1, разный — 0', () => {
  assert.equal(textSimilarity('кнопка сохранить не работает', 'кнопка сохранить не работает'), 1);
  assert.equal(textSimilarity('кнопка сохранить не работает', 'цвет текста слишком бледный'), 0);
});

test('textSimilarity: пересказ своими словами заметно ниже порога 0.85', () => {
  const a = 'не сохраняется смена при закрытии';
  const b = 'смена не сохранилась, когда закрываю';
  const value = textSimilarity(a, b);
  assert.ok(value > 0 && value < 0.85, `сходство пересказа ${value}`);
});

// Слова короче трёх букв не участвуют: иначе «и», «не», «я» делали бы
// любые две жалобы похожими.
test('textSimilarity: пустые наборы слов дают 0', () => {
  assert.equal(textSimilarity('', ''), 0);
  assert.equal(textSimilarity('и я он', 'и я он'), 0);
});

test('isNearDuplicate: почти дословный текст — дубль, даже с разных экранов', () => {
  const a = report();
  const b = report({message: 'при закрытии смены не сохраняется табель рейсов на линии водителя!'});
  assert.equal(isNearDuplicate(a, b), true);
  // Экран больше не барьер (решение владельца 02.12.2026): текст дословный —
  // значит дубль, с какой бы вкладки его ни отправили.
  assert.equal(isNearDuplicate(a, report({screen: 'tabel'})), true);
});

test('isNearDuplicate: пересказ той же проблемы — не дубль', () => {
  const a = report();
  const b = report({message: 'смена не сохранилась, когда закрываю'});
  assert.equal(isNearDuplicate(a, b), false);
});

test('isNearDuplicate: без категории сравнивать нечего', () => {
  const a = report();
  assert.equal(isNearDuplicate(a, report({category: 'suggestion'})), false);
  assert.equal(isNearDuplicate(report({category: null}), a), false);
});

test('severityCompatible: критическое не склеивается с мелочью', () => {
  assert.equal(severityCompatible(report({category: 'critical'}), report({category: 'bug'})), false);
  assert.equal(severityCompatible(report({category: 'critical'}), report({category: 'critical'})), true);
  assert.equal(severityCompatible(report({severity: 'high'}), report({severity: 'medium'})), false);
  assert.equal(severityCompatible(report({severity: 'high'}), report({severity: 'high'})), true);
});

test('severityCompatible: предложение не склеивается с багом', () => {
  assert.equal(severityCompatible(report({category: 'suggestion'}), report({category: 'bug'})), false);
  assert.equal(severityCompatible(report({category: 'bug'}), report({category: 'suggestion'})), false);
  assert.equal(severityCompatible(report(), report()), true);
});

test('filesOverlap: общий файл — да, разные и пустые — нет', () => {
  const a = report({diagnosis: {files: ['working-test/source/a.js', 'server/src/b.mjs']}});
  assert.equal(filesOverlap(a, report({diagnosis: {files: ['server/src/b.mjs']}})), true);
  assert.equal(filesOverlap(a, report({diagnosis: {files: ['working-test/source/c.js']}})), false);
  assert.equal(filesOverlap(a, report({diagnosis: {files: []}})), false);
  assert.equal(filesOverlap(report({diagnosis: {}}), a), false);
  assert.equal(filesOverlap(report({diagnosis: null}), report({diagnosis: null})), false);
});

test('groupCandidate: разные экраны сами по себе не мешают — решает элемент и суть', () => {
  // Тот же элемент карты, разные экраны и разные тексты: одна задача.
  const a = report({screen: 'line', diagnosis: {verdict: 'likely', cause: 'счётчик считает сессии', files: [], understanding: {element: 'presence-online-counter', essence: 'счётчик считает сессии, а не людей', confidence: 0.8}}});
  const b = report({screen: 'archive', message: 'в шапке два человека вместо одного', diagnosis: {verdict: 'likely', cause: 'двойные сессии присутствия', files: [], understanding: {element: 'presence-online-counter', essence: 'счётчик показывает двух вместо одного', confidence: 0.7}}});
  const result = groupCandidate(a, b, {elementName: (id) => id === 'presence-online-counter' ? 'Счётчик «Люди онлайн»' : ''});
  assert.equal(result.ok, true);
  assert.match(result.why, /тот же элемент/);
  assert.match(result.why, /Люди онлайн/);
});

test('groupCandidate: разные экраны, но общая суть — вместе', () => {
  const a = report({screen: 'line', diagnosis: {verdict: 'likely', cause: 'счётчик онлайн считает presence-сессии, а не уникальных людей', files: []}});
  const b = report({screen: 'report', message: 'онлайн показывает двух, хотя я один', diagnosis: {verdict: 'likely', cause: 'счётчик онлайн считает сессии вместо уникальных людей', files: []}});
  const result = groupCandidate(a, b);
  assert.equal(result.ok, true);
  assert.match(result.why, /суть/);
});

test('groupCandidate: разная важность — отказ', () => {
  const result = groupCandidate(report(), report({category: 'suggestion', message: 'совсем другой текст'}));
  assert.equal(result.ok, false);
  assert.match(result.why, /важность/);
});

test('groupCandidate: критичное не склеивается с мелочью даже по элементу', () => {
  const element = {verdict: 'confirmed', cause: '', files: [], understanding: {element: 'presence-online-counter', essence: 'одно и то же', confidence: 0.9}};
  const a = report({category: 'critical', severity: 'high', diagnosis: element});
  const b = report({category: 'bug', severity: 'low', diagnosis: element});
  assert.equal(groupCandidate(a, b).ok, false);
});

test('groupCandidate: почти дословный текст — вместе', () => {
  const result = groupCandidate(report(), report({message: 'при закрытии смены не сохраняется табель рейсов на линии водителя'}));
  assert.equal(result.ok, true);
  assert.match(result.why, /дословн/);
});

test('groupCandidate: общее место в коде — вместе', () => {
  const a = report({diagnosis: {files: ['working-test/source/line.js']}});
  const b = report({message: 'стрелка периода не двигается', diagnosis: {files: ['working-test/source/line.js']}});
  const result = groupCandidate(a, b);
  assert.equal(result.ok, true);
  assert.match(result.why, /код/);
});

test('groupCandidate: разные элементы и разные причины — отказ', () => {
  const a = report({diagnosis: {cause: 'счётчик онлайн считает сессии вместо людей', files: [], understanding: {element: 'presence-online-counter', essence: 'счётчик онлайн считает сессии вместо людей'}}});
  const b = report({message: 'цвет текста слишком бледный', diagnosis: {cause: 'тема оформления подобрана с низким контрастом', files: [], understanding: {element: 'header-connection', essence: 'бледный цвет текста в тёмной теме'}}});
  const result = groupCandidate(a, b);
  assert.equal(result.ok, false);
  assert.match(result.why, /признаков/);
});

test('parseGroupAnswer: нормальный ответ модели', () => {
  const answer = parseGroupAnswer('{"same":true,"why":"одно и то же место в коде"}');
  assert.deepEqual(answer, {same: true, why: 'одно и то же место в коде'});
});

test('parseGroupAnswer: JSON в ```json-блоке и в тексте разбирается', () => {
  assert.equal(parseGroupAnswer('```json\n{"same":true,"why":"общая причина"}\n```').same, true);
  assert.equal(parseGroupAnswer('Думаю, ответ такой: {"same":true,"why":"общая причина"} — готово').same, true);
});

test('parseGroupAnswer: мусор и пустая строка — «ответ не разобрался»', () => {
  for (const raw of ['мусор', '', null, undefined, '{битый json']) {
    const answer = parseGroupAnswer(raw);
    assert.equal(answer.same, false);
    assert.equal(answer.why, 'ответ не разобрался');
  }
});

test('parseGroupAnswer: ответ без same или с не-boolean same — не склеивает', () => {
  assert.equal(parseGroupAnswer('{"why":"x"}').same, false);
  assert.equal(parseGroupAnswer('{"same":"да","why":"x"}').same, false);
  assert.equal(parseGroupAnswer('{"same":1,"why":"x"}').same, false);
});

test('parseGroupAnswer: why обрезается до 200 символов', () => {
  const answer = parseGroupAnswer(JSON.stringify({same: true, why: 'а'.repeat(500)}));
  assert.equal(answer.why.length, 200);
});

test('groupPrompt: два сообщения, оба текста жалоб и требование JSON', () => {
  const messages = groupPrompt(report({message: 'текст первой жалобы'}), report({message: 'текст второй жалобы'}));
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /Ты помощник по разбору жалоб/);
  assert.match(messages[0].content, /JSON-объект/);
  assert.equal(messages[1].role, 'user');
  assert.match(messages[1].content, /текст первой жалобы/);
  assert.match(messages[1].content, /текст второй жалобы/);
  assert.match(messages[1].content, /"same"/);
  assert.match(messages[1].content, /Линия/);
});

// ───────────────────── один общий вердикт на группу ─────────────────────
// Решение владельца 02.12.2026: вывод по группе выносится один раз по всем
// текстам вместе. Разбор ответа терпимый, как у «одна ли это задача»: мусор не
// должен попадать в базу и не должен менять прежний вердикт.

test('parseGroupVerdict: нормальный ответ модели', () => {
  const answer = parseGroupVerdict(JSON.stringify({
    category: 'bug', severity: 'high', cause: 'смена не сохраняется',
    next_step: 'проверить сохранение', summary: 'табель теряется при закрытии',
  }));
  assert.deepEqual(answer, {
    category: 'bug', severity: 'high', cause: 'смена не сохраняется',
    next_step: 'проверить сохранение', summary: 'табель теряется при закрытии',
  });
});

test('parseGroupVerdict: JSON в ```json-блоке и в тексте разбирается', () => {
  const body = '{"category":"suggestion","severity":"low","cause":"x","next_step":"y","summary":"z"}';
  assert.equal(parseGroupVerdict('```json\n' + body + '\n```').category, 'suggestion');
  assert.equal(parseGroupVerdict('Вот ответ: ' + body + ' — готово').severity, 'low');
});

test('parseGroupVerdict: мусор и пустая строка — null', () => {
  for (const raw of ['мусор', '', null, undefined, '{битый json', '{"category":"bug"}']) {
    assert.equal(parseGroupVerdict(raw), null, String(raw));
  }
});

test('parseGroupVerdict: недопустимые category или severity — null', () => {
  const base = {category: 'bug', severity: 'medium', cause: 'x', next_step: 'y', summary: 'z'};
  assert.equal(parseGroupVerdict(JSON.stringify({...base, category: 'feature'})), null);
  assert.equal(parseGroupVerdict(JSON.stringify({...base, category: 'БАГ'})), null);
  assert.equal(parseGroupVerdict(JSON.stringify({...base, severity: 'apocalypse'})), null);
  assert.equal(parseGroupVerdict(JSON.stringify({...base, severity: 5})), null);
});

test('parseGroupVerdict: длинные строки обрезаны до 400 символов', () => {
  const answer = parseGroupVerdict(JSON.stringify({
    category: 'bug', severity: 'medium',
    cause: 'а'.repeat(500), next_step: 'б'.repeat(500), summary: 'в'.repeat(500),
  }));
  assert.equal(answer.cause.length, 400);
  assert.equal(answer.next_step.length, 400);
  assert.equal(answer.summary.length, 400);
});

test('verdictNeedsRefresh: вердикта нет или в нём нет текстов — пересчёт', () => {
  const members = [{message: 'смена не сохраняется'}];
  assert.equal(verdictNeedsRefresh(members, null), true);
  assert.equal(verdictNeedsRefresh(members, {}), true);
  assert.equal(verdictNeedsRefresh(members, {category: 'bug', texts: []}), true);
});

test('verdictNeedsRefresh: все тексты уже учтены — пересчёт не нужен', () => {
  const first = 'при закрытии смены не сохраняется табель рейсов на линии';
  const second = 'стрелка периода не двигается на таблице';
  const verdict = {texts: [normalizeText(first), normalizeText(second)]};
  assert.equal(verdictNeedsRefresh([{message: first}, {message: second}], verdict), false);
  // Дубль (тот же текст с лишним знаком) тоже ничего нового не добавляет.
  assert.equal(verdictNeedsRefresh([{message: `${first}!`}], verdict), false);
});

test('verdictNeedsRefresh: новый текст в группе — пересчёт', () => {
  const known = 'при закрытии смены не сохраняется табель рейсов на линии';
  const verdict = {texts: [normalizeText(known)]};
  assert.equal(verdictNeedsRefresh([{message: known}, {message: 'цвет текста слишком бледный'}], verdict), true);
});

test('groupVerdictPrompt: два сообщения, все тексты и требование JSON', () => {
  const messages = groupVerdictPrompt([
    {number: 1, author_name: 'Иван', message: 'первый текст жалобы', expected: 'ждал сохранения', screen: 'line', category: 'bug'},
    {number: 2, author_name: 'Пётр', message: 'второй текст жалобы', expected: '', screen: 'line', category: 'bug'},
  ]);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /Ты помощник по разбору жалоб/);
  assert.match(messages[0].content, /JSON-объект/);
  assert.equal(messages[1].role, 'user');
  assert.match(messages[1].content, /первый текст жалобы/);
  assert.match(messages[1].content, /второй текст жалобы/);
  assert.match(messages[1].content, /Иван/);
  assert.match(messages[1].content, /ждал сохранения/);
  assert.match(messages[1].content, /Линия/);
  assert.match(messages[1].content, /"category":"bug\|suggestion\|critical"/);
  assert.match(messages[1].content, /"severity":"low\|medium\|high"/);
  assert.match(messages[1].content, /"cause"/);
  assert.match(messages[1].content, /"next_step"/);
  assert.match(messages[1].content, /"summary"/);
});
