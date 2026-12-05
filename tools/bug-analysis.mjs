// Предварительный разбор жалоб «Жалобы 2.0» (05.12.2026).
//
// Зачем: поиск причины занимал основную часть времени пачки. Жалобы приходят
// по одной и лежат проверенными, пока владелец не нажал «Запустить», поэтому
// причину можно найти заранее: к запуску остаётся только правка, тесты и
// выпуск.
//
// Разбор полный, как в пачке (решение владельца 05.12.2026): сессия-бригадир
// поднимает субагента explore, тот читает код и находит корневую причину.
// Владелец: «нужен такой же разбор, как когда запускаем пачку, только заранее,
// чтобы при запуске сразу пошли правки».
//
// Модуль нарочно без базы и сети: текст задания, разбор ответа и решение
// «свежий ли разбор» проверяются тестами отдельно от службы. Обвязку (сессии,
// запись в базу) делает tools/bug-pack.mjs.
//
// Разбор НИЧЕГО не меняет в коде: агент только читает и отвечает планом.

// Состояния разбора в базе (bug_reports.analysis_state).
export const ANALYSIS_STATES = Object.freeze(['running', 'ready', 'failed']);

export const ANALYSIS_FORMAT = `В самом конце ответа выведи блок ровно в таком виде (без него разбор не примут):

\`\`\`json
{"cause":"корневая причина одной-двумя фразами","files":["путь/файл:строки"],"plan":"что именно поменять, по шагам","tests":["какой тест закрывает случай"],"confidence":"high|medium|low"}
\`\`\`

Ничего не меняй и не запускай сборку: только читай код и отвечай планом.
Если причина не найдена — так и напиши в "cause" и поставь "confidence":"low".`;

export const ANALYSIS_NO_QUESTIONS = 'ВАЖНО: не задавай вопросов человеку и не вызывай инструмент question. Если данных не хватает — напиши это в ответе.';

// Текст задания на разбор одной жалобы. Разбор полный, как при запуске пачки:
// сессия-«бригадир» поднимает субагента explore, тот читает код и находит
// корневую причину, а бригадир проверяет его вывод по коду. Владелец просил
// (05.12.2026) именно такой разбор в фоне, чтобы при запуске сразу шли правки.
export function preanalysisTask(report, {address = '', sha = '', agents = 1} = {}) {
  const lines = [
    `Найди причину жалобы №${report.number} в тестовом канале «Самосвалы». Это разбор без правок: код НЕ меняй.`,
    '',
    `Экран: ${report.screen_title || report.screen || '—'}. Автор: ${report.author_name || '—'}.`,
    `Версия: ${report.version || '—'}, сборка: ${report.build || '—'}.`,
    `Что не так: ${report.message || ''}`,
  ];
  if (report.expected) lines.push(`Что ожидалось: ${report.expected}`);
  if (Array.isArray(report.notes) && report.notes.length) {
    const notes = report.notes.map(note => (note && typeof note.text === 'string' ? note.text.trim() : '')).filter(Boolean);
    if (notes.length) lines.push('Комментарии владельца: ' + notes.join(' | '));
  }
  const diagnosis = report.diagnosis || {};
  if (diagnosis.verdict) {
    lines.push(`Вердикт автопроверки: ${diagnosis.verdict}; причина: ${diagnosis.cause || '—'}`);
  }
  if (address) {
    lines.push('', 'Адрес из карты приложения — начинай с него:', address);
    lines.push('Адрес — подсказка, а не приговор: если по тексту жалобы видно другое, ищи по коду сам.');
  }
  lines.push('',
    'Разбор делай так же, как при запуске пачки — субагентом, а не только своими глазами:',
    '1) Запусти инструмент subagent (agent: "explore") с заданием на эту жалобу: найти КОРНЕВУЮ причину,',
    '   точное место в коде (файл и строки), чем подтверждено, что именно оно, и какие тесты закрывают случай.',
    '   Дай субагенту текст жалобы и адрес из карты. Субагент ничего не меняет: только читает код.',
    `   Субагентов запускай по одному на жалобу${agents > 1 ? ` (в фоне параллельно идут ещё ${agents - 1} — это нормально)` : ''}.`,
    '2) Проверь вывод субагента сам: прочитай указанные места и убедись, что причина именно эта.',
    '   Если субагент не нашёл или ошибся — ищи дальше сам, но не угадывай по названию файла.',
    '3) Ответь итоговым json-блоком по проверенной причине.',
    '',
    'Совсем ничего не меняй: ни файлов, ни настроек, ни сборки. Только чтение и ответ.',
    '',
    sha ? `Код на момент разбора: ${sha}.` : '',
    '',
    ANALYSIS_NO_QUESTIONS,
    '',
    ANALYSIS_FORMAT,
  );
  return lines.filter((line, index) => !(line === '' && lines[index - 1] === '')).join('\n');
}

