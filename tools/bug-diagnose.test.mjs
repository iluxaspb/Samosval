// Юнит-тесты чистых функций службы проверки жалоб: без сети, базы и docker.
// Запуск: node --test tools/bug-diagnose.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAiAnswer, buildMatches, parseDockerEnv, moscowStamp,
  formatStep, channelLabel, formatReport, buildMarkdown, stepGroup, saveResult, askGateway,
} from './bug-diagnose.mjs';
import {normalizeText} from './bug-groups.mjs';
import {SIGHTS_TOKENS, CLOSE_TOKENS, GROUP_TOKENS} from './bug-understand.mjs';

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

// ───────────────────── склейка похожих жалоб на фейковой базе ─────────────────────
// Настоящая база не нужна: проверяем, какие запросы делает шаг склейки и что
// попадает в группу. Фейковый клиент узнаёт запрос по образцу SQL, а не по
// порядку вызовов — так тест не сломается от лишнего служебного запроса.
function cmpReports(a, b) {
  const diff = new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
  if (diff) return diff;
  return String(a.report_id) <= String(b.report_id) ? -1 : 1;
}

function makeDb({reports = [], groups = []} = {}) {
  const reportRows = new Map(reports.map((row) => [row.report_id, {...row}]));
  const groupRows = new Map(groups.map((row) => [row.group_id, {...row}]));
  const calls = [];

  const numberIn = (row) => [...reportRows.values()]
    .filter((other) => other.workspace_id === row.workspace_id && cmpReports(other, row) <= 0).length;

  const client = {
    calls,
    async query(sql, params = []) {
      calls.push({sql, params});
      const text = sql.replace(/\s+/g, ' ').trim();
      if (/^(BEGIN|COMMIT|SAVEPOINT|RELEASE|ROLLBACK)/.test(text)) return {rows: [], rowCount: 0};

      // Отбор похожих: неархивные проверенные и новые жалобы этого пространства,
      // кроме самой жалобы. Группу не фильтруем — пусть код сам проверяет, что
      // она открыта (это и есть предмет теста).
      if (text.includes('LEFT JOIN bug_groups g')) {
        const [workspace, selfId] = params;
        const rows = [...reportRows.values()]
          .filter((row) => row.workspace_id === workspace && row.report_id !== selfId)
          .filter((row) => ['checked', 'new'].includes(row.status))
          .sort(cmpReports)
          .map((row) => {
            const group = row.group_id ? groupRows.get(row.group_id) : null;
            return {
              ...row,
              number: numberIn(row),
              group_status: group?.status ?? null,
              group_lead_report_id: group?.lead_report_id ?? null,
            };
          });
        return {rows, rowCount: rows.length};
      }

      if (text.startsWith('SELECT lead_report_id, status FROM bug_groups')) {
        const [workspace, groupId] = params;
        const group = groupRows.get(groupId);
        const rows = group && group.workspace_id === workspace
          ? [{lead_report_id: group.lead_report_id, status: group.status}] : [];
        return {rows, rowCount: rows.length};
      }

      // Общий вердикт группы: читаем прежний вывод (с блокировкой строки) и
      // участников, чтобы понять, добавила ли новая жалоба что-то новое.
      if (text.startsWith('SELECT verdict FROM bug_groups')) {
        const [workspace, groupId] = params;
        const group = groupRows.get(groupId);
        const rows = group && group.workspace_id === workspace
          ? [{verdict: group.verdict ?? null}] : [];
        return {rows, rowCount: rows.length};
      }

      if (text.startsWith('SELECT r.report_id, r.message')) {
        const [workspace, groupId] = params;
        const rows = [...reportRows.values()]
          .filter((row) => row.workspace_id === workspace && row.group_id === groupId && row.archived_at == null)
          .sort(cmpReports)
          .map((row) => ({...row, number: numberIn(row)}));
        return {rows, rowCount: rows.length};
      }

      if (text.startsWith('UPDATE bug_groups SET verdict')) {
        const [workspace, groupId, verdictJson] = params;
        const group = groupRows.get(groupId);
        if (!group || group.workspace_id !== workspace) return {rows: [], rowCount: 0};
        group.verdict = JSON.parse(verdictJson);
        group.updated_at = 'now';
        return {rows: [], rowCount: 1};
      }

      if (text.startsWith('INSERT INTO bug_groups')) {
        const [workspace, groupId, leadId] = params;
        if (!groupRows.has(groupId)) {
          groupRows.set(groupId, {workspace_id: workspace, group_id: groupId, lead_report_id: leadId, status: 'open'});
        }
        return {rows: [], rowCount: 1};
      }

      if (text.startsWith('UPDATE bug_groups SET lead_report_id')) {
        const [workspace, groupId] = params;
        const group = groupRows.get(groupId);
        if (!group || group.workspace_id !== workspace) return {rows: [], rowCount: 0};
        const members = [...reportRows.values()]
          .filter((row) => row.workspace_id === workspace && row.group_id === groupId)
          .sort(cmpReports);
        if (members.length) group.lead_report_id = members[0].report_id;
        group.updated_at = 'now';
        return {rows: [{lead_report_id: group.lead_report_id}], rowCount: 1};
      }

      if (text.startsWith('UPDATE bug_groups SET updated_at')) {
        const [, groupId] = params;
        const group = groupRows.get(groupId);
        if (group) group.updated_at = 'now';
        return {rows: [], rowCount: group ? 1 : 0};
      }

      if (text.startsWith('UPDATE bug_reports SET group_id')) {
        const [workspace, reportId, groupId] = params;
        const row = reportRows.get(reportId);
        if (row && row.workspace_id === workspace) row.group_id = groupId;
        return {rows: [], rowCount: row ? 1 : 0};
      }

      if (text.startsWith('UPDATE bug_reports SET duplicate_of')) {
        const [, reportId, leadId] = params;
        const row = reportRows.get(reportId);
        if (row) row.duplicate_of = leadId;
        return {rows: [], rowCount: row ? 1 : 0};
      }

      if (text.startsWith("UPDATE bug_reports SET status='checked'")) {
        const [, reportId, severity, value, diagnosisJson] = params;
        const row = reportRows.get(reportId);
        if (row) {
          row.status = 'checked';
          row.severity = severity;
          row.value_score = value;
          row.diagnosis = JSON.parse(diagnosisJson);
        }
        return {rows: [], rowCount: row ? 1 : 0};
      }

      // Шаги, DELETE и отметка о живости службы на исход теста не влияют.
      return {rows: [], rowCount: 0};
    },
    release() {},
  };

  return {client, calls, reports: reportRows, groups: groupRows};
}

