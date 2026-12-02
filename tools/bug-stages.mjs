// Шаги работы по жалобе и тексты событий для ленты (решение владельца
// 02.12.2026, договор docs/superpowers/specs/2026-12-02-admin-transparency-design.md,
// раздел «Шаги работы»).
//
// Что делает: по вызовам инструментов сессии OpenCode понимает, на каком шаге
// сейчас агент, и собирает короткие тексты событий для карточки и ленты.
//
// Почему по инструментам, а не по ответам агента: агент работает как обычно и
// ничего не должен сообщать отдельно. Врать в вызове инструмента он не станет —
// это факт его работы, а не самооценка.
//
// Шаг только двигается вперёд: если агент вернулся к правке после тестов,
// полоска остаётся на «тестах», чтобы не дёргаться туда-сюда.

// Порядок прохождения — он же порядок полоски в карточке.
export const STAGES = [
  {key: 'explore', label: 'разбор'},
  {key: 'edit', label: 'правка'},
  {key: 'tests', label: 'тесты'},
  {key: 'build', label: 'сборка'},
  {key: 'verify', label: 'проверка'},
  {key: 'publish', label: 'публикация'},
];

const STAGE_INDEX = new Map(STAGES.map((stage, index) => [stage.key, index]));
const LABELS = new Map(STAGES.map(stage => [stage.key, stage.label]));

const SHELL_TOOLS = new Set(['shell', 'bash']);
const EDIT_TOOLS = new Set(['edit', 'write', 'patch']);
const EXPLORE_TOOLS = new Set(['read', 'grep', 'glob', 'list']);

function stageIndex(key) {
  return STAGE_INDEX.has(key) ? STAGE_INDEX.get(key) : -1;
}

// Команда оболочки: порядок проверок важен. Сборка и проверка сами гоняют
// тесты, поэтому build/verify смотрим раньше `--test`, иначе полоска застрянет
// на «тестах» и до «сборки» не дойдёт никогда.
function stageFromCommand(command) {
  const text = String(command || '');
  if (text.includes('build-working-test.py')) return 'build';
  if (text.includes('verify-working-test.py')) return 'verify';
  if (text.includes('--test')) return 'tests';
  if (text.includes('git commit') || text.includes('git push')) return 'publish';
  return null;
}

// Один элемент содержимого сообщения: {type:'tool', name, state:{input}}.
export function stageFromTool(tool) {
  const name = String(tool?.name || '');
  if (SHELL_TOOLS.has(name)) return stageFromCommand(tool?.state?.input?.command);
  if (EDIT_TOOLS.has(name)) return 'edit';
  if (EXPLORE_TOOLS.has(name)) return 'explore';
  return null;
}

// Все сообщения сессии: берём максимальный по порядку шаг среди инструментов.
// previous — шаг, который уже показан владельцу; назад не откатываем.
export function detectStage(messages, previous) {
  let best = -1;
  for (const message of Array.isArray(messages) ? messages : []) {
    const parts = Array.isArray(message?.content) ? message.content : [];
    for (const part of parts) {
      if (part?.type !== 'tool') continue;
      const index = stageIndex(stageFromTool(part));
      if (index > best) best = index;
    }
  }
  const prevIndex = stageIndex(previous);
  if (best < 0) return previous ?? null;
  if (best < prevIndex) return previous;
  return STAGES[best].key;
}

// Тексты событий — ровно те, что видит владелец. Неизвестный вид не выдумываем:
// пусть вызывающий сам решит, писать ли такую строку в ленту.
export function publishEvent(report, kind, extra = {}) {
  const number = report?.number;
  const data = extra || {};
  switch (kind) {
    case 'launch':
      return {kind, title: `Взял в работу №${number}`, detail: data.detail || null};
    case 'analyze':
      return {kind, title: `Разбираю жалобу №${number}`, detail: null};
    case 'analysis':
      return {kind, title: `Разбор готов: №${number}`, detail: data.summary || null};
    case 'stage': {
      const label = LABELS.get(data.stage) || String(data.stage || '—');
      return {kind, title: `Шаг: ${label}`, detail: null};
    }
    case 'ready':
      // Заголовок можно подменить: вопрос владельцу — это не «готово», а «ждёт
      // вашего решения» (решение владельца 02.12.2026, служба жалоб). Строка
      // вопроса идёт в подробности события, как и краткий итог работы.
      return {kind, title: data.title || `Готово, ждёт решения: №${number}`, detail: data.detail || data.summary || null};
    case 'release_building':
      return {kind, title: `Собираю выпуск: №${number}`, detail: null};
    case 'released':
      return {kind, title: `Выпущено: №${number}`, detail: `${data.version || '—'} · сборка ${data.build || '—'}`};
    case 'release_failed':
      return {kind, title: `Выпуск не удался: №${number}`, detail: data.reason || 'причина неизвестна'};
    case 'release_waiting':
      return {kind, title: `Выпуск ждёт: №${number}`, detail: data.reason || null};
    case 'failed':
      return {kind, title: `Не смог: №${number}`, detail: data.reason || 'причина неизвестна'};
    default:
      return {kind, title: null, detail: null};
  }
}
