import { createHash } from 'node:crypto';
import { validateGeneratedIdentifier } from './safety.mjs';

const SAMOSVAL_TEST_SPACED = "current_database() <> 'samosval_test'";
const SAMOSVAL_TEST_COMPACT = "current_database()<>'samosval_test'";
const RESERVE_COMPACT = "current_database()<>'samosval_working_test_reserve'";

const definitions = {
  '002_tabel.sql': ['1801bcf5b60497f88d6a136fc225be122ffc71bab4fcc056c87b51a0d74c7af7', SAMOSVAL_TEST_SPACED],
  '003_shift_close.sql': ['114fc3c36bf92d97c061f296b6e214263a115960198947fcbc3ccbb0d68485c2', SAMOSVAL_TEST_SPACED],
  '004_objects.sql': ['780a6df2146101ddfe407f901b06317a0b3cbfd5eb907e813eaec1440faffc07', SAMOSVAL_TEST_SPACED],
  '005_controls.sql': ['4e88b2ce46211cd519f1f32b3b5c1973b3167c7a90560575ac6105d26866f88e', SAMOSVAL_TEST_SPACED],
  '006_identity.sql': ['7d03afcfdfcfb52509880bfc9130029728623f58f5e181df37512df14285fb9a', SAMOSVAL_TEST_COMPACT],
  '007_line_history.sql': ['40e15fac6d479771317741ec926f13103446313046715b84e6679dad390a3829', SAMOSVAL_TEST_COMPACT],
  '008_workspace_services.sql': ['e6ca65cf840c35bfcb06131a77ede32b803273ac621f5607e1c3251d24333518', SAMOSVAL_TEST_COMPACT],
  '009_auxiliary.sql': ['b17238a563887a6f3a0dca4446a722f27880eaff5c35aeb427b081ac203ed10a', SAMOSVAL_TEST_COMPACT],
  '010_reports.sql': ['234dc2971215c7cea1e1014e85b5e73c1389c867543bfb78b820d8f217a503a0', SAMOSVAL_TEST_COMPACT],
  '011_backups.sql': ['45654fff53912d451069cf414fa0ef6f7393c4a1525b267a376a7ec9142e1bb3', SAMOSVAL_TEST_COMPACT],
  '012_notifications.sql': ['12903ef44ff385fbb7180c05c8867c2745019bac683b428e78f596cb9d276a36', SAMOSVAL_TEST_COMPACT],
  '013_server_control.sql': ['a327c4625bf54721368ee753d565c2bf98b5b27b073d17dea771ae16d578af29', SAMOSVAL_TEST_COMPACT],
  '018_auth_credentials.sql': ['d08aaab0ad8d011d1f832cdb45daa902279eb6bf4dcf68facc453940893de5c3', RESERVE_COMPACT],
  // 039 разрешает две тестовые базы: резервную `samosval_test` и базу тестового
  // канала `samosval_test_clean`. Замена подставляет имя временной базы вместо
  // последнего литерала — `samosval_test` остаётся, и прогон на временной базе
  // проходит.
  '039_bug_reports.sql': ['4544d4ff71126de3608fbdb4b787c02ec66b571c96efd907444f6d84e5aae90c', "current_database()<>'samosval_test_clean'"],
  // 040 — категории жалоб, тот жеguard из 039: две тестовые базы.
  '040_bug_categories.sql': ['f46bff6c6ea7491ec7b77503f389a6353154c3f448572aa97d6dbb407f8aa1bb', "current_database()<>'samosval_test_clean'"],
  // 041–043 — путь работы по жалобе, лента событий и текущий шаг; тот же
  // guard из 039.
  '041_bug_workflow.sql': ['0e4c4c6686a40cfec21fc4794299f138a71bfdd96858491f21f88eeaf496843a', "current_database()<>'samosval_test_clean'"],
  '042_bug_events.sql': ['aeab974780f89c19d23aeef122bd555f2274b80d45e3cff57bcd09241238ac9e', "current_database()<>'samosval_test_clean'"],
  '043_bug_work_stage.sql': ['f6645134f2918b552a29aea49ba160b30e8e4917ed08a7e0c0421e45f720bb97', "current_database()<>'samosval_test_clean'"],
  // 044 — администратор может быть участником смены; тот же guard из 039.
  // (Готовился как 042, но 042/043 заняли миграции ленты событий и шага работы;
  // дубль номера ломал реестр миграций — см. docs/opyt-oshibok.md.)
  '044_admin_shift_member.sql': ['a1be3e55a50704b17c5587a060bcb4a89e8f9ae6004f358067b3a1c2beaf95df', "current_database()<>'samosval_test_clean'"],
  // 045 — группы жалоб. Номер сдвинут на 045: 044 уже занят сменой администратора,
  // дубль номера ломает реестр миграций (тот же урок, что и с 044).
  '045_bug_groups.sql': ['d31ebba50c8c72f7cf001b4bc05c4faf2698ead88283073c59d7c0e6d9b02d83', "current_database()<>'samosval_test_clean'"],
  // 046 — буфер обдумывания жалоб (таблица bug_mulls).
  '046_bug_understanding.sql': ['93d9f118824ac0f08ec325aa4818e40fa1d0b3a9b88fc7687fb05f4a3a3c0306', "current_database()<>'samosval_test_clean'"],
  // 047 — комментарии владельца к жалобе (колонка bug_reports.notes).
  '047_bug_owner_notes.sql': ['95df6901ada99cc1fb688d4186061bd7710d1ac34819593300942f85957cff50', "current_database()<>'samosval_test_clean'"],
  // 048 — итерации пачечной обработки жалоб (таблица bug_batches).
  '048_bug_batches.sql': ['1c41c89332d2c3d96d9e21c405c083f686a8260d3dc00b925f8dc84f8894f0c3', "current_database()<>'samosval_test_clean'"],
  // 051 — отпечатки серверных ошибок и очередь уведомлений о выпуске. Guard
  // записан двумя `<>`, как в 039: замена подставляет имя временной базы
  // вместо последнего литерала, и на временной базе условие становится ложным.
  '051_errors_and_push.sql': ['e0b022c5e1fb09424d602c38578bc0c7ad2d5d7215929315e99221e471844166', "current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean'"],
  // 052 — пункты плана на будущее (таблица bug_plan_items) и пометки сообщений
  // plan_state/plan_item_id. Guard тот же, что у 051: две тестовые базы, замена
  // подставляет имя временной базы вместо последнего литерала.
  '052_bug_plan.sql': ['c67f07dda9a8be61d6ae7b88972e23f1820126cc06921d84820eb3eba0567c8a', "current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean'"],
  // 053 — общий durable-слот активной задачи служб жалоб (таблица
  // bug_task_lease). Guard тот же, что у 051/052: две тестовые базы, замена
  // подставляет имя временной базы вместо последнего литерала.
  '053_bug_task_lease.sql': ['f4a73889d0e7c702cddde277a8041908d9d81da5c2a0411d32040d9e3e0013ef', "current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean'"],
  // 054 — единая пауза службы жалоб (таблица bug_service_state). Guard тот же,
  // что у 051–053: две тестовые базы, замена подставляет имя временной базы
  // вместо последнего литерала.
  '054_bug_service_state.sql': ['bc9efed55c23292374ecc06e92156e25848818052bbcd8fe21492a3a2012d3cb', "current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean'"],
  // 055 — точный повтор жалобы (fingerprint/repeat_count/repeats) и карантин
  // шума (таблица bug_quarantine, пометка bug_reports.quarantined_at). Guard
  // тот же, что у 051–054: две тестовые базы, замена подставляет имя временной
  // базы вместо последнего литерала.
  '055_bug_dedupe_quarantine.sql': ['256c4276e46bf026ba184cc923748f4ef35ae706ccd39d79864b6d695cccf56b', "current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean'"],
  // 056 — заявка на ручной запуск пачки жалоб (таблица bug_runs). Guard тот
  // же, что у 051–055: две тестовые базы, замена подставляет имя временной
  // базы вместо последнего литерала.
  '056_bug_runs.sql': ['2e2c5a0462dec2a50d71332bb77390843678e72e291aeda76d774c2484b5b5b4', "current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean'"],
  // 057 — один чат на все жалобы (bug_service_state.work_session_id,
  // bug_runs.session_mark). Guard тот же, что у 051–056.
  '057_bug_single_chat.sql': ['3d08149ea9fd573f9280de37d4e281c01edd8387e7ad45a04d90b58f98b2e6b8', "current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean'"],
  // 058 — очередь следующей пачки (жалоба №48): вместо одного активного
  // индекса два — одна идущая и одна ждущая заявка. Guard тот же, что у 051–057.
  '058_bug_runs_queue.sql': ['12af36feaecbdac779b4b7e3917fab859f801ba77db2b63703c8184a74c93678', "current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean'"],
  // 059 — заявка на откат тестовой версии (таблица release_rollbacks,
  // жалоба №50). Guard тот же, что у 051–058.
  '059_release_rollback.sql': ['45c30dd46b8b7c68255b377bf5a90fbdf24856df14752938675aebb4a9538e3e', "current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean'"],
  // 060 — режим службы жалоб «2.0 / 1.0» (колонки bug_mode, agent_cap,
  // auto_start). Guard тот же, что у 051–059.
  '060_bug_mode.sql': ['1639acf4aa69e82e577a9e9fcbd31922d9b2082e821355ea9c0b013ba6444bde', "current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean'"],
  // 061 — предварительный разбор жалоб (analysis_* в bug_reports, auto_analysis
  // в bug_service_state). Guard тот же, что у 051–060.
  '061_bug_preanalysis.sql': ['73451c4eb8b37fff956cc8e35e7431302ffc44ddccaaea6855a41312a873dbe5', "current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean'"],
  // 062 — постоянные чаты разбора жалоб (таблица bug_chat_sessions). Guard тот
  // же, что у 051–061.
  '062_bug_chat_sessions.sql': ['056df931e62d4e4f7008e9d4de4de5a1648cffd9f098b37f9a07306bb276c553', "current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean'"],
  // 063 — постоянная настройка «выпускать тестовую версию сразу»
  // (bug_service_state.auto_release, жалоба №75). Guard тот же, что у 051–062.
  '063_bug_auto_release.sql': ['4a7bc44f1a0bd00553f41a6c950e3402c5885459cd3269d764db422834c1137e', "current_database()<>'samosval_test' AND current_database()<>'samosval_test_clean'"],
};