// Разбор ответа: ищем последний json-блок и берём из него поля. Ответ без
// блока — «не разобрано» (null), а не выдуманный план.
export function parseAnalysis(text) {
  const source = String(text || '');
  const blocks = [...source.matchAll(/```json\s*([\s\S]*?)```/gi)].map(match => match[1]);
  const candidates = blocks.length ? blocks.reverse() : [];
  const braces = [...source.matchAll(/\{[\s\S]*\}/g)].map(match => match[0]).reverse();
  for (const candidate of [...candidates, ...braces]) {
    let data;
    try { data = JSON.parse(candidate.trim()); } catch { continue; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
    const cause = typeof data.cause === 'string' ? data.cause.trim() : '';
    if (!cause) continue;
    const files = Array.isArray(data.files) ? data.files.filter(file => typeof file === 'string' && file.trim()).map(file => file.trim()) : [];
    const tests = Array.isArray(data.tests) ? data.tests.filter(test => typeof test === 'string' && test.trim()).map(test => test.trim()) : [];
    const confidence = ['high', 'medium', 'low'].includes(String(data.confidence)) ? String(data.confidence) : 'medium';
    return {
      cause,
      files,
      plan: typeof data.plan === 'string' ? data.plan.trim() : '',
      tests,
      confidence,
    };
  }
  return null;
}

// Разбор ещё годится как подсказка: код не менялся с момента разбора.
// Пустой sha (не смогли прочитать) — считаем свежим: перепроверка всё равно
// входит в задание правки.
export function analysisFresh(analysis, sha) {
  if (!analysis || typeof analysis !== 'object' || !analysis.cause) return false;
  const at = String(analysis.sha || '');
  const now = String(sha || '');
  if (!at || !now) return true;
  return at === now;
}

// Разбор как подсказка в задании пачки: коротко, по делу, с честной пометкой,
// если код с тех пор менялся.
export function analysisBrief(report, sha) {
  const analysis = report && report.analysis;
  if (!analysis || typeof analysis !== 'object' || !analysis.cause) return '';
  const fresh = analysisFresh(analysis, sha);
  const lines = [`Заранее найденная причина: ${analysis.cause}`];
  if (analysis.files && analysis.files.length) lines.push('Файлы: ' + analysis.files.join(', '));
  if (analysis.plan) lines.push('План правки: ' + analysis.plan);
  if (analysis.tests && analysis.tests.length) lines.push('Тесты: ' + analysis.tests.join(', '));
  lines.push(fresh
    ? 'Код с тех пор не менялся — можно начинать с этого места, но проверь глазами.'
    : 'Код с момента разбора изменился — перепроверь место, а не доверяй слепо.');
  return lines.join('\n');
}

// Готова ли жалоба к правке без повторного разбора: разбор есть, причина
// найдена, код с момента разбора не менялся. Это ответ на вопрос владельца
// 05.12.2026: «разбор идёт заранее, а при запуске задачи сразу правки».
export function analysisReady(report, sha) {
  return analysisFresh(report && report.analysis, sha);
}

// Сколько попыток разбора делаем: две. Дальше жалоба просто ждёт запуска, как
// раньше, — фон не должен крутить одну и ту же нерешаемую жалобу каждую минуту.
export const ANALYSIS_MAX_TRIES = 2;

// Разбор, который «завис» (сессия умерла, ответа нет), закрывается провалом
// через 20 минут: это в разы дольше обычного разбора (2–4 минуты).
export const ANALYSIS_STALE_MS = 20 * 60 * 1000;

export function analysisStale(startedAt, now = Date.now()) {
  const at = Number(startedAt) || 0;
  return at > 0 && Number(now) - at > ANALYSIS_STALE_MS;
}
