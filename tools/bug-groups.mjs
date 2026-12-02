// Склейка похожих жалоб в одну задачу — чистые функции (решение владельца
// 02.12.2026, договор docs/superpowers/specs/2026-12-02-bug-groups-parallel-design.md,
// раздел «Как решается, что похожие»).
//
// Что делает: решает, можно ли две жалобы считать одной задачей. Сначала
// дешёвый отбор без модели (экран, важность, файлы, почти дословный текст),
// и только если признаки есть — вопрос модели «одна ли это причина».
//
// Почему отдельный модуль: здесь нет базы и сети, поэтому логику можно
// проверить тестами, а служба автопроверки (tools/bug-diagnose.mjs) остаётся
// тонкой обвязкой. Ошибка склейки не должна ронять проверку — вызывающий
// получает отказ и продолжает работу.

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

// Дубль — это тот же экран, та же категория и почти дословный текст.
// Без экрана или категории сравнивать нечего: жалоба остаётся отдельной.
export function isNearDuplicate(a, b) {
  const screen = String(a?.screen || '');
  if (!screen || screen !== String(b?.screen || '')) return false;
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
// сравниваем как есть — их пишет один и тот же поиск по коду.
export function filesOverlap(a, b) {
  const first = Array.isArray(a?.diagnosis?.files) ? a.diagnosis.files : [];
  const second = Array.isArray(b?.diagnosis?.files) ? b.diagnosis.files : [];
  if (!first.length || !second.length) return false;
  return first.some((file) => second.includes(file));
}

// Быстрый отбор без модели. Порядок проверок важен: сначала то, что дешевле
// и однозначнее. Отказ объясняется по-русски — эта строка идёт в шаг проверки.
// Если ok:false, модель не спрашиваем вовсе.
export function groupCandidate(report, other) {
  const screen = String(report?.screen || '');
  if (!screen || screen !== String(other?.screen || '')) return {ok: false, why: 'другой экран'};
  if (!severityCompatible(report, other)) return {ok: false, why: 'разная важность'};
  if (isNearDuplicate(report, other)) return {ok: true, why: 'почти дословный текст'};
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
// причина и найденные файлы — модели нужно всё, чтобы сравнить по сути.
function describeReport(report, label) {
  const tech = report?.tech && typeof report.tech === 'object' ? report.tech : {};
  const screen = report?.screen_title || SCREEN_LABELS[report?.screen] || report?.screen || '—';
  const category = CATEGORY_LABELS[report?.category] || 'не определена';
  const severity = SEVERITY_LABELS[report?.severity] || report?.severity || '—';
  const verdict = VERDICT_LABELS[report?.diagnosis?.verdict] || report?.diagnosis?.verdict || '—';
  const files = Array.isArray(report?.diagnosis?.files) ? report.diagnosis.files : [];
  return [
    `${label}: №${report?.number ?? '?'} · экран: ${screen} · категория: ${category} · важность: ${severity}`,
    `Что написал человек: ${shortText(report?.message, 1200)}`,
    report?.expected ? `Что ожидал: ${shortText(report.expected, 600)}` : '',
    `Вердикт автопроверки: ${verdict}`,
    report?.diagnosis?.cause ? `Причина по версии автопроверки: ${shortText(report.diagnosis.cause, 600)}` : '',
    files.length ? `Найденные файлы: ${files.join(', ')}` : 'Найденные файлы: не найдены',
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
    'Считай это одной задачей, только если править придётся одно место или причина у них общая по сути.',
    'Разные кнопки, разные экраны или разные причины — это две отдельные задачи.',
    'Ответь строго одним JSON-объектом без пояснений:',
    '{"same":true|false,"why":"одна строка по-русски"}',
  ].join('\n');

  return [
    {role: 'system', content: 'Ты помощник по разбору жалоб на приложение «Самосвал». Сравниваешь две жалобы и отвечаешь строго одним JSON-объектом по заданной схеме, без markdown и пояснений.'},
    {role: 'user', content: user},
  ];
}