export const LEGACY_GUARDS = Object.freeze(Object.fromEntries(Object.entries(definitions).map(([filename, [checksum, source]]) => [filename, Object.freeze({
  filename, checksum, source, count: 1,
})])));

function exactOccurrences(source, needle) {
  const spans = [];
  let offset = 0;
  while ((offset = source.indexOf(needle, offset)) !== -1) {
    spans.push(offset);
    offset += needle.length;
  }
  return spans;
}

export function transformLegacyMigrationGuard(source, filename, database, options = {}) {
  const guard = LEGACY_GUARDS[filename];
  if (!guard) {
    if (source.includes('current_database()')) throw new Error(`legacy guard unavailable: ${filename}`);
    return source;
  }
  if (options.legacyHelper === true) {
    if (options.isolated !== true || database !== 'samosval_parallel_shifts_test') {
      throw new Error('legacy helper target is not approved');
    }
  } else {
    validateGeneratedIdentifier(database);
  }
  const checksum = createHash('sha256').update(source).digest('hex');
  if (checksum !== guard.checksum) throw new Error(`legacy migration checksum mismatch: ${filename}`);
  const spans = exactOccurrences(source, guard.source);
  if (spans.length !== guard.count) throw new Error(`legacy guard occurrence mismatch: ${filename}`);
  const replacement = guard.source.replace(/'[^']+'$/, `'${database}'`);
  let transformed = '';
  let cursor = 0;
  for (const start of spans) {
    transformed += source.slice(cursor, start) + replacement;
    cursor = start + guard.source.length;
  }
  return transformed + source.slice(cursor);
}
