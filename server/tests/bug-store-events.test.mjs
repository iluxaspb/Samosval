import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import pg from 'pg';
import {bugOperation,publishState,readBugReports} from '../src/bug-store.mjs';
// Каждая операция владельца оставляет в ленте одну строку (решение владельца
// 02.12.2026): админка показывает «ход работы», не заходя в OpenCode. Событие
// пишется в той же транзакции, что и UPDATE, поэтому откат операции не
// оставляет в ленте строку о том, чего не случилось.
const rid=()=>'bug_'+randomUUID().replaceAll('-','');
const uid=prefix=>prefix+'_'+randomUUID().replaceAll('-','');
// Номер жалобы в таблице не хранится: это её место по (created_at, report_id).
// Считаем тем же окном, что и список, — так проверка не зависит от того, что
// ещё лежит в тестовой базе.
const numberOf=async(pool,ws,reportId)=>Number((await pool.query(
  `SELECT count(*) AS n FROM bug_reports n JOIN bug_reports b
     ON b.workspace_id=n.workspace_id AND b.report_id=$2
    WHERE n.workspace_id=$1 AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)`,
  [ws,reportId])).rows[0].n);

test('bugOperation: каждая операция пишет событие, rescore — нет',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
 const ws=process.env.WORKSPACE_ID||'main_workspace';
 const adminUid=uid('bug_store_events_admin'),adminName='Админ Тестов';
 const r={analyze:rid(),launch:rid(),rework:rid(),release:rid(),done:rid(),reject:rid(),
   duplicate:rid(),target:rid(),restore:rid(),rescore:rid()};
 const opId=kind=>`op_${kind}_${randomUUID().replaceAll('-','')}`;
 const base=Date.parse('2026-12-02T00:00:00Z');
 try{
  await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,'admin','active')",
    [adminUid,adminUid+'@test.local',adminName]);
  // Порядок и статусы задаём сами: от них зависят номер жалобы и разрешённый
  // переход. Время сдвинуто на секунды, чтобы порядок был однозначным.
  const rows=[['analyze','new',0],['launch','checked',1],['rework','ready',2],['release','ready',3],
    ['done','ready',4],['reject','checked',5],['duplicate','new',6],['target','new',7],
    ['restore','archived',8],['rescore','new',9]];
  for(const [key,status,i] of rows)
   await pool.query(
     `INSERT INTO bug_reports(workspace_id,report_id,uid,author_name,author_role,screen,message,status,
        created_at,updated_at,archived_at,prev_status)
      VALUES ($1,$2,$3,$4,'worker','tabel',$5,$6,$7,$7,$8,$9)`,
     [ws,r[key],adminUid,'Автор Жалобы',`Сообщение жалобы ${key}`,status,new Date(base+i*1000),
      status==='archived'?new Date(base+i*1000):null,status==='archived'?'checked':null]);
  const doOp=(type,key,extra={})=>bugOperation(pool,adminUid,{id:opId(key),type,reportId:r[key],...extra});
  await doOp('bug.analyze','analyze');
  await doOp('bug.launch','launch');
  await doOp('bug.rework','rework',{note:'поправь кнопку'});
  await doOp('bug.release','release');
  await doOp('bug.done','done');
  await doOp('bug.reject','reject',{note:'не баг'});
  await doOp('bug.duplicate','duplicate',{duplicateOf:r.target});
  await doOp('bug.restore','restore');
  await doOp('bug.rescore','rescore',{valueScore:3});
  const events=(await pool.query(
    `SELECT report_id,report_number,report_title,kind,title,detail,actor_uid,actor_name
       FROM bug_events WHERE workspace_id=$1 AND report_id=ANY($2::text[]) ORDER BY id`,
    [ws,Object.values(r)])).rows;
  const byReport=Object.fromEntries(events.map(row=>[row.report_id,row]));
  // rescore меняет только оценку важности — строки в ленте у него нет.
  assert.equal(events.length,8);
  assert.equal(byReport[r.rescore],undefined);
  const expected=[
    ['analyze','analyze','Владелец отправил на анализ',null],
    ['launch','launch','Владелец запустил работу',null],
    ['rework','rework','Возвращено на доработку','поправь кнопку'],
    ['release','release_requested','Выпуск запрошен',null],
    ['done','archived','В архив: сделано',null],
    ['reject','archived','В архив: отклонено','не баг'],
  ];
  for(const [key,kind,title,detail] of expected){
    const event=byReport[r[key]];
    assert.ok(event,`нет события для ${key}`);
    assert.equal(event.kind,kind,key);
    assert.equal(event.title,title,key);
    assert.equal(event.detail,detail,key);
    assert.equal(event.actor_uid,adminUid,key);
    assert.equal(event.actor_name,adminName,key);
    // Номер и текст копируются в событие: жалоба из архива удаляется раньше,
    // чем истекает срок хранения ленты.
    assert.equal(event.report_number,await numberOf(pool,ws,r[key]),key);
    assert.equal(event.report_title,`Сообщение жалобы ${key}`.slice(0,60),key);
  }
  // Дубль называет в ленте номер жалобы, на которую сослались, а не её id.
  const duplicate=byReport[r.duplicate];
  assert.equal(duplicate.kind,'archived');
  assert.equal(duplicate.title,`В архив: дубль №${await numberOf(pool,ws,r.target)}`);
  assert.equal(byReport[r.restore].kind,'restored');
  assert.equal(byReport[r.restore].title,'Возвращено из архива');
  // «Выпустить» — только просьба: публикацию делает служба, поэтому карточка
  // обязана показать «запрошен», а не «выпущено».
  const decision=(await pool.query('SELECT decision FROM bug_reports WHERE workspace_id=$1 AND report_id=$2',
    [ws,r.release])).rows[0].decision;
  assert.equal(decision.publish.requested,true);
  assert.equal(decision.publish.done,false);
  assert.equal(decision.publish.state,'requested');
  assert.equal(typeof decision.publish.at,'string');
  assert.equal(publishState(decision).state,'requested');
 }finally{
  const ids=Object.values(r);
  await pool.query('DELETE FROM bug_events WHERE report_id=ANY($1::text[])',[ids]);
  await pool.query('DELETE FROM bug_report_receipts WHERE uid=$1',[adminUid]);
  await pool.query('DELETE FROM bug_reports WHERE report_id=ANY($1::text[])',[ids]);
  await pool.query('DELETE FROM app_users WHERE uid=$1',[adminUid]);
  await pool.end();
 }
});