const groupReport = (over = {}) => ({
  workspace_id: 'ws',
  report_id: 'r1',
  number: 1,
  status: 'checked',
  screen: 'line',
  screen_title: 'Линия',
  category: 'bug',
  severity: 'medium',
  message: 'при закрытии смены не сохраняется табель рейсов на линии',
  expected: '',
  tech: {},
  diagnosis: {verdict: 'confirmed', cause: 'рейсы пропадают после закрытия смены', files: ['working-test/source/line.js']},
  created_at: '2026-12-01T17:00:00Z',
  group_id: null,
  duplicate_of: null,
  ...over,
});

// Диагноз проверяемой жалобы: место в коде нужно склейке, чтобы решить, что
// это одна задача.
const selfDiagnosis = (over = {}) => ({
  verdict: 'confirmed', severity: 'medium', value: 3, cause: 'не сохраняется',
  next_step: 'проверить сохранение', files: ['working-test/source/line.js'],
  steps: [], ...over,
});

const askSame = () => async () => '{"same":true,"why":"общее место в коде"}';

test('склейка: две похожие жалобы — одна группа, ведущая более старая', async () => {
  const older = groupReport({report_id: 'r1', number: 1});
  const self = groupReport({report_id: 'r2', number: 2, status: 'new', created_at: '2026-12-01T18:00:00Z'});
  const db = makeDb({reports: [older, self]});

  const step = await stepGroup(self, selfDiagnosis(), db.client, 'ws', {ask: askSame()});

  assert.equal(step.ok, true);
  assert.equal(step.detail, 'вместе с №1');
  const groupId = db.reports.get('r1').group_id;
  assert.ok(groupId, 'у старой жалобы появилась группа');
  assert.equal(db.reports.get('r2').group_id, groupId, 'обе жалобы в одной группе');
  assert.equal(db.groups.size, 1);
  const group = [...db.groups.values()][0];
  assert.equal(group.lead_report_id, 'r1', 'ведущая — более старая жалоба');
  assert.equal(group.status, 'open');
});

test('склейка: битый ответ модели — группы нет, но проверка всё равно «проверено»', async () => {
  const older = groupReport({report_id: 'r1', number: 1});
  const self = groupReport({report_id: 'r2', number: 2, status: 'new', created_at: '2026-12-01T18:00:00Z'});
  const db = makeDb({reports: [older, self]});
  const pool = {async connect() { return db.client; }};
  const steps = [];
  const diagnosis = selfDiagnosis();

  await saveResult(pool, 'ws', self, steps, diagnosis, {ask: async () => 'мусор'});

  const step = steps.find((row) => row.stage === 'склейка');
  assert.equal(step.ok, false);
  assert.match(step.detail, /склейка не удалась/);
  assert.equal(db.reports.get('r1').group_id, null);
  assert.equal(db.reports.get('r2').group_id, null);
  assert.equal(db.groups.size, 0);
  assert.equal(db.reports.get('r2').status, 'checked', 'сбой склейки не отменяет проверку');
  assert.equal(diagnosis.steps.at(-1).stage, 'склейка', 'шаг попал в журнал диагноза');
});

test('склейка: критическая жалоба и предложение не склеиваются, модель не спрашиваем', async () => {
  const self = groupReport({report_id: 'r2', number: 2, status: 'new', category: 'critical',
    created_at: '2026-12-01T18:00:00Z'});
  const other = groupReport({report_id: 'r1', number: 1, category: 'suggestion'});
  const db = makeDb({reports: [self, other]});
  let asked = 0;

  const step = await stepGroup(self, selfDiagnosis(), db.client, 'ws', {
    ask: async () => { asked += 1; return '{"same":true,"why":"x"}'; },
  });

  assert.equal(asked, 0, 'при явном отказе модель не спрашивают');
  assert.equal(step.ok, false);
  assert.equal(step.detail, 'похожих не нашлось');
  assert.equal(db.reports.get('r1').group_id, null);
  assert.equal(db.reports.get('r2').group_id, null);
});

test('склейка: почти дословный дубль — duplicate_of ведущей, обе в одной группе', async () => {
  const message = 'при закрытии смены не сохраняется табель рейсов на линии';
  const older = groupReport({report_id: 'r1', number: 1, message});
  const self = groupReport({report_id: 'r2', number: 2, status: 'new', message: `${message}!`,
    created_at: '2026-12-01T18:00:00Z'});
  const db = makeDb({reports: [older, self]});

  const step = await stepGroup(self, selfDiagnosis(), db.client, 'ws', {ask: askSame()});

  assert.equal(step.ok, true);
  assert.equal(db.reports.get('r2').duplicate_of, 'r1', 'дубль ссылается на ведущую');
  assert.equal(db.reports.get('r1').group_id, db.reports.get('r2').group_id);
});

