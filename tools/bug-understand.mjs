// Осмысливание жалобы по карте приложения — чистые функции (решение владельца
// 02.12.2026, план /home/iluxa/.opencode/plan/2026-12-02-bug-understanding.md).
//
// Зачем: склейка «по словам» не работает. Три жалобы про счётчик «Люди онлайн»
// пришли с разных экранов, и старая проверка (одинаковый экран + общие файлы из
// grep) их не сравнила. Здесь два прохода понимания:
//   1) «прицел» (sights) — модель по карте выбирает до трёх вероятных элементов;
//   2) «разбор» (close) — по выбранным элементам и их реальным файлам модель
//      называет элемент, файлы, причину, суть и вердикт.
// Файлы берутся ИЗ КАРТЫ, а не поиском слов, поэтому большой
// release-history.js больше не вытесняет настоящий модуль.
//
// Модуль без сети и базы: вызывающий (tools/bug-diagnose.mjs) только спрашивает
// шлюз и складывает результат. Так схемы ответов проверяются тестами отдельно.

// Потолки: прицел короткий, разбор подробнее. Держим их здесь, чтобы служба не
// разъезжалась с тестами.
// Жалоба №53 (05.12.2026): шлюз считает скрытые рассуждения модели внутри
// max_tokens (completion_thinking_tokens). При 400 токенах рассуждения съедали
// больше половины, JSON обрывался посреди строки, и разбор писал «модель не
// дала ответа» на ровном месте. Поэтому потолки с запасом на рассуждения.
export const SIGHTS_TOKENS = 900;
export const SIGHTS_TIMEOUT_MS = 30000;
export const CLOSE_TOKENS = 1600;
export const CLOSE_TIMEOUT_MS = 60000;
// Вопрос «одна ли это задача» — ответ из одного слова, но рассуждения и здесь
// тратят общий лимит: 200 токенов мало.
export const GROUP_TOKENS = 500;
// Сколько элементов модель может предложить на первом проходе. Больше трёх —
// это уже «не понял», а не прицел.
export const SIGHTS_LIMIT = 3;

// Длина строк в ответе модели: карточка показывает одну-две фразы, а в базе не
// нужно хранить простыню.
const CAUSE_LIMIT = 600;
const ESSENCE_LIMIT = 300;
const WHY_LIMIT = 200;

const CATEGORIES = ['bug', 'suggestion', 'critical'];
const VERDICTS = ['confirmed', 'likely', 'unclear', 'not_reproduced'];
const SEVERITIES = ['low', 'medium', 'high'];

function shortText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// Конец JSON-объекта: считаем скобки, но не внутри строк. Тот же приём, что в
// разборе вердикта: модель любит добавлять пояснения вокруг JSON.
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

// Разбор JSON из ответа модели: снимаем ```-обёртку, берём первый целый объект.
// Всё, что не разобралось, — null (мусор в базу не попадает).
export function parseJsonAnswer(raw) {
  const text = String(raw ?? '');
  const bare = text.replace(/```[a-zA-Z]*\s*/g, '').replace(/```/g, '');
  const start = bare.indexOf('{');
  if (start < 0) return null;
  const end = findJsonEnd(bare, start);
  if (end <= start) return null;
  try {
    return JSON.parse(bare.slice(start, end + 1));
  } catch {
    return null;
  }
}

// Комментарии владельца к жалобе (миграция 047): «что изменить или добавить».
// Служба обязана их учитывать — иначе повторный разбор был бы бессмысленным.
// Пустой список ничего в промпт не добавляет.
function describeNotes(report) {
  const notes = Array.isArray(report?.notes) ? report.notes : [];
  const texts = notes.map((note) => shortText(note?.text, 1000)).filter(Boolean);
  if (!texts.length) return '';
  return `Комментарии владельца:\n${texts.map((text) => `- ${text}`).join('\n')}`;
}

// Текст жалобы для промпта: человеку важно «что увидел» и «что ожидал», плюс
// экран и роль — по ним модель понимает контекст, но экран не решает за неё.
function describeReport(report) {
  const tech = report?.tech && typeof report.tech === 'object' ? report.tech : {};
  return [
    `Что написал человек: ${shortText(report?.message, 1500)}`,
    report?.expected ? `Что ожидал: ${shortText(report.expected, 800)}` : '',
    describeNotes(report),
    `Экран, с которого отправлено: ${report?.screen_title || report?.screen || '—'} (подсказка, а не ограничение)`,
    `Роль автора: ${report?.author_role || tech.role || '—'}`,
  ].filter(Boolean).join('\n');
}

