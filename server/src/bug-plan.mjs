import {ARCHIVE_STATUSES} from './bug-rules.mjs';
// Чистые правила плана на будущее (договор docs/bug-report-20261201.md,
// раздел 9; проект docs/superpowers/specs/2026-12-02-future-plan-design.md).
// Здесь нет ни базы, ни сети: заголовок пункта, запись источника, разбор
// ответа модели и перевод статуса задачи в статус пункта. Служба
// tools/bug-plan.mjs остаётся тонкой обвязкой, а хранилище
// (server/src/bug-store.mjs) не повторяет эти правила своими строками.
//
// Почему разбор ответа модели скопирован из tools/bug-diagnose.mjs, а не
// вынесен в общий помощник: служба автопроверки правится другими задачами, и
// её правка не должна менять план. Копия маленькая и намеренная — тот же приём,
// что в tools/bug-groups.mjs.

// Статусы пункта. Пункт нельзя удалить: «убрать» — это dropped с причиной,
// строка остаётся в свёрнутом списке (план только копится).
export const PLAN_STATUSES = Object.freeze(['planned', 'working', 'done', 'dropped']);
// Пределы из договора: заголовок в одну строку, подробности — как у жалобы.
export const PLAN_TITLE_MAX = 120;
export const PLAN_DETAIL_MAX = 4000;
// Ответ модели короткий: причина вливания — одна фраза для карточки.
const WHY_LIMIT = 200;

// Конец JSON-объекта: считаем фигурные скобки, но не внутри строк. Модель
// любит добавлять пояснения вокруг JSON, поэтому берём первый целый объект.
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

// Хвостовые знаки в заголовке не нужны: «Хочу липкую шапку.» читается хуже,
// чем без точки, а многоточие ставит уже обрезка.
function trimTail(text) {
  return text.replace(/[\s.,;:!?…—–-]+$/u, '');
}

// Заголовок пункта: первая непустая строка сообщения, обрезанная по границе
// слова. Автор пишет пожелание как письмо («Хочу… и ещё…»), а в карточке
// нужна одна строка — поэтому вторая строка живёт в detail, а не в заголовке.
export function planItemTitle(message) {
  const first = String(message ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
  const line = trimTail(first.replace(/\s+/g, ' '));
  if (line.length <= PLAN_TITLE_MAX) return line;
  const cut = line.slice(0, PLAN_TITLE_MAX - 1);
  const space = cut.lastIndexOf(' ');
  return `${trimTail(space > 0 ? cut.slice(0, space) : cut)}…`;
}

// Одно сообщение в sources пункта. Поля ровно по договору: карточка показывает
// автора, дату и текст, а служба по report_id не вливает сообщение дважды.
// Пустые поля остаются пустыми строками, а не undefined: jsonb-массив читается
// целиком, и карточке не нужны проверки на каждое поле.
export function planSourcesEntry({reportId, number, uid, authorName, message, at} = {}) {
  const time = at instanceof Date ? at.toISOString() : String(at ?? '');
  return {
    report_id: String(reportId ?? ''),
    number: Number.isInteger(number) ? number : null,
    uid: String(uid ?? ''),
    author_name: String(authorName ?? '').trim(),
    text: String(message ?? '').trim().slice(0, PLAN_DETAIL_MAX),
    at: time,
  };
}

// Ответ модели на вопрос «вливать в существующий пункт или завести новый».
// Всё, что не разобралось (мусор, нет действия, номер вне списка, новый пункт
// без заголовка), возвращает null: вызывающий тогда делает пункт из текста
// автора, и сообщение не теряется. Молча вливать «наугад» нельзя — иначе
// чужая тема попадёт в идущую задачу.
export function parsePlanAnswer(raw, {itemCount = 0} = {}) {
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
  const action = String(data.action ?? '');
  if (action === 'merge') {
    const item = Number(data.item);
    if (!Number.isInteger(item) || item < 1 || item > itemCount) return null;
    return {action: 'merge', item, title: shortText(data.title, PLAN_TITLE_MAX) || null, why: shortText(data.why, WHY_LIMIT)};
  }
  if (action === 'new') {
    const title = shortText(data.title, PLAN_TITLE_MAX);
    if (!title) return null;
    const screen = typeof data.screen === 'string' && data.screen.trim() ? data.screen.trim().slice(0, 32) : null;
    return {action: 'new', title, detail: shortText(data.detail, PLAN_DETAIL_MAX), screen};
  }
  return null;
}

// Статус пункта по статусу созданной из него задачи. Пока задача идёт
// (разбор, проверка, работа, ждёт решения) — пункт в работе; выпущена —
// сделано; закрыта в архив (отклонили или отменили) — снова «записан», чтобы
// пожелание не пропало и его можно было взять в работу заново.
export function planItemStatusFromTask(status) {
  const value = String(status ?? '');
  if (value === 'released') return 'done';
  if (ARCHIVE_STATUSES.includes(value)) return 'planned';
  return 'working';
}

// Подсказка модели: что уже записано в план (номер, заголовок, экран), новый
// текст и найденные по карте приложения места. По ним модель решает, та же это
// тема или новая, — поэтому «шапка в табеле» и «шапка не сворачивается»
// попадают в один пункт.
export function planPrompt({items, message, screenTitle, files} = {}) {
  const list = Array.isArray(items) ? items : [];
  const places = Array.isArray(files) ? files.filter(Boolean) : [];
  const known = list.length
    ? list.map((item, index) => {
      const number = Number.isInteger(item?.number) ? item.number : index + 1;
      const screen = item?.screen ? ` — экран: ${item.screen}` : '';
      const status = item?.status === 'working' ? ' (уже в работе)' : '';
      return `${number}. ${String(item?.title ?? '').trim()}${screen}${status}`;
    }).join('\n')
    : '(план пуст)';
  const user = [
    'Приложение «Самосвал» — учёт рейсов самосвалов на стройке.',
    'Владелец и бригада присылают пожелания на будущее: «хочу вот так».',
    'Нужно решить, продолжает ли новое сообщение уже записанный пункт плана или это новый пункт.',
    '',
    'Уже записанные пункты плана:',
    known,
    '',
    `Новое сообщение${screenTitle ? ` (экран: ${screenTitle})` : ''}:`,
    String(message ?? '').trim(),
    '',
    places.length ? `Найденные места в приложении: ${places.join(', ')}` : 'Места в приложении не найдены.',
    '',
    'Вливай в существующий пункт, только если править придётся одно и то же место и тема одна.',
    'Если тема другая — заведи новый пункт.',
    'Пункт, помеченный «уже в работе», не меняй: для похожего пожелания заводи новый пункт.',
    'title — краткая формулировка до 120 знаков, одной строкой, без точки в конце.',
    'detail — полное описание пожелания своими словами, до 4000 знаков.',
    'screen — экран приложения: line, tabel, lobby, admin, users, settings, reports, archive или other.',
    'Ответь строго одним JSON-объектом без пояснений:',
    '{"action":"merge","item":<номер пункта>,"why":"одна строка по-русски","title":"уточнённый заголовок или пусто"}',
    'или',
    '{"action":"new","title":"...","detail":"...","screen":"tabel"}',
  ].join('\n');
  return user;
}