test('склейка: жалоба из закрытой группы не пополняется', async () => {
  const fixed = {workspace_id: 'ws', group_id: 'g1', lead_report_id: 'r0', status: 'fixed'};
  const other = groupReport({report_id: 'r1', number: 1, group_id: 'g1'});
  const self = groupReport({report_id: 'r2', number: 2, status: 'new', created_at: '2026-12-01T18:00:00Z'});
  const db = makeDb({reports: [other, self], groups: [fixed]});
  let asked = 0;

  const step = await stepGroup(self, selfDiagnosis(), db.client, 'ws', {
    ask: async () => { asked += 1; return '{"same":true,"why":"x"}'; },
  });

  assert.equal(asked, 0);
  assert.equal(step.ok, false);
  assert.equal(db.reports.get('r2').group_id, null);
  assert.equal(db.reports.get('r1').group_id, 'g1', 'состав закрытой группы не меняется');
  assert.equal(db.groups.get('g1').status, 'fixed');
});

test('склейка: жалоба входит в уже открытую группу, ведущая — самая старая', async () => {
  const open = {workspace_id: 'ws', group_id: 'g1', lead_report_id: 'r0', status: 'open'};
  const other = groupReport({report_id: 'r1', number: 1, group_id: 'g1'});
  const self = groupReport({report_id: 'r2', number: 2, status: 'new', created_at: '2026-12-01T18:00:00Z'});
  const db = makeDb({reports: [other, self], groups: [open]});

  const step = await stepGroup(self, selfDiagnosis(), db.client, 'ws', {ask: askSame()});

  assert.equal(step.ok, true);
  assert.equal(db.reports.get('r2').group_id, 'g1');
  assert.equal(db.groups.size, 1, 'второй группы не создаём');
  // Ведущая пересчитывается по фактическому составу: r0 в группе нет, самая
  // старая — r1. Карточка должна показывать номер реальной жалобы.
  assert.equal(db.groups.get('g1').lead_report_id, 'r1');
});

// Владелец ищет жалобу по номеру ведущей. Если в открытую группу вошла жалоба
// старше прежней ведущей, номер обязан переехать — иначе карточка показывает
// не самую старую жалобу темы.
test('склейка: вошедшая жалоба старше ведущей — ведущая переезжает', async () => {
  const open = {workspace_id: 'ws', group_id: 'g1', lead_report_id: 'r2', status: 'open'};
  const other = groupReport({report_id: 'r2', number: 2, group_id: 'g1', created_at: '2026-12-01T20:00:00Z'});
  const self = groupReport({report_id: 'r1', number: 1, status: 'new', created_at: '2026-12-01T10:00:00Z'});
  const db = makeDb({reports: [other, self], groups: [open]});

  const step = await stepGroup(self, selfDiagnosis(), db.client, 'ws', {ask: askSame()});

  assert.equal(step.ok, true);
  assert.equal(db.reports.get('r1').group_id, 'g1');
  assert.equal(db.groups.get('g1').lead_report_id, 'r1', 'ведущая — самая старая жалоба группы');
});

// Миграция 044 могла ещё не выполниться, либо база моргнула: падение SQL в
// склейке не должно отменять проверку — жалоба сохраняется отдельной.
test('склейка: упавший SQL не отменяет проверку', async () => {
  const self = groupReport({report_id: 'r2', number: 2, status: 'new', created_at: '2026-12-01T18:00:00Z'});
  const db = makeDb({reports: [self, groupReport({report_id: 'r1', number: 1})]});
  const broken = {
    calls: [],
    async query(sql, params = []) {
      if (sql.includes('bug_groups')) throw new Error('relation "bug_groups" does not exist');
      return db.client.query(sql, params);
    },
    release() {},
  };
  const pool = {async connect() { return broken; }};
  const steps = [];
  const diagnosis = selfDiagnosis();

  await saveResult(pool, 'ws', self, steps, diagnosis, {ask: askSame()});

  const step = steps.find((row) => row.stage === 'склейка');
  assert.equal(step.ok, false);
  assert.match(step.detail, /склейка не удалась: relation "bug_groups"/);
  assert.equal(db.reports.get('r2').status, 'checked', 'проверка всё равно сохранилась');
  assert.equal(db.reports.get('r2').group_id, null);
});

// Место в коде сохраняется в диагнозе: без него склейка сравнивала бы только
// текст, а «одна ли это задача» решается по общему файлу.
test('диагноз хранит найденные файлы для склейки', async () => {
  const self = groupReport({report_id: 'r2', number: 2, status: 'new'});
  const db = makeDb({reports: [self]});
  const pool = {async connect() { return db.client; }};
  const diagnosis = selfDiagnosis({files: ['working-test/source/line.js']});

  await saveResult(pool, 'ws', self, [], diagnosis, {group: false});

  assert.deepEqual(db.reports.get('r2').diagnosis.files, ['working-test/source/line.js']);
  assert.deepEqual(diagnosis.files, ['working-test/source/line.js']);
});