// Пас 1 — «прицел». Даём модели список элементов карты (id, название, экраны,
// одна фраза) и просим до трёх вероятных мест. Без файлов: на этом проходе
// важно быстро и дёшево попасть в нужную область.
export function sightsPrompt(report, elements) {
  const list = (Array.isArray(elements) ? elements : []).map((element) => {
    const screens = Array.isArray(element.screens) ? element.screens.join(', ') : '';
    return `- ${element.id} · ${element.name}${screens ? ` (экраны: ${screens})` : ''} — ${shortText(element.note, 160)}`;
  }).join('\n');

  const user = [
    'Жалоба пользователя приложения «Самосвал» (учёт рейсов самосвалов на стройке).',
    describeReport(report),
    '',
    'Ниже карта приложения: элементы интерфейса и где они находятся.',
    list || '(карта пуста)',
    '',
    'Определи, к каким элементам карты относится жалоба. Выбери до трёх самых вероятных.',
    'Если ни один элемент не подходит — верни пустой список.',
    'Ответь строго одним JSON-объектом без пояснений:',
    '{"candidates":[{"element":"id-элемента-из-карты","why":"кратко, почему сюда"}]}',
  ].join('\n');

  return [
    {role: 'system', content: 'Ты помощник по разбору жалоб на приложение «Самосвал». По карте приложения выбираешь элементы, к которым относится жалоба, и отвечаешь строго одним JSON-объектом по заданной схеме, без markdown и пояснений.'},
    {role: 'user', content: user},
  ];
}

// Ответ паса 1. Чужие id отбрасываем: модель не может придумать несуществующий
// элемент. Битый ответ — пустой список (жалоба останется отдельной, но не
// потеряется).
export function parseSights(raw, {elementIds = []} = {}) {
  const allowed = new Set(Array.isArray(elementIds) ? elementIds : []);
  const data = parseJsonAnswer(raw);
  const list = Array.isArray(data?.candidates) ? data.candidates : [];
  const out = [];
  for (const item of list) {
    const id = typeof item?.element === 'string' ? item.element : '';
    if (!allowed.has(id) || out.some((candidate) => candidate.element === id)) continue;
    out.push({element: id, why: shortText(item?.why, WHY_LIMIT)});
    if (out.length >= SIGHTS_LIMIT) break;
  }
  return {candidates: out};
}

// Элемент карты для паса 2: название, назначение, откуда данные и реальные
// файлы. Файлы — то, что модель обязана использовать вместо угадывания.
function describeElement(element) {
  return [
    `${element.id} · ${element.name}`,
    element.note ? `Назначение: ${shortText(element.note, 300)}` : '',
    element.data_source ? `Откуда данные: ${shortText(element.data_source, 200)}` : '',
    `Файлы: ${(element.files || []).join(', ') || '—'}`,
  ].filter(Boolean).join('\n');
}

// Пас 2 — «разбор». Модель видит тексты жалобы и выбранные элементы карты
// целиком (с файлами) и выдаёт понимание: элемент, файлы, причину, суть,
// уверенность и вердикт. Суть нужна склейке: две жалобы с одной сутью — одна
// задача, даже если пришли с разных экранов.
export function closePrompt(report, elements) {
  const list = (Array.isArray(elements) ? elements : []).map(describeElement).join('\n\n');
  const user = [
    'Жалоба пользователя приложения «Самосвал» (учёт рейсов самосвалов на стройке).',
    describeReport(report),
    '',
    'Ниже элементы карты приложения, которые могут быть причиной. Файлы элемента — настоящие, ими и пользуйся.',
    list || '(элементы не выбраны)',
    '',
    'Разбери жалобу и ответь строго одним JSON-объектом без пояснений:',
    '{"element":"id-элемента-из-списка или null","files":["файлы-только-из-списка"],"confidence":0.0,"essence":"одна фраза: в чём суть проблемы","cause":"одна-две фразы: почему так происходит","next_step":"что проверить или исправить","category":"bug|suggestion|critical","verdict":"confirmed|likely|unclear|not_reproduced","severity":"low|medium|high","value":0}',
    'element — только id из списка выше; если ни один не подходит, null.',
    'files — только пути из строк «Файлы:» выбранного элемента; чужие не придумывай.',
    'essence — короткая суть своими словами; по ней склеиваются жалобы с разных экранов.',
    'category — bug: сломалось; suggestion: работает, но нужно иначе; critical: не работает совсем, смена встала.',
    'confidence — насколько уверен в разборе, от 0 до 1.',
    'value — ценность от 0 до 5.',
  ].join('\n');

  return [
    {role: 'system', content: 'Ты помощник по разбору жалоб на приложение «Самосвал». Разбираешь жалобу по карте приложения и отвечаешь строго одним JSON-объектом по заданной схеме, без markdown и пояснений.'},
    {role: 'user', content: user},
  ];
}

