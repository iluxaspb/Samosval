import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import pg from 'pg';
import {bugOperation,readBugReports} from '../src/bug-store.mjs';
import {OPERATIONS,normalizeBugOperation} from '../src/bug-rules.mjs';
// Действия владельца над склеенной жалобой (план 2026-12-02, задача 5).
// Владелец видит одну карточку «№4 · вместе с №2, №5», значит и кнопка должна
// менять статус всем участникам сразу: иначе они разъедутся по стадиям и
// карточка начнёт врать. Проверяем на настоящей тестовой базе: транзакция,
// статусы участников и одна строка ленты на группу.
const rid=()=>'bug_'+randomUUID().replaceAll('-','');
const uid=prefix=>prefix+'_'+randomUUID().replaceAll('-','');
const opId=()=>'op_'+randomUUID().replaceAll('-','');
// Номер жалобы в таблице не хранится: это её место по (created_at, report_id).
// Считаем тем же окном, что и список, чтобы проверка не зависела от чужих строк.
const numberOf=async(pool,ws,reportId)=>Number((await pool.query(
  `SELECT count(*) AS n FROM bug_reports n JOIN bug_reports b
     ON b.workspace_id=n.workspace_id AND b.report_id=$2
    WHERE n.workspace_id=$1 AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)`,
  [ws,reportId])).rows[0].n);
// Время задаём сами и с большим шагом: порядок жалоб в базе должен быть
// однозначным, иначе номер в событии зависел бы от скорости вставки.
const BASE=Date.parse('2031-01-01T00:00:00Z');
const insertReport=async(pool,ws,row)=>{
  await pool.query(
    `INSERT INTO bug_reports(workspace_id,report_id,uid,author_name,author_role,screen,message,status,
       diagnosis,work_state,created_at,updated_at,archived_at,prev_status,group_id)
     VALUES ($1,$2,$3,$4,'worker','tabel',$5,$6,$7::jsonb,$8,$9,$9,$10,$11,$12)`,
    [ws,row.id,row.uid,row.authorName||'Автор Жалобы',row.message||`Сообщение ${row.id}`,row.status||'checked',
     row.diagnosis?JSON.stringify(row.diagnosis):null,row.workState||null,new Date(BASE+(row.at||0)*1000),
     row.archivedAt?new Date(BASE+(row.at||0)*1000):null,row.prevStatus||null,row.groupId||null]);
};
const insertGroup=async(pool,ws,groupId,leadId,status='open',verdict=null)=>{
  await pool.query(
    `INSERT INTO bug_groups(workspace_id,group_id,lead_report_id,status,verdict)
     VALUES ($1,$2,$3,$4,$5::jsonb)`,[ws,groupId,leadId,status,verdict?JSON.stringify(verdict):null]);
};

// Одна общая обвязка: администратор, три жалобы одной группы, уборка после.
async function withGroup(run,{count=3,statuses,archivedAt,groupStatus='open',verdict=null}={}){
  const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
  const ws=process.env.WORKSPACE_ID||'main_workspace';
  const adminUid=uid('bug_group_admin'),adminName='Админ Групп';
  const groupId='grp_'+randomUUID().replaceAll('-','');
  const reports=Array.from({length:count},(_,i)=>({
    id:rid(),uid:adminUid,at:i,status:statuses?.[i]||(archivedAt?.includes(i)?'archived':'checked'),groupId:count>1?groupId:null,
    archivedAt:archivedAt?.includes(i)||false,prevStatus:archivedAt?.includes(i)?'checked':null,
    diagnosis:{verdict:'confirmed',cause:`причина ${i}`},
  }));
  try{
    await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,'admin','active')",
      [adminUid,adminUid+'@test.local',adminName]);
    for(const report of reports)await insertReport(pool,ws,report);
    await insertGroup(pool,ws,groupId,reports[0].id,groupStatus,verdict);
    const numbers=[];
    for(const report of reports)numbers.push(await numberOf(pool,ws,report.id));
    return await run({pool,ws,adminUid,adminName,groupId,reports,numbers});
  }finally{
    const ids=reports.map(r=>r.id);
    await pool.query('DELETE FROM bug_events WHERE report_id=ANY($1::text[])',[ids]);
    await pool.query('DELETE FROM bug_report_receipts WHERE uid=$1',[adminUid]);
    await pool.query('DELETE FROM bug_reports WHERE report_id=ANY($1::text[])',[ids]);
    await pool.query('DELETE FROM bug_groups WHERE workspace_id=$1 AND group_id=$2',[ws,groupId]);
    await pool.query('DELETE FROM app_users WHERE uid=$1',[adminUid]);
    await pool.end();
  }
}
const statusOf=async(pool,ws,id)=>(await pool.query('SELECT status,prev_status,group_id FROM bug_reports WHERE workspace_id=$1 AND report_id=$2',[ws,id])).rows[0];
const eventsOf=async(pool,ws,ids)=>(await pool.query(
  `SELECT report_id,report_number,kind,title,detail FROM bug_events
    WHERE workspace_id=$1 AND report_id=ANY($2::text[]) ORDER BY id`,[ws,ids])).rows;