// Потолок вопросов модели: ответ идёт до 30 с, и очередь из десятков жалоб не
// должна держать транзакцию минутами. Остальные жалобы останутся отдельными.
// Вопрос про вердикт группы считаем отдельно: он задаётся не больше одного
// раза на каждое вступление, а не в общий потолок сравнений.
test('склейка: не больше шести вопросов модели за проход', async () => {
  const others = Array.from({length: 9}, (_, i) => groupReport({
    report_id: `r${i + 1}`, number: i + 1, created_at: `2026-12-01T1${i}:00:00Z`,
  }));
  const self = groupReport({report_id: 'r20', number: 20, status: 'new', created_at: '2026-12-02T10:00:00Z'});
  const db = makeDb({reports: [...others, self]});
  let asked = 0;
  let verdictAsked = 0;

  const step = await stepGroup(self, selfDiagnosis(), db.client, 'ws', {
    ask: async (messages) => {
      if (!messages[1].content.includes('"same"')) {
        verdictAsked += 1;
        return groupVerdictJson();
      }
      asked += 1;
      return '{"same":true,"why":"общее место в коде"}';
    },
  });

  assert.equal(asked, 6, 'девятая жалоба очереди вопросов уже не получает');
  assert.equal(verdictAsked, 1, 'тексты у всех одинаковые — вердикт пересчитан один раз');
  assert.equal(step.ok, true);
  assert.equal(step.detail.split('№').length - 1, 6, 'вместе с шестью жалобами');
  assert.equal(db.groups.size, 1, 'все вошедшие — в одной группе');
});

// ───────────────────── один общий вердикт на группу ─────────────────────
// Решение владельца 02.12.2026: вывод по группе выносится один раз по всем
// текстам вместе, а не по каждой жалобе. Ошибка вердикта не отменяет склейку:
// это разные шаги, и жалоба уже в группе.

const groupVerdictJson = (over = {}) => JSON.stringify({
  category: 'bug', severity: 'medium', cause: 'смена не сохраняется',
  next_step: 'проверить сохранение', summary: 'табель теряется при закрытии',
  ...over,
});

// Ответ на вопрос «одна ли это задача» и на вопрос про вердикт — разные
// запросы; тест различает их по требованию `"same"` в тексте.
const askWithVerdict = (verdictRaw, counts = {}) => async (messages) => {
  if (messages[1].content.includes('"same"')) return '{"same":true,"why":"общее место в коде"}';
  counts.verdict = (counts.verdict || 0) + 1;
  return verdictRaw;
};

test('вердикт группы: после склейки появляется общий вывод с учтёнными текстами', async () => {
  const older = groupReport({report_id: 'r1', number: 1});
  const self = groupReport({report_id: 'r2', number: 2, status: 'new', created_at: '2026-12-01T18:00:00Z'});
  const db = makeDb({reports: [older, self]});
  const counts = {};

  const step = await stepGroup(self, selfDiagnosis(), db.client, 'ws', {ask: askWithVerdict(groupVerdictJson(), counts)});

  assert.equal(step.ok, true);
  assert.equal(counts.verdict, 1, 'вердикт спросили один раз');
  const group = [...db.groups.values()][0];
  assert.equal(group.verdict.category, 'bug');
  assert.equal(group.verdict.severity, 'medium');
  assert.equal(group.verdict.cause, 'смена не сохраняется');
  assert.equal(group.verdict.summary, 'табель теряется при закрытии');
  // Учтённые тексты хранятся нормализованными: по ним решается, нужен ли
  // пересчёт при следующей жалобе.
  assert.deepEqual(group.verdict.texts, [normalizeText(older.message), normalizeText(self.message)]);
  assert.equal(typeof group.verdict.at, 'string', 'время выноса вердикта сохранено');
});

test('вердикт группы: жалоба-дубль не пересчитывает вердикт', async () => {
  const message = 'при закрытии смены не сохраняется табель рейсов на линии';
  const verdict = {
    category: 'bug', severity: 'medium', cause: 'прежняя причина', next_step: 'y',
    summary: 'z', texts: [normalizeText(message)], at: '2026-12-01T17:30:00.000Z',
  };
  const open = {workspace_id: 'ws', group_id: 'g1', lead_report_id: 'r1', status: 'open', verdict};
  const other = groupReport({report_id: 'r1', number: 1, group_id: 'g1', message});
  const self = groupReport({report_id: 'r2', number: 2, status: 'new', message: `${message}!`,
    created_at: '2026-12-01T18:00:00Z'});
  const db = makeDb({reports: [other, self], groups: [open]});
  const counts = {verdict: 0};

  const step = await stepGroup(self, selfDiagnosis(), db.client, 'ws', {ask: askWithVerdict(groupVerdictJson(), counts)});

  assert.equal(step.ok, true);
  assert.equal(db.reports.get('r2').group_id, 'g1');
  assert.equal(counts.verdict, 0, 'тот же текст — вердикт не пересчитываем');
  assert.equal(db.groups.get('g1').verdict.cause, 'прежняя причина');
});

test('вердикт группы: новая жалоба с новым текстом — пересчёт', async () => {
  const verdict = {
    category: 'bug', severity: 'medium', cause: 'прежняя причина', next_step: 'y',
    summary: 'z', texts: [normalizeText('совсем другой текст')], at: '2026-12-01T17:30:00.000Z',
  };
  const open = {workspace_id: 'ws', group_id: 'g1', lead_report_id: 'r1', status: 'open', verdict};
  const other = groupReport({report_id: 'r1', number: 1, group_id: 'g1'});
  const self = groupReport({report_id: 'r2', number: 2, status: 'new', created_at: '2026-12-01T18:00:00Z'});
  const db = makeDb({reports: [other, self], groups: [open]});
  const counts = {};

  const step = await stepGroup(self, selfDiagnosis(), db.client, 'ws', {ask: askWithVerdict(groupVerdictJson(), counts)});

  assert.equal(step.ok, true);
  assert.equal(counts.verdict, 1, 'новый текст — один пересчёт');
  assert.equal(db.groups.get('g1').verdict.cause, 'смена не сохраняется');
  assert.equal(db.groups.get('g1').verdict.texts.length, 2, 'в вердикте оба текста группы');
});