// Ответ паса 2. Проверяем каждое поле: неверная категория/вердикт/важность или
// отсутствие объекта — null (прежнее поведение: служба не решает за модель).
// Элемент и файлы чистим по белому списку — модель не должна подсунуть чужой
// файл или несуществующий элемент.
export function parseClose(raw, {elementIds = [], fileSet = []} = {}) {
  const data = parseJsonAnswer(raw);
  if (!data || typeof data !== 'object') return null;
  const category = typeof data.category === 'string' ? data.category : '';
  const verdict = typeof data.verdict === 'string' ? data.verdict : '';
  const severity = typeof data.severity === 'string' ? data.severity : '';
  if (!CATEGORIES.includes(category) || !VERDICTS.includes(verdict) || !SEVERITIES.includes(severity)) return null;

  const allowedElements = new Set(Array.isArray(elementIds) ? elementIds : []);
  const allowedFiles = new Set(Array.isArray(fileSet) ? fileSet : []);
  const element = typeof data.element === 'string' && allowedElements.has(data.element) ? data.element : null;
  const files = (Array.isArray(data.files) ? data.files : [])
    .filter((file) => typeof file === 'string' && allowedFiles.has(file));
  const rawConfidence = Number(data.confidence);
  const confidence = Number.isFinite(rawConfidence) ? Math.min(1, Math.max(0, Math.round(rawConfidence * 100) / 100)) : 0;
  const rawValue = Number(data.value);
  const value = Number.isFinite(rawValue) ? Math.min(5, Math.max(0, Math.round(rawValue))) : 0;

  return {
    element,
    files: [...new Set(files)],
    confidence,
    essence: shortText(data.essence, ESSENCE_LIMIT),
    cause: shortText(data.cause, CAUSE_LIMIT),
    next_step: shortText(data.next_step ?? data.nextStep, CAUSE_LIMIT),
    category,
    verdict,
    severity,
    value,
  };
}

// ───────────────────── сходство «сути» для склейки ─────────────────────
// Своя копия нормализации, а не импорт из bug-groups.mjs: bug-groups сам
// импортирует essenceSimilarity отсюда, и обратный импорт дал бы цикл.
function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function words(text) {
  return normalize(text).split(' ').filter((word) => word.length >= 3);
}

// Коэффициент Жаккара по словам: 0 — ничего общего, 1 — одинаковый набор.
export function essenceSimilarity(a, b) {
  const first = new Set(words(a));
  const second = new Set(words(b));
  if (!first.size || !second.size) return 0;
  let shared = 0;
  for (const word of first) if (second.has(word)) shared += 1;
  return shared / (first.size + second.size - shared);
}

// Понимание жалобы из diagnosis (после сохранения проверки). Нужно склейке:
// элемент, суть и уверенность лежат внутри diagnosis.understanding.
export function understandingOf(report) {
  const value = report?.diagnosis?.understanding;
  if (!value || typeof value !== 'object') return {element: null, essence: '', confidence: 0};
  return {
    element: typeof value.element === 'string' ? value.element : null,
    essence: typeof value.essence === 'string' ? value.essence : '',
    confidence: Number.isFinite(Number(value.confidence)) ? Number(value.confidence) : 0,
  };
}