test('bug.split: операция разрешена на тех же правах, что и остальные',()=>{
 assert.ok(OPERATIONS.includes('bug.split'));
 const op=normalizeBugOperation({id:'op_split',type:'bug.split',reportId:rid()});
 assert.equal(op.type,'bug.split');
 assert.equal(op.note,'');
});

test('«Запустить» у группы из трёх: все три working, группа fixed, одно событие',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 await withGroup(async({pool,ws,adminUid,groupId,reports,numbers})=>{
  // Нажимают на средней жалобе: карточка группы может открыться с любой.
  const result=await bugOperation(pool,adminUid,{id:opId(),type:'bug.launch',reportId:reports[1].id});
  for(const report of reports)assert.equal((await statusOf(pool,ws,report.id)).status,'working',report.id);
  assert.deepEqual(result.result.affected,numbers);
  assert.deepEqual(result.result.group,{id:groupId,status:'fixed'});
  const group=(await pool.query('SELECT status FROM bug_groups WHERE workspace_id=$1 AND group_id=$2',[ws,groupId])).rows[0];
  assert.equal(group.status,'fixed');
  // Одна строка ленты на всю группу: иначе десять участников дают десять
  // одинаковых строк и лента перестаёт читаться.
  const events=await eventsOf(pool,ws,reports.map(r=>r.id));
  assert.equal(events.length,1);
  assert.equal(events[0].kind,'launch');
  assert.equal(events[0].report_id,reports[1].id);
  assert.equal(events[0].title,`Владелец запустил работу · ${numbers.map(n=>`№${n}`).join(', ')}`);
 });
});

test('readBugReports: карточка получает group_id и номера соседей по группе',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 await withGroup(async({pool,ws,adminUid,groupId,reports,numbers})=>{
  const list=await readBugReports(pool,adminUid,{status:'all',limit:200});
  const byId=new Map(list.reports.map(row=>[row.report_id,row]));
  for(const [i,report] of reports.entries()){
   const row=byId.get(report.id);
   assert.ok(row,report.id);
   assert.equal(row.group_id,groupId,report.id);
   // «вместе с №2, №5»: в подписи только соседи, саму жалобу не повторяем.
   assert.deepEqual(row.group_numbers,numbers.filter((_,j)=>j!==i),report.id);
  }
 });
});

test('«Сделано» у одного: архив у всех, у каждого прежний статус, группа закрыта',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 await withGroup(async({pool,ws,adminUid,groupId,reports,numbers})=>{
  const result=await bugOperation(pool,adminUid,{id:opId(),type:'bug.done',reportId:reports[2].id});
  for(const report of reports){
   const row=await statusOf(pool,ws,report.id);
   assert.equal(row.status,'archived',report.id);
   assert.equal(row.prev_status,'checked',report.id);
  }
  assert.equal(result.result.status,'archived');
  assert.equal(result.result.reason,'done');
  assert.deepEqual(result.result.affected,numbers);
  // В группе не осталось живых участников — новая похожая жалоба не должна
  // входить в архивную группу и наследовать её вердикт.
  const group=(await pool.query('SELECT status FROM bug_groups WHERE workspace_id=$1 AND group_id=$2',[ws,groupId])).rows[0];
  assert.equal(group.status,'closed');
  const events=await eventsOf(pool,ws,reports.map(r=>r.id));
  assert.equal(events.length,1);
  assert.equal(events[0].kind,'archived');
  assert.equal(events[0].title,`В архив: сделано · ${numbers.map(n=>`№${n}`).join(', ')}`);
 });
});