test('вердикт группы: битый ответ модели — вердикт прежний, склейка успешна', async () => {
  const verdict = {
    category: 'bug', severity: 'medium', cause: 'прежняя причина', next_step: 'y',
    summary: 'z', texts: [normalizeText('совсем другой текст')], at: '2026-12-01T17:30:00.000Z',
  };
  const open = {workspace_id: 'ws', group_id: 'g1', lead_report_id: 'r1', status: 'open', verdict};
  const other = groupReport({report_id: 'r1', number: 1, group_id: 'g1'});
  const self = groupReport({report_id: 'r2', number: 2, status: 'new', created_at: '2026-12-01T18:00:00Z'});
  const db = makeDb({reports: [other, self], groups: [open]});

  const step = await stepGroup(self, selfDiagnosis(), db.client, 'ws', {ask: askWithVerdict('мусор')});

  assert.equal(step.ok, true, 'битый вердикт — не ошибка склейки');
  assert.equal(db.reports.get('r2').group_id, 'g1', 'жалоба всё равно в группе');
  assert.equal(db.groups.get('g1').verdict.cause, 'прежняя причина', 'вердикт не подменён мусором');
});

// ───────────────────── лента «Ход работы»: событие склейки ─────────────────────
// Владелец не заходит в OpenCode и должен видеть в ленте, что жалоба ушла в
// общую задачу с другой. Событие пишется один раз на вступление, а не на
// каждую пару участников.
const eventRows = (calls) => calls
  .filter((call) => call.sql.includes('INSERT INTO bug_events'))
  .map((call) => {
    const [workspace, reportId, reportNumber, reportTitle, kind, stage, title, detail, actorUid, actorName] = call.params;
    return {workspace, reportId, reportNumber, reportTitle, kind, stage, title, detail, actorUid, actorName};
  });

test('склейка: в ленту ушло событие grouped с номером второй жалобы', async () => {
  // Тексты разные (не дубль), но файл в диагнозе общий — склейка по коду.
  const older = groupReport({report_id: 'r1', number: 1, message: 'в конце дня исчезают рейсы из таблицы'});
  const self = groupReport({report_id: 'r2', number: 2, status: 'new', created_at: '2026-12-01T18:00:00Z'});
  const db = makeDb({reports: [older, self]});

  const step = await stepGroup(self, selfDiagnosis(), db.client, 'ws', {ask: askSame()});

  assert.equal(step.ok, true);
  const events = eventRows(db.calls);
  assert.equal(events.length, 1, 'одно событие на вступление');
  const [event] = events;
  assert.equal(event.kind, 'grouped');
  assert.equal(event.reportId, 'r2', 'событие о проверяемой жалобе');
  assert.equal(event.reportNumber, 2);
  assert.equal(event.reportTitle, self.message.slice(0, 60));
  assert.match(event.title, /^Жалоба №2 — вместе с №1$/);
  assert.equal(event.detail, 'общее место в коде', 'причина склейки видна владельцу');
  assert.equal(event.actorUid, null, 'склейку сделала автопроверка, а не человек');
  assert.equal(event.actorName, null);
});

test('склейка: несколько участников — одно событие и «и ещё N» в заголовке', async () => {
  const open = {workspace_id: 'ws', group_id: 'g1', lead_report_id: 'r1', status: 'open'};
  const others = Array.from({length: 5}, (_, i) => groupReport({
    report_id: `r${i + 1}`, number: i + 1, group_id: 'g1', created_at: `2026-12-01T1${i}:00:00Z`,
  }));
  const self = groupReport({report_id: 'r9', number: 9, status: 'new', created_at: '2026-12-02T10:00:00Z'});
  const db = makeDb({reports: [...others, self], groups: [open]});

  const step = await stepGroup(self, selfDiagnosis(), db.client, 'ws', {ask: askSame()});

  assert.equal(step.ok, true);
  const events = eventRows(db.calls);
  assert.equal(events.length, 1, 'вступление одно — событие одно, а не на каждую пару');
  // Четыре номера влезают в строку, остальные — счётчиком: иначе лента станет
  // нечитаемой на большой группе.
  assert.equal(events[0].title, 'Жалоба №9 — вместе с №1, №2, №3, №4 и ещё 1');
});

test('склейка: упавшая запись события не отменяет склейку', async () => {
  const older = groupReport({report_id: 'r1', number: 1});
  const self = groupReport({report_id: 'r2', number: 2, status: 'new', created_at: '2026-12-01T18:00:00Z'});
  const db = makeDb({reports: [older, self]});
  const flaky = {
    async query(sql, params = []) {
      if (sql.includes('INSERT INTO bug_events')) throw new Error('relation "bug_events" does not exist');
      return db.client.query(sql, params);
    },
    release() {},
  };

  const step = await stepGroup(self, selfDiagnosis(), flaky, 'ws', {ask: askSame()});

  assert.equal(step.ok, true, 'лента — удобство, а не условие склейки');
  const groupId = db.reports.get('r2').group_id;
  assert.ok(groupId, 'жалоба всё равно в группе');
  assert.equal(db.reports.get('r1').group_id, groupId);
});

