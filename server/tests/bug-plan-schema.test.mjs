import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import pg from 'pg';
import {applyMigrationsThrough,hasPrivilegedSetup} from './helpers/isolated-db.mjs';
// Схема плана на будущее (миграция 052). Пункт плана — одна тема пожелания,
// в которую служба вливает похожие сообщения; сообщения лежат в bug_reports с
// kind='plan' и пометкой plan_state. Проверяем ровно то, на что опираются
// служба плана и админка: колонки пункта, статусы, связь с жалобой-задачей.
const migrationSource=()=>readFileSync(new URL('../sql/052_bug_plan.sql',import.meta.url),'utf8');

// Повторный запуск миграции безопасен: выпуск может догнать базу, где часть
// схемы уже есть. Проверка по тексту не требует базы и работает в любом прогоне.
test('миграция 052 написана для повторного запуска',()=>{
 const sql=migrationSource();
 assert.match(sql,/CREATE TABLE IF NOT EXISTS bug_plan_items/);
 assert.match(sql,/ADD COLUMN IF NOT EXISTS plan_state/);
 assert.match(sql,/ADD COLUMN IF NOT EXISTS plan_item_id/);
 assert.match(sql,/CREATE INDEX IF NOT EXISTS bug_plan_items_status_idx/);
 assert.match(sql,/CREATE INDEX IF NOT EXISTS bug_reports_plan_idx/);
 assert.match(sql,/current_database\(\)/);
});

test('bug_plan_items: поля пункта плана на месте',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 // На изолированном стенде цель клонируется из шаблона S24, а таблица пунктов
 // появляется только в 052: доводим схему привилегированным соединением,
 // которое выдаёт стенд (локально с готовой базой шаг пропускается).
 if(hasPrivilegedSetup())await applyMigrationsThrough(52);
 const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
 const ws='bug_plan_schema_test';
 try{
  const rows=(await pool.query(
   "SELECT column_name,data_type,is_nullable,column_default FROM information_schema.columns WHERE table_name='bug_plan_items' ORDER BY column_name")).rows;
  assert.deepEqual(rows.map(r=>r.column_name),
   ['created_at','detail','item_id','screen','sources','status','task_report_id','title','updated_at','workspace_id']);
  const byName=Object.fromEntries(rows.map(r=>[r.column_name,r]));
  for(const name of ['workspace_id','item_id','title','status']){
   assert.equal(byName[name].data_type,'text',name);
   assert.equal(byName[name].is_nullable,'NO',name);
  }
  // Подробности, экран и задача-исполнитель могут быть пустыми: пункт плана
  // существует и без них, а вот заголовок у него есть всегда.
  for(const name of ['detail','screen','task_report_id'])assert.equal(byName[name].data_type,'text',name);
  // Источники — массив сообщений, влившихся в пункт: jsonb, а не отдельная
  // таблица, потому что он только дописывается и целиком отдаётся карточке.
  assert.equal(byName.sources.data_type,'jsonb');
  for(const name of ['created_at','updated_at']){
   assert.equal(byName[name].data_type,'timestamp with time zone',name);
   assert.equal(byName[name].is_nullable,'NO',name);
   assert.match(byName[name].column_default,/now\(\)/,name);
  }
  // По умолчанию пункт только записан: в работу его переводит «Приступить».
  assert.match(byName.status.column_default,/'planned'/);
  const pk=(await pool.query(
   `SELECT a.attname FROM pg_index i
      JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=ANY(i.indkey)
     WHERE i.indrelid='bug_plan_items'::regclass AND i.indisprimary
     ORDER BY array_position(i.indkey,a.attnum)`)).rows.map(r=>r.attname);
  assert.deepEqual(pk,['workspace_id','item_id']);

  // Статус ограничен четырьмя значениями: опечатка не должна тихо создать
  // пятое состояние, которое админка не покажет.
  await assert.rejects(
   pool.query("INSERT INTO bug_plan_items(workspace_id,item_id,title,status) VALUES ($1,'plan_bad','Пункт','мусор')",[ws]),
   /check constraint|violates check/i);
  for(const status of ['planned','working','done','dropped']){
   await pool.query('INSERT INTO bug_plan_items(workspace_id,item_id,title,status) VALUES ($1,$2,$3,$4)',
    [ws,`plan_${status}`,`Пункт ${status}`,status]);
  }
  await pool.query("INSERT INTO bug_plan_items(workspace_id,item_id,title) VALUES ($1,'plan_default','Пункт по умолчанию')",[ws]);
  const fallback=(await pool.query("SELECT status FROM bug_plan_items WHERE workspace_id=$1 AND item_id='plan_default'",[ws])).rows[0];
  assert.equal(fallback.status,'planned');

  // Пометки сообщения: plan_state ведёт службу плана (new → merged), а
  // plan_item_id связывает сообщение с пунктом. Обе колонки необязательные:
  // у обычной жалобы их нет.
  const planColumns=(await pool.query(
   "SELECT column_name,data_type,is_nullable FROM information_schema.columns WHERE table_name='bug_reports' AND column_name IN ('plan_state','plan_item_id') ORDER BY column_name")).rows;
  assert.deepEqual(planColumns.map(r=>r.column_name),['plan_item_id','plan_state']);
  for(const column of planColumns){
   assert.equal(column.data_type,'text',column.column_name);
   assert.equal(column.is_nullable,'YES',column.column_name);
  }

  // Индексы: карточка читает пункты по статусу, служба ищет необработанные
  // сообщения плана по пометке — без индексов оба запроса шли бы по всей базе.
  for(const [name,pattern] of [['bug_plan_items_status_idx',/\(workspace_id, status, created_at\)/],
    ['bug_reports_plan_idx',/\(workspace_id, kind, plan_state\)/]]){
   const index=(await pool.query('SELECT indexdef FROM pg_indexes WHERE indexname=$1',[name])).rows[0];
   assert.ok(index,`нет индекса ${name}`);
   assert.match(index.indexdef,pattern);
  }
 }finally{
  await pool.query('DELETE FROM bug_plan_items WHERE workspace_id=$1',[ws]);
  await pool.end();
 }
});
