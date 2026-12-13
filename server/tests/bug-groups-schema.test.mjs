import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import pg from 'pg';
import {applyMigrationsThrough,hasPrivilegedSetup} from './helpers/isolated-db.mjs';
// Схема групп жалоб (миграция 045). Группа — одна тема по одному экрану:
// жалобы склеиваются в фоне на этапе проверки, а `bug_reports.group_id`
// связывает участников. Проверяем ровно то, на что опираются служба и админка:
// колонки, статусы, ведущую жалобу и индекс по участникам.
//
// Шаблон S24 группы не содержит, поэтому схему доводим привилегированным
// bootstrap-соединением (docs/opyt-oshibok.md §40); без bootstrap (локальный
// сокет-стенд) она уже подготовлена снаружи.
const migrationSource=()=>readFileSync(new URL('../sql/045_bug_groups.sql',import.meta.url),'utf8');
let schemaReady=null;
const ensureSchema=()=>schemaReady??=(hasPrivilegedSetup()?applyMigrationsThrough(45):Promise.resolve([]));

// Повторный запуск миграции безопасен: выпуск может догнать базу, где часть
// схемы уже есть. Проверка по тексту не требует базы и работает в любом прогоне.
test('миграция 044 написана для повторного запуска',()=>{
 const sql=migrationSource();
 assert.match(sql,/CREATE TABLE IF NOT EXISTS bug_groups/);
 assert.match(sql,/ADD COLUMN IF NOT EXISTS group_id/);
 assert.match(sql,/CREATE INDEX IF NOT EXISTS bug_reports_group/);
 assert.match(sql,/current_database\(\)/);
});

test('bug_groups: колонки, статусы, group_id и индекс',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 await ensureSchema();
 const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
 const ws='bug_groups_schema_test';
 try{
  const cols=(await pool.query("SELECT column_name,data_type,is_nullable,column_default FROM information_schema.columns WHERE table_name='bug_groups' ORDER BY ordinal_position")).rows;
  assert.deepEqual(cols.map(c=>c.column_name),['workspace_id','group_id','lead_report_id','status','verdict','created_at','updated_at']);
  const byName=Object.fromEntries(cols.map(c=>[c.column_name,c]));
  for(const name of ['workspace_id','group_id','lead_report_id','status']){
   assert.equal(byName[name].data_type,'text',name);
   assert.equal(byName[name].is_nullable,'NO',name);
  }
  assert.equal(byName.verdict.data_type,'jsonb');
  assert.equal(byName.verdict.is_nullable,'YES');
  for(const name of ['created_at','updated_at']){
   assert.equal(byName[name].data_type,'timestamp with time zone',name);
   assert.equal(byName[name].is_nullable,'NO',name);
   assert.match(byName[name].column_default,/now\(\)/,name);
  }
  // По умолчанию группа открыта: в неё ещё могут войти похожие жалобы.
  assert.match(byName.status.column_default,/'open'/);
  // Ведущая жалоба — самая старая: её номер и текст показывает карточка.
  const pk=(await pool.query(
   `SELECT a.attname FROM pg_index i
      JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=ANY(i.indkey)
     WHERE i.indrelid='bug_groups'::regclass AND i.indisprimary
     ORDER BY array_position(i.indkey,a.attnum)`)).rows.map(r=>r.attname);
  assert.deepEqual(pk,['workspace_id','group_id']);

  // Статус ограничен тремя значениями: опечатка не должна тихо создать
  // четвёртое состояние, которое админка не покажет.
  await assert.rejects(
   pool.query("INSERT INTO bug_groups(workspace_id,group_id,lead_report_id,status) VALUES ($1,'g_bad','r_bad','мусор')",[ws]),
   /check constraint|violates check/i);
  for(const status of ['open','fixed','closed']){
   await pool.query('INSERT INTO bug_groups(workspace_id,group_id,lead_report_id,status) VALUES ($1,$2,$3,$4)',
    [ws,`g_${status}`,`r_${status}`,status]);
  }
  await pool.query("INSERT INTO bug_groups(workspace_id,group_id,lead_report_id) VALUES ($1,'g_default','r_default')",[ws]);
  const fallback=(await pool.query("SELECT status FROM bug_groups WHERE workspace_id=$1 AND group_id='g_default'",[ws])).rows[0];
  assert.equal(fallback.status,'open');

  // Колонка-связка и индекс по ней: участники ищутся по паре
  // (пространство, группа), без полного перебора жалоб.
  const groupId=(await pool.query(
   "SELECT data_type,is_nullable FROM information_schema.columns WHERE table_name='bug_reports' AND column_name='group_id'")).rows[0];
  assert.equal(groupId.data_type,'text');
  assert.equal(groupId.is_nullable,'YES');
  const index=(await pool.query(
   "SELECT indexdef FROM pg_indexes WHERE tablename='bug_reports' AND indexname='bug_reports_group'")).rows[0];
  assert.ok(index,'нет индекса bug_reports_group');
  assert.match(index.indexdef,/\(workspace_id, group_id\)/);
 }finally{
  await pool.query('DELETE FROM bug_groups WHERE workspace_id=$1',[ws]);
  await pool.end();
 }
});