test('склейка: одиночная жалоба — события grouped нет', async () => {
  const self = groupReport({report_id: 'r2', number: 2, status: 'new'});
  const db = makeDb({reports: [self]});

  const step = await stepGroup(self, selfDiagnosis(), db.client, 'ws', {ask: askSame()});

  assert.equal(step.ok, false);
  assert.equal(eventRows(db.calls).length, 0);
});

// ───────────────────── уведомление о выпуске (задача 2026-12-02) ─────────────────────
// Подтверждённая ошибка без новой сборки не исправится: решение кладётся в
// очередь push и в ленту «Ход работы» одним событием release_needed.

function outboxClient(db, {queued = true} = {}) {
  const pushes = [];
  return {
    pushes,
    async query(sql, params = []) {
      if (sql.includes('INSERT INTO bug_push_outbox')) {
        pushes.push(params);
        return {rows: queued ? [{event_key: params[1]}] : [], rowCount: queued ? 1 : 0};
      }
      return db.client.query(sql, params);
    },
    release() {}
  };
}

test('выпуск: подтверждённая ошибка ставит push и событие release_needed', async () => {
  const self = groupReport({report_id: 'r2', number: 2, status: 'new'});
  const db = makeDb({reports: [self]});
  const client = outboxClient(db);
  await saveResult({async connect() { return client; }}, 'ws', self, [], selfDiagnosis(), {group: false});

  assert.equal(client.pushes.length, 1, 'событие очереди поставлено один раз');
  const [workspace, key, title, body] = client.pushes[0];
  assert.equal(workspace, 'ws');
  assert.equal(key, 'report:r2', 'ключ события — жалоба, повтор разбора не задвоит');
  assert.equal(title, 'Нужно обновление');
  assert.match(body, /^Жалоба №2: /, 'в тексте номер и суть жалобы');

  const events = eventRows(db.calls);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'release_needed');
  assert.equal(events[0].reportId, 'r2');
  assert.match(events[0].title, /нужно обновление/);
});

test('выпуск: повторный разбор той же жалобы не ставит второе уведомление', async () => {
  const self = groupReport({report_id: 'r2', number: 2, status: 'new'});
  const db = makeDb({reports: [self]});
  // Очередь уже знает ключ: ON CONFLICT DO NOTHING не вернул строку.
  const client = outboxClient(db, {queued: false});
  await saveResult({async connect() { return client; }}, 'ws', self, [], selfDiagnosis(), {group: false});

  assert.equal(client.pushes.length, 1, 'попытка была');
  assert.equal(eventRows(db.calls).length, 0, 'второй строки в ленте нет');
});

test('выпуск: неуверенный вердикт уведомления не даёт', async () => {
  const self = groupReport({report_id: 'r3', number: 3, status: 'new'});
  const db = makeDb({reports: [self]});
  const client = outboxClient(db);
  await saveResult({async connect() { return client; }}, 'ws', self, [], selfDiagnosis({verdict: 'unclear'}), {group: false});

  assert.equal(client.pushes.length, 0);
  assert.equal(eventRows(db.calls).length, 0);
});

test('вердикт группы: упавший SQL обновления вердикта не отменяет склейку', async () => {
  const older = groupReport({report_id: 'r1', number: 1});
  const self = groupReport({report_id: 'r2', number: 2, status: 'new', created_at: '2026-12-01T18:00:00Z'});
  const db = makeDb({reports: [older, self]});
  const flaky = {
    async query(sql, params = []) {
      if (sql.replace(/\s+/g, ' ').trim().startsWith('UPDATE bug_groups SET verdict')) {
        throw new Error('column "verdict" does not exist');
      }
      return db.client.query(sql, params);
    },
    release() {},
  };

  const step = await stepGroup(self, selfDiagnosis(), flaky, 'ws', {ask: askWithVerdict(groupVerdictJson())});

  assert.equal(step.ok, true, 'ошибка вердикта не отменяет склейку');
  assert.equal(db.reports.get('r2').group_id, db.reports.get('r1').group_id, 'обе жалобы в одной группе');
  const group = [...db.groups.values()][0];
  assert.equal(group.verdict, undefined, 'вердикт не записан, но группа цела');
});

// ───────────────────── буфер обдумывания (статус mulling) ─────────────────────
// Решение владельца 02.12.2026: пока модель не поняла жалобу, она не
// прикрепляется к группе и не получает вердикт. Для этого жалоба на время
// разбора уходит в 'mulling', а брошенные 'mulling'/'checking' возвращаются в
// очередь — иначе упавший процесс оставил бы её висеть навсегда.

