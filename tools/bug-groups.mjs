// Склейка похожих жалоб в одну задачу — чистые функции (решение владельца
// 02.12.2026, договор docs/superpowers/specs/2026-12-02-bug-groups-parallel-design.md,
// раздел «Как решается, что похожие»).
//
// Что делает: решает, можно ли две жалобы считать одной задачей. Сначала
// дешёвый отбор без модели (важность, тот же элемент, общая суть, общие файлы,
// почти дословный текст), и только если признаки есть — вопрос модели «одна ли
// это причина».
//
// Экран больше не барьер (решение владельца 02.12.2026): жалоба на общий
// элемент (счётчик «Люди онлайн», значок связи) приходит с той вкладки, где
// человек в этот момент был. Три жалобы про счётчик пришли с `line`, `report` и
// `archive` — и старая проверка «тот же экран» их даже не сравнила.
//
// Почему отдельный модуль: здесь нет базы и сети, поэтому логику можно
// проверить тестами, а служба автопроверки (tools/bug-diagnose.mjs) остаётся
// тонкой обвязкой. Ошибка склейки не должна ронять проверку — вызывающий
// получает отказ и продолжает работу.

import {essenceSimilarity, understandingOf} from './bug-understand.mjs';

// Подписи для вопроса модели: ответ должен читаться по-русски, а не кодами.
// Копия маленькая и намеренная: служба автопроверки не должна ломать склейку
// своими правками, поэтому импорта из bug-diagnose.mjs здесь нет.
const SCREEN_LABELS = {line: 'Линия', tabel: 'Таблица', lobby: 'Смена', admin: 'Админ', users: 'Юзеры', settings: 'Настройки', reports: 'Сводка'};
const CATEGORY_LABELS = {bug: 'баг', suggestion: 'предложение', critical: 'критическая ошибка'};
const VERDICT_LABELS = {confirmed: 'подтверждается', likely: 'скорее подтверждается', unclear: 'неясно', not_reproduced: 'не воспроизводится'};
const SEVERITY_LABELS = {low: 'низкая', medium: 'средняя', high: 'высокая'};

// Порог «почти дословно»: одно слово из десяти ещё можно простить, пересказ
// своими словами — уже нет (решение владельца: дубль только дословный).
const DUPLICATE_THRESHOLD = 0.85;
// Порог «общая суть»: причины-сути короткие (5–15 слов), поэтому совпадение
// половины значимых слов уже означает одно и то же место. Ниже 0.45 обычно
// начинаются «разные проблемы одним словом».
const ESSENCE_THRESHOLD = 0.45;
// Слова короче трёх букв не различают жалобы: «и», «не», «на» есть везде.
const MIN_WORD_LENGTH = 3;
const WHY_LIMIT = 200;

// Текст для сравнения: нижний регистр, ё→е, знаки препинания — в пробелы
// (а не в пустоту: иначе «работает,кнопка» склеилось бы в одно слово),
// лишние пробелы схлопываем.
export function normalizeText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Слова длиной от трёх символов: по ним и считаем сходство.
function words(text) {
  return normalizeText(text).split(' ').filter((word) => word.length >= MIN_WORD_LENGTH);
}

// Коэффициент Жаккара: общие слова / все слова обеих жалоб. 0 — ничего
// общего, 1 — одинаковый набор слов.
export function textSimilarity(a, b) {
  const first = new Set(words(a));
  const second = new Set(words(b));
  if (!first.size || !second.size) return 0;
  let shared = 0;
  for (const word of first) if (second.has(word)) shared += 1;
  return shared / (first.size + second.size - shared);
}

// Дубль — та же категория и почти дословный текст. Экран больше не требуется:
// почти дословный текст про одно и то же — дубль, даже если пришёл с другой
// вкладки (решение владельца 02.12.2026). Без категории сравнивать нечего.
export function isNearDuplicate(a, b) {
  const category = String(a?.category || '');
  if (!category || category !== String(b?.category || '')) return false;
  return textSimilarity(a?.message, b?.message) >= DUPLICATE_THRESHOLD;
}

