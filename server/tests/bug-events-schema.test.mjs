import test from 'node:test';import assert from 'node:assert/strict';import pg from 'pg';
// Схема ленты событий жалоб (миграция 042). Проверяем ровно то, на что
// опираются сервер и админка: порядок колонок, оба индекса и то, что старые
// жалобы получили начальную строку «пришла жалоба» с номерами без пропусков.
test('bug_events: таблица, индексы и заполнение задним числом',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
 try{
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
  const bad=(await pool.query(
   "SELECT count(*)::int AS n FROM bug_events WHERE kind='created' AND (report_id IS NULL OR report_title IS NULL OR title NOT LIKE 'Пришла жалоба №%')")).rows[0];
  assert.equal(bad.n,0);
 }finally{await pool.end();}
});
