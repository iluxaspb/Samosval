import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import pg from 'pg';
import {bugOperation,readBugReports} from '../src/bug-store.mjs';
import {OPERATIONS,normalizeBugOperation} from '../src/bug-rules.mjs';
import {applyMigrationsThrough,hasPrivilegedSetup} from './helpers/isolated-db.mjs';
// Действия владельца над склеенной жалобой (план 2026-12-02, задача 5).
// Владелец видит одну карточку «№4 · вместе с №2, №5», значит и кнопка должна
// менять статус всем участникам сразу: иначе они разъедутся по стадиям и
// карточка начнёт врать. Проверяем на настоящей тестовой базе: транзакция,
// статусы участников и одна строка ленты на группу.
const rid=()=>'bug_'+randomUUID().replaceAll('-','');
const uid=prefix=>prefix+'_'+randomUUID().replaceAll('-','');
const opId=()=>'op_'+randomUUID().replaceAll('-','');
// Схема: шаблон S24 не содержит таблиц жалоб, а действиям нужны решения (041),
// лента (042), шаг работы (043), группы (045) и карантин (055, его читает
// readBugReports). Как и bug-plan-db, доводим схему привилегированным
// bootstrap-соединением (docs/opyt-oshibok.md §40); без bootstrap она уже
// подготовлена снаружи.
let schemaReady=null;
const ensureSchema=()=>schemaReady??=(hasPrivilegedSetup()?applyMigrationsThrough(55):Promise.resolve([]));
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
  await ensureSchema();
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
const statusOf=async(pool,ws,id)=>(await pool.query(
  'SELECT status,prev_status,group_id,archived_reason,archive_note FROM bug_reports WHERE workspace_id=$1 AND report_id=$2',
  [ws,id])).rows[0];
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

// Карточка группы (задача 6): фронтенд рисует одну карточку на тему, поэтому
// ему нужен не только номер соседа, но и весь живой состав, ведущая жалоба и
// общий вердикт. Проверяем тот же список, что получает админка.
test('readBugReports: у участников группы полный состав, ведущая и вердикт',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 await withGroup(async({pool,ws,adminUid,groupId,reports,numbers})=>{
  const list=await readBugReports(pool,adminUid,{status:'all',limit:200});
  const byId=new Map(list.reports.map(row=>[row.report_id,row]));
  for(const report of reports){
   const row=byId.get(report.id);
   assert.ok(row.group,report.id);
   assert.equal(row.group.group_id,groupId,report.id);
   assert.equal(row.group.status,'open',report.id);
   // Состав — все живые участники по возрастанию номера, а не только соседи.
   assert.deepEqual(row.group.members.map(member=>member.number),numbers,report.id);
   // Ведущая — самая старая жалоба, её номер и показывает карточка.
   assert.equal(row.group.lead_number,numbers[0],report.id);
   assert.equal(row.group.verdict,null,report.id);
  }
  // Подпись «вместе с …» у ведущей по-прежнему перечисляет остальных.
  assert.deepEqual(byId.get(reports[0].id).group_numbers,numbers.slice(1));
  // Поля участника — те же, что нужны карточке: кто, что просил и в каком он
  // статусе. Ссылок на дубль нет — значит и номера нет.
  for(const [i,member] of byId.get(reports[0].id).group.members.entries()){
   assert.equal(member.author_name,'Автор Жалобы',String(i));
   assert.equal(member.message,`Сообщение ${reports[i].id}`,String(i));
   assert.equal(member.expected,null,String(i));
   assert.equal(member.status,'checked',String(i));
   assert.equal(member.severity,null,String(i));
   assert.equal(member.duplicate_of_number,null,String(i));
  }
 });
});

test('readBugReports: вердикт группы отдаётся как есть, без текстов',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 // `texts` — рабочий материал склейки: карточка берёт тексты из members, и
 // гонять их в каждом ответе списка незачем.
 const groupVerdict={category:'bug',severity:'high',cause:'общая причина',next_step:'поправить',
   summary:'итог по группе',at:'2031-01-01T00:00:00.000Z',texts:['Сообщение первое','Сообщение второе']};
 await withGroup(async({pool,ws,adminUid,reports})=>{
  const list=await readBugReports(pool,adminUid,{status:'all',limit:200});
  const row=list.reports.find(item=>item.report_id===reports[0].id);
  assert.deepEqual(row.group.verdict,{category:'bug',severity:'high',cause:'общая причина',
    next_step:'поправить',summary:'итог по группе',at:'2031-01-01T00:00:00.000Z'});
  assert.equal(row.group.verdict.texts,undefined);
 },{verdict:groupVerdict});
});

