import test from 'node:test';import assert from 'node:assert/strict';import pg from 'pg';
import {applyMigrationsThrough,hasPrivilegedSetup} from './helpers/isolated-db.mjs';
// Схема ленты событий жалоб (миграция 042). Проверяем ровно то, на что
// опираются сервер и админка: порядок колонок, оба индекса и то, что старые
// жалобы получили начальную строку «пришла жалоба» с номерами без пропусков.
//
// Заполнение задним числом зависит от того, какие жалобы лежат в базе в момент
// миграции. Поэтому тест сеет свои три жалобы ДО 042 (сразу после 041) с
// фиксированным временем: номера 1..3 получаются из самих строк, а не из
// календарной даты прогона и не из чужих данных. Шаблон S24 таблиц жалоб не
// содержит, поэтому схему доводим привилегированным bootstrap-соединением
// (docs/opyt-oshibok.md §40); без bootstrap (локальный сокет-стенд) она уже
// подготовлена снаружи, и тест проверяет готовую схему.
const ws='bug_events_backfill_test';
const reportId=index=>`bug_backfill_${index}`;
let baseReady=null;
// 041 создаёт таблицу жалоб и решения, но ещё без ленты: только на этом шаге
// можно посеять строки, которые 042 обязана догнать.
const ensureBase=()=>baseReady??=(hasPrivilegedSetup()?applyMigrationsThrough(41):Promise.resolve([]));
test('bug_events: таблица, индексы и заполнение задним числом',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
 try{
  if(hasPrivilegedSetup()){
   await ensureBase();
   // Время задаём сами и с большим шагом: номер жалобы — её место по
   // (created_at, report_id), поэтому порядок должен быть однозначным.
   const base=Date.parse('2032-01-01T00:00:00Z');
   for(let index=0;index<3;index++)
    await pool.query(
      `INSERT INTO bug_reports(workspace_id,report_id,uid,author_name,author_role,screen,message,status,created_at,updated_at)
       VALUES ($1,$2,'bug_backfill_author','Автор Задним Числом','worker','tabel',$3,'checked',$4,$4)`,
      [ws,reportId(index),`Старая жалоба ${index+1}`,new Date(base+index*1000)]);
   await applyMigrationsThrough(42);
  }
  const cols=(await pool.query("SELECT column_name,data_type,is_nullable FROM information_schema.columns WHERE table_name='bug_events' ORDER BY ordinal_position")).rows;
  assert.deepEqual(cols.map(c=>c.column_name),['id','workspace_id','report_id','report_number','report_title','kind','stage','title','detail','actor_uid','actor_name','created_at']);
  assert.equal(cols.find(c=>c.column_name==='created_at').is_nullable,'NO');
  const idx=(await pool.query("SELECT indexname FROM pg_indexes WHERE tablename='bug_events' ORDER BY indexname")).rows.map(r=>r.indexname);
  assert.ok(idx.includes('bug_events_report'));
  assert.ok(idx.includes('bug_events_time'));
  // Номер жалобы не хранится в bug_reports: он считается по (created_at,
  // report_id). Заполнение обязано дать те же номера 1..N без пропусков.
  const numbers=(await pool.query(
   "SELECT workspace_id,array_agg(report_number ORDER BY report_number) AS numbers FROM bug_events WHERE kind='created' GROUP BY workspace_id")).rows;
  for(const row of numbers){
   assert.deepEqual(row.numbers,Array.from({length:row.numbers.length},(_,i)=>i+1));
  }
  // Посеянные жалобы обязаны получить свою строку «пришла жалоба»: иначе
  // проверка выше прошла бы на пустой ленте и ничего не доказала.
  if(hasPrivilegedSetup()){
   const seeded=(await pool.query(
     "SELECT report_id,report_number FROM bug_events WHERE workspace_id=$1 AND kind='created' ORDER BY report_number",[ws])).rows;
   assert.deepEqual(seeded.map(row=>row.report_id),[reportId(0),reportId(1),reportId(2)]);
   assert.deepEqual(seeded.map(row=>row.report_number),[1,2,3]);
  }
  const bad=(await pool.query(
   "SELECT count(*)::int AS n FROM bug_events WHERE kind='created' AND (report_id IS NULL OR report_title IS NULL OR title NOT LIKE 'Пришла жалоба №%')")).rows[0];
  assert.equal(bad.n,0);
 }finally{
  // Свои строки убираем по пространству: чужие жалобы базы не трогаем.
  await pool.query('DELETE FROM bug_events WHERE workspace_id=$1',[ws]).catch(()=>{});
  await pool.query('DELETE FROM bug_reports WHERE workspace_id=$1',[ws]).catch(()=>{});
  await pool.end();
 }
});