// Жалоба №11 (04.12.2026): счётчик «Выпущено» обещал выпуск, которого не было.
// Публикация считается подтверждённой только по publish.done; запрос выпуска
// без подтверждения идёт в отдельное число «ждёт выпуска».
test('stats: подтверждённая публикация и ждущий выпуска считаются отдельно',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
 const ws=process.env.WORKSPACE_ID||'main_workspace';
 const adminUid=uid('bug_stats_admin');
 const done=rid(),requested=rid();
 const base=Date.parse('2026-12-04T00:00:00Z');
 try{
  await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,'admin','active')",
    [adminUid,adminUid+'@test.local','Админ Статистики']);
  const before=(await readBugReports(pool,adminUid,{})).stats;
  await pool.query(
    `INSERT INTO bug_reports(workspace_id,report_id,uid,author_name,author_role,screen,message,status,
       created_at,updated_at,decision)
     VALUES ($1,$2,$3,$4,'worker','tabel',$5,'released',$6,$6,$7::jsonb),
            ($1,$8,$3,$4,'worker','tabel',$9,'released',$6,$6,$10::jsonb)`,
    [ws,done,adminUid,'Автор Статистики','Выпущено по факту',new Date(base),
     JSON.stringify({publish:{requested:true,done:true,state:'done',version:'1.17.53',build:'abc'}}),
     requested,'Ждёт выпуска',
     JSON.stringify({publish:{requested:true,done:false,state:'requested'}})]);
  const after=(await readBugReports(pool,adminUid,{})).stats;
  assert.equal(after.published,before.published+1,'подтверждённый выпуск прибавился к «Выпущено»');
  assert.equal(after.awaitingRelease,before.awaitingRelease+1,'запрос выпуска — отдельное «ждёт выпуска»');
  assert.equal(after.released,before.released+2,'общий статус по-прежнему считает обе строки');
 }finally{
  await pool.query('DELETE FROM bug_reports WHERE report_id=ANY($1::text[])',[[done,requested]]);
  await pool.query('DELETE FROM app_users WHERE uid=$1',[adminUid]);
  await pool.end();
 }
});