// Небольшая подделка пула: запоминает SQL и позволяет проверить, какой статус
// выставлен жалобе. Никакой базы — только те строки, что дал тест.
function bufferPool(rows = []) {
  const calls = [];
  const state = new Map(rows.map((row) => [row.report_id, row.status]));
  const client = {
    calls,
    async query(sql, params = []) {
      const text = sql.replace(/\s+/g, ' ').trim();
      calls.push({sql: text, params});
      if (text.startsWith('SELECT')) {
        return {rows: rows.filter((row) => row.status === 'new').slice(0, 1), rowCount: 0};
      }
      if (text.startsWith('UPDATE bug_reports SET status=')) {
        const match = text.match(/SET status='([a-z]+)'/);
        const next = match ? match[1] : null;
        const statuses = text.match(/status IN \(([^)]+)\)/);
        const allowed = statuses ? statuses[1].split(',').map((part) => part.trim().replace(/'/g, '')) : null;
        // report_id=$2 — обновление одной жалобы; иначе (без условия) — все.
        const single = text.includes('report_id=$2') ? params[1] : null;
        let touched = 0;
        for (const [id, current] of state) {
          if (single && id !== single) continue;
          if (allowed && !allowed.includes(current)) continue;
          state.set(id, next);
          touched += 1;
        }
        return {rows: [], rowCount: touched};
      }
      return {rows: [], rowCount: 0};
    },
    release() {},
  };
  return {pool: {async connect() { return client; }}, client, state, calls};
}

test('буфер: claimReport берёт новую жалобу и сразу ставит mulling', async () => {
  const {claimReport} = await import('./bug-diagnose.mjs');
  const {pool, state, calls} = bufferPool([{report_id: 'r1', status: 'new', category: 'bug'}]);

  const report = await claimReport(pool, 'ws');

  assert.equal(report.report_id, 'r1');
  assert.equal(state.get('r1'), 'mulling', 'пока идёт разбор — «обдумывается»');
  const update = calls.find((call) => call.sql.startsWith('UPDATE bug_reports SET status='));
  assert.ok(update.sql.includes("status='mulling'"));
});

test('буфер: новых жалоб нет — claimReport возвращает null и не трогает статусы', async () => {
  const {claimReport} = await import('./bug-diagnose.mjs');
  const {pool, state, calls} = bufferPool([{report_id: 'r1', status: 'checked'}]);

  const report = await claimReport(pool, 'ws');

  assert.equal(report, null);
  assert.equal(state.get('r1'), 'checked');
  assert.equal(calls.some((call) => call.sql.startsWith('UPDATE')), false);
});

test('буфер: requeueStale возвращает в очередь и mulling, и checking', async () => {
  const {requeueStale} = await import('./bug-diagnose.mjs');
  const {pool, state, calls} = bufferPool([
    {report_id: 'r1', status: 'mulling'},
    {report_id: 'r2', status: 'checking'},
    {report_id: 'r3', status: 'checked'},
  ]);
  const client = await pool.connect();

  await requeueStale({async query(sql, params) { return client.query(sql, params); }}, 'ws');

  assert.equal(state.get('r1'), 'new', 'брошенное обдумывание вернулось в очередь');
  assert.equal(state.get('r2'), 'new', 'старое «проверяется» тоже вернулось');
  assert.equal(state.get('r3'), 'checked', 'проверенные не трогаем');
  const sql = calls[0].sql;
  assert.ok(sql.includes("status IN ('mulling','checking')"));
  assert.ok(sql.includes("interval '15 minutes'"), 'порог зависания не потерян');
});

test('буфер: releaseReport снимает и mulling, и checking — жалоба не застревает', async () => {
  const {releaseReport} = await import('./bug-diagnose.mjs');
  const {pool, state, calls} = bufferPool([
    {report_id: 'r1', status: 'mulling'},
    {report_id: 'r2', status: 'checking'},
    {report_id: 'r3', status: 'checked'},
  ]);
  const client = await pool.connect();

  await releaseReport({async query(sql, params) { return client.query(sql, params); }}, 'ws', 'r1');

  assert.equal(state.get('r1'), 'new');
  assert.equal(state.get('r2'), 'checking', 'чужая жалоба не тронута');
  assert.equal(state.get('r3'), 'checked');
  assert.ok(calls[0].sql.includes("status IN ('mulling','checking')"));
});

// ───────────────────── разбор пачкой за проход ─────────────────────
// Раньше проход брал ровно одну новую жалобу. Теперь за проход разбирается
// пачка (до PASS_LIMIT), а ошибка одной жалобы не мешает остальным: она
// возвращается в очередь, а проход идёт дальше.

// Фейковый пул для прохода: помнит статусы жалоб и отвечает на запросы захвата
// и возврата в очередь. Проверка и сохранение подменяются тестом — база и
// модель здесь не нужны.
function passPool(rows = []) {
  const state = new Map(rows.map((row) => [row.report_id, {...row}]));
  const calls = [];
  const query = async (sql, params = []) => {
    const text = sql.replace(/\s+/g, ' ').trim();
    calls.push({sql: text, params});
    if (/^(BEGIN|COMMIT|ROLLBACK)/.test(text)) return {rows: [], rowCount: 0};

    // Захват новой жалобы: самая старая, кроме уже упавших в этом проходе.
    if (text.startsWith('SELECT report_id, uid')) {
      const [workspace, exclude = []] = params;
      const next = [...state.values()]
        .filter((row) => row.workspace_id === workspace && row.status === 'new' && !exclude.includes(row.report_id))
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at) || String(a.report_id).localeCompare(String(b.report_id)))[0];
      return {rows: next ? [{...next}] : [], rowCount: next ? 1 : 0};
    }

    // Номер жалобы для человека — в тесте не важен.
    if (text.includes('AS number')) return {rows: [{number: 1}], rowCount: 1};

    if (text.startsWith("UPDATE bug_reports SET status='mulling'")) {
      const row = state.get(params[1]);
      if (row) row.status = 'mulling';
      return {rows: [], rowCount: row ? 1 : 0};
    }
    if (text.startsWith("UPDATE bug_reports SET status='new'")) {
      const row = state.get(params[1]);
      if (row) row.status = 'new';
      return {rows: [], rowCount: row ? 1 : 0};
    }
    return {rows: [], rowCount: 0};
  };
  return {
    calls,
    state,
    pool: {query, async connect() { return {query, release() {}}; }},
  };
}

const passReport = (id, over = {}) => ({
  workspace_id: 'ws', report_id: id, number: Number(id.slice(1)), status: 'new',
  category: 'bug', screen: 'line', author_role: 'master',
  created_at: `2026-12-02T10:0${Number(id.slice(1)) % 10}:00Z`, ...over,
});