test('readBugReports: у одиночной жалобы поля group нет совсем',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 await withGroup(async({pool,ws,adminUid,reports})=>{
  const list=await readBugReports(pool,adminUid,{status:'all',limit:200});
  const row=list.reports.find(item=>item.report_id===reports[0].id);
  // Именно отсутствует, а не null: одиночная карточка должна выглядеть как раньше.
  assert.equal('group' in row,false);
  assert.equal(row.group_id,null);
  assert.deepEqual(row.group_numbers,[]);
 },{count:1});
});

test('readBugReports: ведущая в архиве — ведущей становится самый старый живой',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 await withGroup(async({pool,ws,adminUid,reports,numbers})=>{
  const list=await readBugReports(pool,adminUid,{status:'all',limit:200});
  const live=list.reports.find(row=>row.report_id===reports[1].id);
  assert.equal(live.group.lead_number,numbers[1]);
  assert.deepEqual(live.group.members.map(member=>member.number),numbers.slice(1));
  // Архивная жалоба в списке архива тоже получает группу, но ведущей она быть
  // не может: карточка ведёт по живой работе.
  const archive=await readBugReports(pool,adminUid,{status:'archive',limit:200});
  assert.equal(archive.reports.find(row=>row.report_id===reports[0].id).group.lead_number,numbers[1]);
 },{archivedAt:[0]});
});

test('readBugReports: номер дубля считается и по архивной жалобе',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 await withGroup(async({pool,ws,adminUid,reports,numbers})=>{
  // Ссылка ведёт на жалобу, которой в живых уже нет: номер всё равно должен
  // найтись, иначе карточка покажет «дубль №null».
  const oldId=rid();
  try{
   await insertReport(pool,ws,{id:oldId,uid:adminUid,at:-10,status:'archived',archivedAt:true,prevStatus:'checked',diagnosis:null});
   const oldNumber=await numberOf(pool,ws,oldId);
   await pool.query('UPDATE bug_reports SET duplicate_of=$3 WHERE workspace_id=$1 AND report_id=$2',[ws,reports[1].id,oldId]);
   // Старая жалоба встала в начало списка — номера участников пересчитываем,
   // иначе проверка сравнивала бы с номерами до вставки.
   const fresh=[];
   for(const report of reports)fresh.push(await numberOf(pool,ws,report.id));
   const list=await readBugReports(pool,adminUid,{status:'all',limit:200});
   const byId=new Map(list.reports.map(row=>[row.report_id,row]));
   assert.equal(byId.get(reports[1].id).group.members.find(member=>member.number===fresh[1]).duplicate_of_number,oldNumber);
   for(const i of [0,2])assert.equal(byId.get(reports[i].id).group.members.find(member=>member.number===fresh[i]).duplicate_of_number,null,String(i));
  }finally{
   await pool.query('DELETE FROM bug_reports WHERE workspace_id=$1 AND report_id=$2',[ws,oldId]);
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

test('«Отменить жалобу»: архив у всех, причина cancelled, причина необязательна',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 await withGroup(async({pool,ws,adminUid,groupId,reports,numbers})=>{
  const result=await bugOperation(pool,adminUid,{id:opId(),type:'bug.cancel',reportId:reports[1].id});
  for(const report of reports){
   const row=await statusOf(pool,ws,report.id);
   assert.equal(row.status,'archived',report.id);
   assert.equal(row.prev_status,'checked',report.id,'прежний статус сохранён для возврата');
   assert.equal(row.archived_reason,'cancelled',report.id);
   assert.equal(row.archive_note,'',report.id,'пустая причина допустима');
  }
  assert.equal(result.result.status,'archived');
  assert.equal(result.result.reason,'cancelled');
  assert.deepEqual(result.result.affected,numbers);
  const group=(await pool.query('SELECT status FROM bug_groups WHERE workspace_id=$1 AND group_id=$2',[ws,groupId])).rows[0];
  assert.equal(group.status,'closed');
  const events=await eventsOf(pool,ws,reports.map(r=>r.id));
  assert.equal(events.length,1);
  assert.equal(events[0].kind,'archived');
  assert.equal(events[0].title,`В архив: отменена · ${numbers.map(n=>`№${n}`).join(', ')}`);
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