test('«Разделить»: group_id пустые, группа closed, вердикты на месте, событие у каждого',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 const groupVerdict={category:'bug',severity:'medium',cause:'общая причина',next_step:'поправить'};
 await withGroup(async({pool,ws,adminUid,groupId,reports,numbers})=>{
  const result=await bugOperation(pool,adminUid,{id:opId(),type:'bug.split',reportId:reports[0].id});
  for(const report of reports){
   assert.equal((await statusOf(pool,ws,report.id)).group_id,null,report.id);
  }
  const group=(await pool.query('SELECT status,verdict FROM bug_groups WHERE workspace_id=$1 AND group_id=$2',[ws,groupId])).rows[0];
  assert.equal(group.status,'closed');
  // Вердикт группы остаётся в истории: разделение — про состав, а не про вывод.
  assert.deepEqual(group.verdict,groupVerdict);
  // Вердикты самих жалоб тоже не трогаем.
  for(const report of reports){
   const diagnosis=(await pool.query('SELECT diagnosis FROM bug_reports WHERE workspace_id=$1 AND report_id=$2',[ws,report.id])).rows[0].diagnosis;
   assert.equal(diagnosis.verdict,'confirmed',report.id);
   assert.equal(diagnosis.cause,`причина ${reports.indexOf(report)}`,report.id);
  }
  assert.deepEqual(result.result.affected,numbers);
  assert.deepEqual(result.result.group,{id:groupId,status:'closed'});
  // Здесь событие пишется каждому: после разделения у жалобы своя жизнь, и
  // в её ленте должно быть видно, почему она больше не вместе с другими.
  const events=await eventsOf(pool,ws,reports.map(r=>r.id));
  assert.equal(events.length,3);
  for(const [i,report] of reports.entries()){
   const event=events.find(e=>e.report_id===report.id);
   assert.ok(event,report.id);
   assert.equal(event.kind,'split');
   assert.equal(event.report_number,numbers[i]);
   const others=numbers.filter((_,j)=>j!==i).map(n=>`№${n}`).join(', ');
   assert.equal(event.title,`Разделено: №${numbers[i]} больше не вместе с ${others}`);
  }
 },{verdict:groupVerdict});
});

test('Одиночная жалоба: поведение прежнее, лишних событий нет',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 await withGroup(async({pool,ws,adminUid,reports,numbers})=>{
  const result=await bugOperation(pool,adminUid,{id:opId(),type:'bug.launch',reportId:reports[0].id});
  assert.equal((await statusOf(pool,ws,reports[0].id)).status,'working');
  assert.deepEqual(result.result.affected,[numbers[0]]);
  assert.equal(result.result.group,null);
  const events=await eventsOf(pool,ws,[reports[0].id]);
  assert.equal(events.length,1);
  // Подпись одиночной жалобы не меняется: номера в ней лишние.
  assert.equal(events[0].title,'Владелец запустил работу');
 },{count:1});
});

test('Группа с разными статусами: действие отклоняется целиком, ничего не меняется',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 await withGroup(async({pool,ws,adminUid,groupId,reports})=>{
  await assert.rejects(
   bugOperation(pool,adminUid,{id:opId(),type:'bug.analyze',reportId:reports[0].id}),
   {status:409,code:'bug-report-wrong-status'});
  assert.deepEqual((await Promise.all(reports.map(r=>statusOf(pool,ws,r.id)))).map(r=>r.status),['checked','working','checked']);
  const group=(await pool.query('SELECT status FROM bug_groups WHERE workspace_id=$1 AND group_id=$2',[ws,groupId])).rows[0];
  assert.equal(group.status,'open');
  assert.equal((await eventsOf(pool,ws,reports.map(r=>r.id))).length,0);
 },{statuses:['checked','working','checked']});
});

test('Архивный участник не трогается: работают только живые',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 await withGroup(async({pool,ws,adminUid,reports,numbers})=>{
  const result=await bugOperation(pool,adminUid,{id:opId(),type:'bug.launch',reportId:reports[0].id});
  assert.deepEqual((await Promise.all(reports.map(r=>statusOf(pool,ws,r.id)))).map(r=>r.status),['working','archived','working']);
  assert.deepEqual(result.result.affected,[numbers[0],numbers[2]]);
  const events=await eventsOf(pool,ws,reports.map(r=>r.id));
  assert.equal(events.length,1);
  assert.equal(events[0].title,`Владелец запустил работу · №${numbers[0]}, №${numbers[2]}`);
 },{archivedAt:[1]});
});

test('«Разделить» у одиночной жалобы: понятный отказ, а не тихое закрытие',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 await withGroup(async({pool,ws,adminUid,reports})=>{
  await assert.rejects(
   bugOperation(pool,adminUid,{id:opId(),type:'bug.split',reportId:reports[0].id}),
   {status:409,code:'bug-report-not-grouped'});
  assert.equal((await statusOf(pool,ws,reports[0].id)).status,'checked');
 },{count:1});
});
