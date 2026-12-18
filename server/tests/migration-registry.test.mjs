import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { appendFile, cp, mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { applyMigrations } from '../scripts/apply-migrations.mjs';
import { transformLegacyMigrationGuard } from '../scripts/isolated-db/legacy-guards.mjs';

// Интеграционный тест утилиты apply-migrations на реальном PostgreSQL.
// Тест вызывает applyMigrations сам, на СВЕЖЕЙ ПУСТОЙ временной базе, и
// проверяет полноту каталога sql/ — это отдельный сценарий от запуска CLI.
// Состояние и набор миграций боевых баз тест не проверяет и не подразумевает.
// Схема-притворщик (SET search_path на отдельную схему) недопустима: 025/026
// намеренно полностью квалифицированы (public.), и в чужой схеме CREATE INDEX
// ON public.<table> падает 42P01. Квалификация — защита от подмены search_path,
// поэтому тест подстраивается под миграции, а не наоборот.
//
// Нужен admin-URL: db-корень получает только app-роль (DML), а здесь нужно
// CREATE DATABASE. Поэтому корень зарегистрирован как harness-contract с
// env ['bootstrap-url'] (docs/opyt-oshibok.md, урок про isolated-db-fixtures).
const bootstrapUrl = process.env.SAMOSVAL_TEST_BOOTSTRAP_URL || process.env.TEST_DATABASE_URL;
const sqlDirectory = fileURLToPath(new URL('../sql', import.meta.url));

// Каталог sql/ читается как есть: он задаёт, что именно применяется, и с ним же
// сверяется реестр. Отдельный обязательный перечень ниже не выводится из каталога.
const migrationFiles = readdirSync(sqlDirectory).filter(name => name.endsWith('.sql')).sort();

// Обязательный независимый перечень: 62 файла, существовавшие на момент аудита
// 106 (HEAD b7efb90b). Он записан руками именно поэтому: если файл исчезнет из
// sql/ или не применится, проверка обязана покраснеть, а не подстроиться под
// новое содержимое каталога. Компактно — имена без расширения через пробел,
// `.sql` добавляется ниже.
const REQUIRED_MIGRATIONS = `
001_init 002_tabel 003_shift_close 004_objects 005_controls
006_identity 007_line_history 008_workspace_services 009_auxiliary
010_reports 011_backups 012_notifications 013_server_control
014_authority 017_replica_stream 018_auth_credentials 019_line_timer_reset
020_senior_foreman 021_migration_registry 022_truck_phones 023_truck_phone_delete
024_truck_phone_driver 025_parallel_shifts_core 026_parallel_shift_dependencies
027_parallel_shift_permissions 028_detached_open_trips 029_shift_close_v2
030_line_status_payload_mirror 031_no_return_permission 032_master_shift_member
033_change_feed 034_line_timer_reset_foreman_master 035_shift_join_requests
036_user_presence 037_lobby_sections 038_shift_owner_rights 039_bug_reports
040_bug_categories 041_bug_workflow 042_bug_events 043_bug_work_stage
044_admin_shift_member 045_bug_groups 046_bug_understanding 047_bug_owner_notes
048_bug_batches 049_chat 050_chat_push_dead 051_errors_and_push
052_bug_plan 053_bug_task_lease 054_bug_service_state 055_bug_dedupe_quarantine
056_bug_runs 057_bug_single_chat 058_bug_runs_queue 059_release_rollback
060_bug_mode 061_bug_preanalysis 062_bug_chat_sessions 063_bug_auto_release
064_session_refresh_grace
`.trim().split(/\s+/).map(name => `${name}.sql`);

// 025 применяется только с заранее созданными ролями: их подготавливает
// scripts/parallel-shifts-role-bootstrap.mjs, в CI — отдельный шаг
// .github/workflows/synology-server-tests.yml.
const REQUIRED_ROLES = [
  'samosval_schema_owner',
  'samosval_migration_evidence_owner',
  'samosval_runtime',
  'samosval_maintenance',
];

function scratchDatabaseName() {
  // имя валидно для transformLegacyMigrationGuard: ^[a-z][a-z0-9_]*$, <= 63 байт
  return `samosval_migration_registry_${process.pid}_${randomBytes(6).toString('hex')}`;
}

function urlFor(base, database) {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.href;
}

async function requireRoleBoundary(admin) {
  const { rows } = await admin.query(
    'SELECT rolname, rolsuper, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname = ANY($1)',
    [REQUIRED_ROLES],
  );
  const present = new Set(rows.map(row => row.rolname));
  const missing = REQUIRED_ROLES.filter(role => !present.has(role));
  if (missing.length) {
    throw new Error(`migration 025 requires bootstrapped roles, missing: ${missing.join(', ')}`);
  }
  for (const role of rows) {
    const mustLogin = role.rolname === 'samosval_runtime' || role.rolname === 'samosval_maintenance';
    if (role.rolsuper || role.rolbypassrls) {
      throw new Error(`role ${role.rolname} must be NOSUPERUSER NOBYPASSRLS before migration 025`);
    }
    if (role.rolcanlogin !== mustLogin) {
      throw new Error(`role ${role.rolname} has wrong login attribute before migration 025`);
    }
  }
}

// Одна свежая база на прогон: создаётся из template0, удаляется в finally даже
// при падении. Незакрытый пул/неудалённая база вешают следующий прогон.
async function withScratchDatabase(run) {
  const admin = new pg.Client({ connectionString: bootstrapUrl });
  await admin.connect();
  const name = scratchDatabaseName();
  let pool;
  let created = false;
  try {
    await requireRoleBoundary(admin);
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    created = true;
    pool = new pg.Pool({ connectionString: urlFor(bootstrapUrl, name), max: 1 });
    // Idle clients can be terminated by DROP DATABASE ... WITH (FORCE) in the
    // teardown below; an unhandled 'error' event would fail the test run.
    pool.on('error', () => {});
    await run({ name, pool });
  } finally {
    if (pool) await pool.end().catch(() => {});
    if (created) {
      // Wait until the pool's backend is really gone: FORCE-terminating it while
      // the socket is half-closed surfaces as an uncaught 57P01.
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const { rows } = await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1', [name]);
        if (rows[0].n === 0) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
      const { rows } = await admin.query('SELECT count(*)::int AS n FROM pg_database WHERE datname = $1', [name]);
      if (rows[0].n !== 0) throw new Error(`scratch database ${name} leaked after the run`);
    }
    await admin.end().catch(() => {});
  }
}

// 018 применяем, хотя CLI `scripts/apply-migrations.mjs:117` по умолчанию его
// исключает: это разные сценарии и разные наборы файлов. CLI по умолчанию
// пропускает 018 на любой базе, а тест сам вызывает applyMigrations на пустой
// временной базе и переписывает guard имени базы в 018 на её имя
// (transformSource; так же поступает tools/phone-qa.sh). Поэтому 018
// применяется по своему номеру, а последняя 064_session_refresh_grace.sql
// добавляет колонку в созданную им user_sessions; без 018 пустая временная
// база получает «relation "user_sessions" does not exist» (42P01) на последнем
// файле. Тест проверяет полноту каталога миграций, а не дефолт CLI, и ничего
// не утверждает о состоянии боевых баз.
const optionsFor = name => ({
  transformSource: (sql, filename) => transformLegacyMigrationGuard(sql, filename, name),
  requireRoleBoundary: true,
});

const registry = pool => pool
  .query('SELECT filename, checksum FROM schema_migrations ORDER BY filename')
  .then(result => result.rows);

// Реестр сверяется двумя независимыми способами:
// 1) каждое имя из REQUIRED_MIGRATIONS обязано быть и в каталоге, и в реестре —
//    пропажа уже существовавшей миграции ловится, даже если каталог изменился;
// 2) точное равенство реестра каталогу — новая миграция, которую забыли
//    применить, и лишняя запись в реестре сразу краснеют.
// `files` — только для RED-проверки в памяти; по умолчанию каталог с диска.
export function assertMigrationRegistryComplete(registryNames, files = migrationFiles) {
  assert.equal(new Set(REQUIRED_MIGRATIONS).size, REQUIRED_MIGRATIONS.length, 'обязательный перечень без повторов');
  for (const filename of REQUIRED_MIGRATIONS) {
    assert.ok(files.includes(filename), `${filename} пропал из каталога sql/`);
    assert.ok(registryNames.includes(filename), `реестр не содержит ${filename}`);
  }
  assert.deepEqual(registryNames, files, 'реестр содержит ровно все файлы sql/ в порядке имени');
}

test('apply-migrations: применяет все файлы sql/ на пустой базе, пишет sha256 и повторяется как no-op', { skip: bootstrapUrl ? false : 'SAMOSVAL_TEST_BOOTSTRAP_URL (или TEST_DATABASE_URL) не задан' }, async () => {
  await withScratchDatabase(async ({ name, pool }) => {
    // Применяются ВСЕ файлы каталога sql/, включая 018 (его guard имени базы
    // переписан на временную базу) и последнюю 064_session_refresh_grace.sql.
    const options = optionsFor(name);
    const first = await applyMigrations(pool, options);
    assert.equal(first.length, migrationFiles.length, `ожидали ${migrationFiles.length} миграций (все файлы sql/), применено ${first.length}`);
    assert.ok(first.every(r => r.status === 'applied'));

    // Реестр заполнен целиком, чексуммы — sha256 реальных файлов.
    const afterFirst = await registry(pool);
    assertMigrationRegistryComplete(afterFirst.map(row => row.filename));
    for (const row of afterFirst) assert.match(row.checksum, /^[0-9a-f]{64}$/);

    // 025 действительно создал в public то, что индексирует 026: прежний
    // search_path-притворщик ломался именно здесь (42P01).
    for (const object of [
      'public.restored_shift_contexts',
      'public.shift_archive_series',
      'public.restored_context_migration_evidence',
    ]) {
      const { rows } = await pool.query('SELECT to_regclass($1) AS object', [object]);
      assert.notEqual(rows[0].object, null, `${object} должен существовать после 025`);
    }

    // Повторный запуск — чистый no-op: ни одной новой записи, ни одной новой миграции.
    const second = await applyMigrations(pool, options);
    assert.equal(second.length, first.length);
    assert.ok(second.every(r => r.status === 'skipped'), 'повтор должен полностью скипаться');
    assert.deepEqual(await registry(pool), afterFirst, 'повтор не меняет реестр');

    // Дрейф чексуммы уже применённого файла ловится: копия sql/ с изменённым
    // файлом не должна ни примениться, ни изменить реестр.
    const copyDirectory = await mkdtemp(join(tmpdir(), 'samosval-migrations-'));
    try {
      await cp(sqlDirectory, copyDirectory, { recursive: true });
      await appendFile(join(copyDirectory, '021_migration_registry.sql'), '\n-- checksum drift probe\n');
      await assert.rejects(
        () => applyMigrations(pool, { ...options, dir: copyDirectory }),
        /migration checksum mismatch: 021_migration_registry\.sql/,
      );
      assert.deepEqual(await registry(pool), afterFirst, 'дрейф чексуммы не меняет реестр');
    } finally {
      await rm(copyDirectory, { recursive: true, force: true });
    }
  });
});