// Критическая жалоба (category='critical' или severity='high') совместима
// только с критической: срочная правка не должна ждать мелочь.
function isCritical(report) {
  return report?.category === 'critical' || report?.severity === 'high';
}

// Предложение не склеивается с багом: «работает, но хочу иначе» и «сломалось»
// — разные задачи, даже если экран один.
export function severityCompatible(a, b) {
  if (isCritical(a) || isCritical(b)) return isCritical(a) && isCritical(b);
  const pair = `${a?.category || ''}|${b?.category || ''}`;
  if (pair === 'suggestion|bug' || pair === 'bug|suggestion') return false;
  return true;
}

// Общее место в коде: хотя бы один файл из diagnosis.files совпал. Пути
// сравниваем как есть — их пишет карта приложения, а не поиск по словам.
export function filesOverlap(a, b) {
  const first = Array.isArray(a?.diagnosis?.files) ? a.diagnosis.files : [];
  const second = Array.isArray(b?.diagnosis?.files) ? b.diagnosis.files : [];
  if (!first.length || !second.length) return false;
  return first.some((file) => second.includes(file));
}

// Элемент приложения, который поняла автопроверка («счётчик онлайн», «режим
// таблицы»). Пусто у старых жалоб — тогда склейка опирается на суть и файлы.
export function reportElement(report) {
  return understandingOf(report).element || '';
}

// Суть проблемы: короткая фраза из понимания, а если её нет — причина из
// вердикта. Именно суть позволяет склеить жалобы с разных экранов.
export function reportEssence(report) {
  const understanding = understandingOf(report);
  return understanding.essence || String(report?.diagnosis?.cause || '');
}

// Быстрый отбор без модели. Порядок проверок важен: сначала то, что дешевле
// и однозначнее. Отказ объясняется по-русски — эта строка идёт в шаг проверки.
// Если ok:false, модель не спрашиваем вовсе.
//
// Экрана в проверках нет намеренно: жалоба на общий элемент приходит с той
// вкладки, где человек был, и разные вкладки — не повод считать проблемы
// разными (решение владельца 02.12.2026).
export function groupCandidate(report, other, {elementName} = {}) {
  if (!severityCompatible(report, other)) return {ok: false, why: 'разная важность'};
  if (isNearDuplicate(report, other)) return {ok: true, why: 'почти дословный текст'};
  const mine = reportElement(report);
  const theirs = reportElement(other);
  if (mine && theirs && mine === theirs) {
    const name = typeof elementName === 'function' ? elementName(mine) : '';
    return {ok: true, why: name ? `тот же элемент: «${name}»` : 'тот же элемент приложения'};
  }
  if (essenceSimilarity(reportEssence(report), reportEssence(other)) >= ESSENCE_THRESHOLD) {
    return {ok: true, why: 'общая суть проблемы'};
  }
  if (filesOverlap(report, other)) return {ok: true, why: 'общее место в коде'};
  return {ok: false, why: 'нет общих признаков'};
}

