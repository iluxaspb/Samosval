import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import pg from 'pg';import {recordBugEvent,readBugEvents,EVENT_KINDS} from '../src/bug-events.mjs';
import {applyMigrationsThrough,hasPrivilegedSetup} from './helpers/isolated-db.mjs';
// Лента событий создаётся миграцией 042, а шаблон S24 её ещё не содержит.
// Как и bug-plan-db, доводим схему привилегированным bootstrap-соединением
// (docs/opyt-oshibok.md §40); без bootstrap схема уже подготовлена снаружи.
let schemaReady=null;
const ensureSchema=()=>schemaReady??=(hasPrivilegedSetup()?applyMigrationsThrough(42):Promise.resolve([]));
// Разбор запроса — до обращения к базе: неверный фильтр не должен открывать
// соединение и тем более читать чужую ленту.
const noPool={connect(){throw new Error('база не нужна для проверки запроса');}};
test('readBugEvents: неизвестный kind и отрицательный limit отклоняются',async()=>{
 await assert.rejects(readBugEvents(noPool,'admin',{kind:'nonsense'}),{status:400});
 await assert.rejects(readBugEvents(noPool,'admin',{limit:'-5'}),{status:400});
 await assert.rejects(readBugEvents(noPool,'admin',{since:'не дата'}),{status:400});
});
test('EVENT_KINDS: виды событий заданы один раз',()=>{
 assert.ok(EVENT_KINDS.includes('created')&&EVENT_KINDS.includes('released')&&EVENT_KINDS.includes('release_failed'));
 // Склейка жалоб видна в ленте «Ход работы», а не только в шагах проверки.
 assert.ok(EVENT_KINDS.includes('grouped'));
 assert.equal(new Set(EVENT_KINDS).size,EVENT_KINDS.length);
});
test('readBugEvents: пишет и читает ленту по жалобе, обычный пользователь её не видит',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 await ensureSchema();
 const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
 const ws=process.env.WORKSPACE_ID||'main_workspace';
 const other='bug_events_other_'+randomUUID().replaceAll('-','');
 const adminUid='bug_events_admin_'+randomUUID().replaceAll('-',''),viewerUid='bug_events_viewer_'+randomUUID().replaceAll('-','');
 const reportId='bug_'+randomUUID().replaceAll('-','');
 try{
  for(const [uid,role]of[[adminUid,'admin'],[viewerUid,'viewer']])
   await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$1,$1,$2,'active')",[uid,role]);
  const c=await pool.connect();
  try{
   await c.query('BEGIN');
   const base={workspaceId:ws,reportId,reportNumber:7,reportTitle:'Не грузится таблица'};
   await recordBugEvent(c,{...base,kind:'created',title:'Пришла жалоба №7',actorUid:adminUid,actorName:'Илья'});
   // Склейка: автора нет — её сделала автопроверка, а не человек.
   await recordBugEvent(c,{...base,kind:'grouped',title:'Жалоба №7 — вместе с №5',detail:'общее место в коде'});
   await recordBugEvent(c,{...base,kind:'stage',stage:'tests',title:'Шаг: тесты'});
   await recordBugEvent(c,{...base,kind:'released',title:'Выпущено 1.17.14',detail:'сборка abc123'});
   // Чужое пространство: в выборку попадать не должно.
   await recordBugEvent(c,{workspaceId:other,reportId:'bug_'+randomUUID().replaceAll('-',''),reportNumber:1,kind:'created',title:'Чужая жалоба'});
   await c.query('COMMIT');
  }finally{c.release();}
  await assert.rejects(readBugEvents(pool,viewerUid,{}),{status:403});
  const feed=await readBugEvents(pool,adminUid,{report:reportId});
  assert.equal(feed.format,'samosval-bug-events');
  assert.equal(feed.version,1);
  assert.deepEqual(feed.events.map(e=>e.kind),['released','stage','grouped','created']);
  assert.equal(feed.events[0].reportNumber,7);
  assert.equal(feed.events[0].reportTitle,'Не грузится таблица');
  assert.equal(feed.events[0].detail,'сборка abc123');
  // Событие склейки читается из ленты с причиной, но без автора.
  assert.equal(feed.events[2].detail,'общее место в коде');
  assert.equal(feed.events[2].actorName,null);
  assert.equal(typeof feed.events[0].at,'number');
  assert.ok(feed.events[0].at<=Date.now());
  assert.ok(feed.events.every(e=>e.reportId===reportId));
  const all=await readBugEvents(pool,adminUid,{});
  assert.ok(!all.events.some(e=>e.reportTitle==='Чужая жалоба'));
  assert.equal((await readBugEvents(pool,adminUid,{kind:'released'})).events.some(e=>e.reportId===reportId),true);
 }finally{
  await pool.query('DELETE FROM bug_events WHERE report_id=$1 OR workspace_id=$2',[reportId,other]);
  await pool.query('DELETE FROM app_users WHERE uid=ANY($1)',[[adminUid,viewerUid]]);
  await pool.end();
 }
});
