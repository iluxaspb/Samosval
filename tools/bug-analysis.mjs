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

// Путь из разбора приходит с номерами строк («файл.js:91-95»). Для отпечатка
// нужен сам файл: иначе один и тот же файл считался бы разными.
export function analysisFilePath(entry) {
  return String(entry || '').replace(/:\d+(?:-\d+)?$/, '').trim();
}

// Файлы разбора без повторов и номеров строк.
export function analysisFiles(analysis) {
  const list = analysis && Array.isArray(analysis.files) ? analysis.files : [];
  return [...new Set(list.map(analysisFilePath).filter(Boolean))];
}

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
export function preanalysisTask(report, {address = '', sha = '', agents = 1, refresh = null} = {}) {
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
  if (refresh) {
    lines.push('',
      'Это обновление уже сделанного разбора: причина была найдена раньше, но файлы её кода с тех пор менялись.',
      `Старая причина: ${refresh.cause || '—'}`,
      refresh.plan ? `Старый план: ${refresh.plan}` : '',
      Array.isArray(refresh.files) && refresh.files.length ? 'Файлы: ' + refresh.files.join(', ') : '');
  }
  if (refresh) {
    lines.push('',
      'Разбор делай так:',
      '1) Сначала проверь место сам: прочитай файлы из старой причины и реши, жива ли она в текущем коде.',
      '2) Если причина подтверждается — обнови план правки под текущий код.',
      '3) Субагента explore запускай только если старая причина не подтвердилась: тогда ищи настоящую причину заново.',
      '4) Ответь итоговым json-блоком по проверенной причине.');
  } else {
    lines.push('',
      'Разбор делай так же, как при запуске пачки — субагентом, а не только своими глазами:',
      '1) Запусти инструмент subagent (agent: "explore") с заданием на эту жалобу: найти КОРНЕВУЮ причину,',
      '   точное место в коде (файл и строки), чем подтверждено, что именно оно, и какие тесты закрывают случай.',
      '   Дай субагенту текст жалобы и адрес из карты. Субагент ничего не меняет: только читает код.',
      `   Субагентов запускай по одному на жалобу${agents > 1 ? ` (в фоне параллельно идут ещё ${agents - 1} — это нормально)` : ''}.`,
      '2) Проверь вывод субагента сам: прочитай указанные места и убедись, что причина именно эта.',
      '   Если субагент не нашёл или ошибся — ищи дальше сам, но не угадывай по названию файла.',
      '3) Ответь итоговым json-блоком по проверенной причине.');
  }
  lines.push(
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

// Разбор ещё годится как подсказка: файлы, которые он назвал, не менялись.
//
// 05.12.2026 (жалобы №68–69): раньше сравнивали sha разбора с HEAD всего
// репозитория, и любой посторонний коммит (docs, тесты, чужая правка) делал
// разбор «устаревшим» — пачка заново поднимала разборщиков. Теперь при
// сохранении разбора считаются отпечатки именно его файлов (analysis.file_sha),
// и свежесть решается по ним. Старые разборы без отпечатков проверяются по sha,
// как раньше. Помеченный stale разбор не годится никогда.
export function analysisFresh(analysis, sha, hashes = null) {
  if (!analysis || typeof analysis !== 'object' || !analysis.cause) return false;
  if (analysis.stale === true) return false;
  const recorded = analysis.file_sha && typeof analysis.file_sha === 'object' ? analysis.file_sha : null;
  const paths = recorded ? Object.keys(recorded) : [];
  if (paths.length) {
    // Отпечатки есть, а текущих нет (сбой чтения git) — не выдаём разбор за
    // свежий: пусть пачка проверит место сама.
    if (!hashes) return false;
    // Пустой отпечаток значит «файла нет». Два пустых — это не совпадение, а
    // неизвестность: такой разбор свежим не считаем.
    return paths.every(file => Boolean(hashes[file]) && hashes[file] === recorded[file]);
  }
  const at = String(analysis.sha || '');
  const now = String(sha || '');
  if (!at || !now) return true;
  return at === now;
}

// Разбор как подсказка в задании пачки: коротко, по делу, с честной пометкой,
// если код с тех пор менялся.
export function analysisBrief(report, sha, hashes = null) {
  const analysis = report && report.analysis;
  if (!analysis || typeof analysis !== 'object' || !analysis.cause) return '';
  const fresh = analysisFresh(analysis, sha, hashes);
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
// найдена, файлы разбора не менялись. Это ответ на вопрос владельца
// 05.12.2026: «разбор идёт заранее, а при запуске задачи сразу правки».
// Провалившийся разбор готовым не считается, даже если старая причина осталась
// подсказкой после неудачного обновления.
export function analysisReady(report, sha, hashes = null) {
  if (!report || report.analysis_state === 'failed') return false;
  return analysisFresh(report.analysis, sha, hashes);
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