// Конец JSON-объекта: считаем фигурные скобки, но не внутри строк. Тот же
// приём, что в разборе вердикта: модель любит добавлять пояснения вокруг JSON.
function findJsonEnd(text, start) {
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function shortText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// Ответ модели «одна ли это задача». Всё, что не разобралось (мусор, пустая
// строка, same не boolean), считается отказом: неверный ответ не должен
// склеивать чужие проблемы.
export function parseGroupAnswer(raw) {
  const text = String(raw ?? '');
  const bare = text.replace(/```[a-zA-Z]*\s*/g, '').replace(/```/g, '');
  const start = bare.indexOf('{');
  let data = null;
  if (start >= 0) {
    const end = findJsonEnd(bare, start);
    if (end > start) {
      try { data = JSON.parse(bare.slice(start, end + 1)); } catch { data = null; }
    }
  }
  if (typeof data?.same !== 'boolean') return {same: false, why: 'ответ не разобрался'};
  return {same: data.same, why: shortText(data.why, WHY_LIMIT)};
}

// Одна жалоба в тексте вопроса: номер, экран, категория, важность, вердикт,
// элемент, суть, причина и найденные файлы — модели нужно всё, чтобы сравнить
// по сути, а не по вкладке, с которой человек отправил жалобу.
function describeReport(report, label) {
  const tech = report?.tech && typeof report.tech === 'object' ? report.tech : {};
  const screen = report?.screen_title || SCREEN_LABELS[report?.screen] || report?.screen || '—';
  const category = CATEGORY_LABELS[report?.category] || 'не определена';
  const severity = SEVERITY_LABELS[report?.severity] || report?.severity || '—';
  const verdict = VERDICT_LABELS[report?.diagnosis?.verdict] || report?.diagnosis?.verdict || '—';
  const files = Array.isArray(report?.diagnosis?.files) ? report.diagnosis.files : [];
  const understanding = understandingOf(report);
  return [
    `${label}: №${report?.number ?? '?'} · экран: ${screen} · категория: ${category} · важность: ${severity}`,
    `Что написал человек: ${shortText(report?.message, 1200)}`,
    report?.expected ? `Что ожидал: ${shortText(report.expected, 600)}` : '',
    `Вердикт автопроверки: ${verdict}`,
    understanding.element ? `Элемент приложения: ${understanding.element}` : '',
    understanding.essence ? `Суть проблемы: ${shortText(understanding.essence, 400)}` : '',
    understanding.confidence ? `Уверенность разбора: ${understanding.confidence}` : '',
    report?.diagnosis?.cause ? `Причина по версии автопроверки: ${shortText(report.diagnosis.cause, 600)}` : '',
    files.length ? `Файлы элемента: ${files.join(', ')}` : 'Файлы элемента: не найдены',
    tech.role ? `Роль автора: ${tech.role}` : '',
  ].filter(Boolean).join('\n');
}

// Вопрос модели: оба текста жалоб и всё, что нашла автопроверка. Ответ —
// строго один JSON-объект, чтобы его можно было разобрать без догадок.
export function groupPrompt(report, other) {
  const user = [
    'Две жалобы на приложение «Самосвал» (учёт рейсов самосвалов на стройке).',
    'Нужно понять, одна ли это задача: одно место в коде или одна причина.',
    '',
    describeReport(report, 'Жалоба 1'),
    '',
    describeReport(other, 'Жалоба 2'),
    '',
    'Жалобы могли отправить с разных экранов: человек пишет с той вкладки, где был в этот момент.',
    'Поэтому разные экраны сами по себе не делают задачи разными — сравнивай элемент приложения и суть проблемы.',
    'Считай это одной задачей, только если править придётся одно место или причина у них общая по сути.',
    'Разные элементы и разные причины — это две отдельные задачи.',
    'Ответь строго одним JSON-объектом без пояснений:',
    '{"same":true|false,"why":"одна строка по-русски"}',
  ].join('\n');

  return [
    {role: 'system', content: 'Ты помощник по разбору жалоб на приложение «Самосвал». Сравниваешь две жалобы и отвечаешь строго одним JSON-объектом по заданной схеме, без markdown и пояснений.'},
    {role: 'user', content: user},
  ];
}

// ───────────────────── один общий вердикт на группу ─────────────────────
// Решение владельца 02.12.2026: у группы жалоб один общий вывод — что общего,
// в чём причина, что делать. По каждой жалобе отдельно его не выносят, иначе
// карточка группы начнёт врать, а модель будет отвечать на один и тот же
// вопрос по кругу.

const VERDICT_CATEGORIES = ['bug', 'suggestion', 'critical'];
const VERDICT_SEVERITIES = ['low', 'medium', 'high'];
// Длинный текст модели в базе не нужен: карточка показывает одну-две фразы.
const VERDICT_LIMIT = 400;
// Тот же порог «почти дословно», что у дубля: если все тексты группы уже
// учтены, новый запрос к модели ничего не добавит.
const VERDICT_TEXT_THRESHOLD = 0.85;

// Одна жалоба в тексте общего вердикта: номер, автор, экран, категория, текст
// и «что ожидал». Прошлый вердикт отдельной жалобы сюда не берём: общий вывод
// выносят по первичным текстам, а не по прежним догадкам модели.
function describeMember(member, index) {
  const screen = member?.screen_title || SCREEN_LABELS[member?.screen] || member?.screen || '—';
  const category = CATEGORY_LABELS[member?.category] || 'не определена';
  const understanding = understandingOf(member);
  return [
    `Жалоба ${index}: №${member?.number ?? '?'} · автор: ${shortText(member?.author_name, 80) || '—'} · экран: ${screen} · категория: ${category}`,
    `Что написал человек: ${shortText(member?.message, 1200)}`,
    member?.expected ? `Что ожидал: ${shortText(member.expected, 600)}` : '',
    understanding.element ? `Элемент приложения: ${understanding.element}` : '',
    understanding.essence ? `Суть проблемы: ${shortText(understanding.essence, 400)}` : '',
  ].filter(Boolean).join('\n');
}

// Вопрос модели по всей группе сразу. Ответ — строго один JSON-объект, чтобы
// его можно было разобрать без догадок и не записать в базу мусор.
export function groupVerdictPrompt(members) {
  const list = Array.isArray(members) ? members : [];
  const user = [
    `Жалобы на приложение «Самосвал» (учёт рейсов самосвалов на стройке), склеенные в одну задачу: ${list.length}.`,
    'Жалобы могли отправить с разных экранов: это нормально, их объединил общий элемент или общая суть.',
    'Нужен один общий вывод по всей группе: что у них общего, в чём причина и что делать.',
    '',
    list.map((member, index) => describeMember(member, index + 1)).join('\n\n'),
    '',
    'category и severity — по самой важной жалобе группы: critical и high, если смена встала или данные теряются.',
    'summary — одна фраза для карточки группы: о чём задача целиком.',
    'Ответь строго одним JSON-объектом без пояснений:',
    '{"category":"bug|suggestion|critical","severity":"low|medium|high","cause":"...","next_step":"...","summary":"..."}',
  ].join('\n');

  return [
    {role: 'system', content: 'Ты помощник по разбору жалоб на приложение «Самосвал». По текстам всей группы выносишь один общий вывод и отвечаешь строго одним JSON-объектом по заданной схеме, без markdown и пояснений.'},
    {role: 'user', content: user},
  ];
}

// Ответ модели про общий вердикт. Всё, что не разобралось (мусор, нет объекта,
// category или severity не из списка), считается отсутствием ответа: прежний
// вердикт группы остаётся, а мусор в базу не попадает.
export function parseGroupVerdict(raw) {
  const text = String(raw ?? '');
  const bare = text.replace(/```[a-zA-Z]*\s*/g, '').replace(/```/g, '');
  const start = bare.indexOf('{');
  let data = null;
  if (start >= 0) {
    const end = findJsonEnd(bare, start);
    if (end > start) {
      try { data = JSON.parse(bare.slice(start, end + 1)); } catch { data = null; }
    }
  }
  if (!data || typeof data !== 'object') return null;
  const category = typeof data.category === 'string' ? data.category : '';
  const severity = typeof data.severity === 'string' ? data.severity : '';
  if (!VERDICT_CATEGORIES.includes(category) || !VERDICT_SEVERITIES.includes(severity)) return null;
  return {
    category,
    severity,
    cause: shortText(data.cause, VERDICT_LIMIT),
    next_step: shortText(data.next_step, VERDICT_LIMIT),
    summary: shortText(data.summary, VERDICT_LIMIT),
  };
}

// Нужен ли пересчёт общего вердикта: сравниваем текущие тексты участников с
// уже учтёнными (verdict.texts). Вердикта нет или в нём нет текстов — считаем,
// что нужен: иначе группа навсегда осталась бы без вывода.
export function verdictNeedsRefresh(members, verdict) {
  const known = Array.isArray(verdict?.texts)
    ? verdict.texts.filter((text) => typeof text === 'string' && text)
    : [];
  if (!known.length) return true;
  const texts = (Array.isArray(members) ? members : [])
    .map((member) => normalizeText(member?.message))
    .filter(Boolean);
  if (!texts.length) return true;
  // Пересчёт нужен, если хоть один текущий текст не совпал ни с одним учтённым.
  return texts.some((text) => !known.some((seen) => textSimilarity(text, seen) >= VERDICT_TEXT_THRESHOLD));
}