// Проверка и сохранение подменяются: важно, сколько жалоб проход взял и в каком
// они остались статусе, а не сам разбор.
const passChecks = async () => ({
  steps: [], mulls: [],
  diagnosis: {verdict: 'confirmed', severity: 'low', value: 1, files: [], steps: []},
});
const passSave = (db) => async (pool, workspace, report) => {
  const row = db.state.get(report.report_id);
  if (row?.fail) throw new Error('сохранение упало');
  if (row) row.status = 'checked';
};

test('разбор пачкой: за один проход разбираются все новые жалобы, а не одна', async () => {
  const {diagnosePass} = await import('./bug-diagnose.mjs');
  const db = passPool([passReport('r1'), passReport('r2'), passReport('r3')]);

  const result = await diagnosePass(db.pool, 'ws', {check: passChecks, save: passSave(db)});

  assert.equal(result.checked, 3, 'разобраны все три жалобы за проход');
  assert.deepEqual([...db.state.values()].map((row) => row.status), ['checked', 'checked', 'checked']);
  assert.equal(db.calls.filter((call) => call.sql.startsWith('SELECT report_id, uid')).length, 4,
    'три захвата и один пустой в конце');
});

test('разбор пачкой: предел прохода не даёт разбирать больше лимита', async () => {
  const {diagnosePass} = await import('./bug-diagnose.mjs');
  const rows = Array.from({length: 7}, (_, i) => passReport(`r${i + 1}`));
  const db = passPool(rows);

  const result = await diagnosePass(db.pool, 'ws', {limit: 5, check: passChecks, save: passSave(db)});

  assert.equal(result.checked, 5, 'за проход — не больше пяти жалоб');
  const statuses = [...db.state.values()].map((row) => row.status);
  assert.equal(statuses.filter((status) => status === 'checked').length, 5);
  assert.equal(statuses.filter((status) => status === 'new').length, 2, 'остальные ждут следующего прохода');
});

test('разбор пачкой: ошибка на одной жалобе не мешает разобрать следующие', async () => {
  const {diagnosePass} = await import('./bug-diagnose.mjs');
  const db = passPool([
    passReport('r1', {fail: true}),
    passReport('r2'),
    passReport('r3'),
  ]);

  const result = await diagnosePass(db.pool, 'ws', {check: passChecks, save: passSave(db)});

  assert.equal(result.checked, 2, 'две жалобы разобраны');
  assert.equal(result.failed, 1, 'одна упала');
  assert.equal(db.state.get('r1').status, 'new', 'упавшая жалоба вернулась в очередь');
  assert.equal(db.state.get('r2').status, 'checked');
  assert.equal(db.state.get('r3').status, 'checked');
  assert.equal(db.calls.filter((call) => call.sql.startsWith('SELECT report_id, uid')).length, 4,
    'упавшую жалобу повторно не берём — она не крутится до предела');
});

// ---------- жалоба №53: обрезанный ответ модели — не «модель не дала ответа» ----------

test('шлюз: ответ, обрезанный по лимиту токенов, повторяется с запасом', async () => {
  // В ответе шлюза скрытые рассуждения модели входят в max_tokens
  // (completion_thinking_tokens). При 400 токенах на «прицел» рассуждения
  // съедали больше половины, JSON обрывался посреди строки, разбор писал
  // «ответ не разобрался как JSON», а карточка — «модель не дала ответа»
  // (жалоба №53, 05.12.2026). Обрезанный ответ нужно переспросить, а не
  // выбрасывать.
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.max_tokens);
    const cut = calls.length === 1;
    const content = cut
      ? '{"candidates":[{"element":"bug-admin-card","why":"обрезано на середине'
      : '{"candidates":[{"element":"bug-admin-card","why":"полный ответ"}]}';
    return {ok: true, json: async () => ({choices: [{message: {content}, finish_reason: cut ? 'length' : 'stop'}]})};
  };
  const raw = await askGateway([{role: 'user', content: 'разбери'}], 400, 5000, {fetchImpl, key: 'test-key'});
  assert.equal(calls.length, 2, 'обрезанный ответ переспрошен один раз');
  assert.ok(calls[1] > calls[0], 'повтор идёт с большим запасом токенов');
  assert.match(raw, /полный ответ/, 'возвращается полный ответ, а не обрезанный');
});

test('шлюз: два обрезанных ответа подряд дают честную причину, а не пустоту', async () => {
  // Если запаса не хватило и повтор тоже обрезан, шаг обязан сказать
  // «ответ обрезан по лимиту», чтобы причина была видна в карточке.
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({choices: [{message: {content: '{"candidates":[{"element":"x"'}, finish_reason: 'length'}]}),
  });
  await assert.rejects(
    () => askGateway([{role: 'user', content: 'разбери'}], 400, 5000, {fetchImpl, key: 'test-key'}),
    /обрезан/,
    'причина отказа называет обрезку по лимиту',
  );
});

test('разбор: запас токенов учитывает скрытые рассуждения модели', () => {
  // Рассуждения модели тратят тот же лимит, что и ответ: на «прицел» и
  // «разбор» нужен запас, иначе JSON снова оборвётся (жалоба №53).
  assert.ok(SIGHTS_TOKENS >= 900, 'на «прицел» не меньше 900 токенов, сейчас ' + SIGHTS_TOKENS);
  assert.ok(CLOSE_TOKENS >= 1600, 'на «разбор» не меньше 1600 токенов, сейчас ' + CLOSE_TOKENS);
  assert.ok(GROUP_TOKENS >= 500, 'на «одна ли это задача» не меньше 500 токенов, сейчас ' + GROUP_TOKENS);
});
