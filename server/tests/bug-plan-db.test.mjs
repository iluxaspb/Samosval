import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import pg from 'pg';
import {applyMigrationsThrough,hasPrivilegedSetup} from './helpers/isolated-db.mjs';
import {bugOperation,readBugReports,readPlan,submitBugReport} from '../src/bug-store.mjs';
// План на будущее в хранилище (договор docs/bug-report-20261201.md, раздел 9).
// Сообщение с галочкой — обычная строка bug_reports с kind='plan': так
// достаются квитанции и очередь, но в списке жалоб, счётчиках и статистике
// такого сообщения быть не должно. Пункт плана живёт в bug_plan_items, а
// кнопка «Приступить» (операция plan.start) создаёт из него жалобу-задачу.
//
// База общая (TEST_DATABASE_URL), поэтому все числа сверяются как разница
// «до/после»: в тестовой базе уже лежат чужие жалобы и пункты, и жёсткое
// «counts.new===0» краснело бы от соседа, а не от ошибки в коде.
const rid=()=>'bug_'+randomUUID().replaceAll('-','');
const iid=()=>'plan_'+randomUUID().replaceAll('-','');
const uid=prefix=>prefix+'_'+randomUUID().replaceAll('-','');
const opId=()=>'op_'+randomUUID().replaceAll('-','');
// Время задаём сами и с большим шагом: порядок строк в базе должен быть
// однозначным, иначе номера пунктов и жалоб зависели бы от скорости вставки.
const BASE=Date.parse('2032-01-01T00:00:00Z');
const insertItem=async(pool,ws,row)=>{
  await pool.query(
    `INSERT INTO bug_plan_items(workspace_id,item_id,title,detail,screen,status,sources,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$8)`,
    [ws,row.itemId,row.title||'Липкая шапка в табеле',row.detail||'Чтобы шапка не уезжала при прокрутке',
     row.screen||'tabel',row.status||'planned',JSON.stringify(row.sources||[{report_id:rid(),number:3,uid:'u_1',
       author_name:'Илья',text:'Хочу липкую шапку в табеле',at:'2026-12-02T10:00:00.000Z'}]),
     new Date(BASE+(row.at||0)*1000)]);
};

// Схему доводим до 055 привилегированным соединением стенда: цель клонируется
// из шаблона S24, а список и чтение жалоб (readBugReports, submitBugReport)
// работают с колонками карантина из 055 (quarantined_at, repeat_count) поверх
// таблиц плана из 052. Как у bug-store-events. Локально шаг пропускается.
// Один раз на файл: повторный вызов — лишний проход по всем миграциям.
let schemaReady=null;
const ensurePlanSchema=()=>schemaReady??=(hasPrivilegedSetup()?applyMigrationsThrough(55):Promise.resolve([]));

// Общая обвязка: администратор, второй (обычный) пользователь, уборка после.
async function withPlan(run){
  await ensurePlanSchema();
  const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
  const ws=process.env.WORKSPACE_ID||'main_workspace';
  const adminUid=uid('bug_plan_admin'),adminName='Админ Плана';
  const workerUid=uid('bug_plan_worker');
  const itemIds=[],reportIds=[];
  try{
    await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,'admin','active')",
      [adminUid,adminUid+'@test.local',adminName]);
    await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,'worker','active')",
      [workerUid,workerUid+'@test.local','Работяга']);
    return await run({pool,ws,adminUid,adminName,workerUid,itemIds,reportIds});
  }finally{
    // Пункты и созданные задачи убираем по своим id: чужие строки базы
    // трогать нельзя, прогон идёт на общей тестовой базе.
    await pool.query('DELETE FROM bug_events WHERE workspace_id=$1 AND actor_uid=$2',[ws,adminUid]).catch(()=>{});
    await pool.query('DELETE FROM bug_report_receipts WHERE uid=$1',[adminUid]).catch(()=>{});
    if(reportIds.length)await pool.query('DELETE FROM bug_reports WHERE workspace_id=$1 AND report_id=ANY($2::text[])',[ws,reportIds]).catch(()=>{});
    await pool.query('DELETE FROM bug_reports WHERE workspace_id=$1 AND uid=$2',[ws,adminUid]).catch(()=>{});
    if(itemIds.length)await pool.query('DELETE FROM bug_plan_items WHERE workspace_id=$1 AND item_id=ANY($2::text[])',[ws,itemIds]).catch(()=>{});
    await pool.query('DELETE FROM app_users WHERE uid=ANY($1::text[])',[[adminUid,workerUid]]).catch(()=>{});
    await pool.end();
  }
}
const itemOf=async(pool,ws,itemId)=>(await pool.query(
  'SELECT item_id,title,detail,status,task_report_id,sources FROM bug_plan_items WHERE workspace_id=$1 AND item_id=$2',[ws,itemId])).rows[0];

test('сообщение-план не попадает в список жалоб, а попадает в план',{skip:!process.env.TEST_DATABASE_URL},async()=>{
  await withPlan(async({pool,ws,adminUid,reportIds})=>{
    // Снимок «до»: список, счётчики и статистика считаются по всей базе, и
    // сравнивать их можно только с ними же до отправки пожелания.
    const before=await readBugReports(pool,adminUid,{status:'all'});
    const reportId=rid();reportIds.push(reportId);
    const saved=await submitBugReport(pool,adminUid,{reportId,kind:'plan',screen:'tabel',
      message:'Хочу липкую шапку в таблице',tech:{version:'1.17.34'}});
    assert.equal(saved.reportId,reportId);
    // В списке жалоб, в счётчиках и в статистике пожелания нет: иначе бейдж
    // «жалобы» врал бы, а владелец искал бы сломанное там, где его нет.
    const after=await readBugReports(pool,adminUid,{status:'all'});
    assert.equal(after.reports.some(row=>row.report_id===reportId),false,'план попал в список жалоб');
    for(const name of Object.keys(after.counts))assert.equal(after.counts[name],before.counts[name],`план попал в счётчик ${name}`);
    for(const name of Object.keys(after.categories))assert.equal(after.categories[name],before.categories[name],`план попал в разбивку ${name}`);
    for(const name of ['total','confirmed','released','working','waiting','archived'])assert.equal(after.stats[name],before.stats[name],`план попал в статистику ${name}`);
    assert.deepEqual(after.stats.authors,before.stats.authors,'план попал в список авторов');
    assert.deepEqual(after.stats.fixers,before.stats.fixers,'план попал в рейтинг выпусков');
    // В плане пункта ещё нет: его создаёт служба плана, а не отправка.
    const plan=await readPlan(pool,adminUid);
    assert.equal(plan.format,'samosval-bugs-plan');
    assert.deepEqual(Object.keys(plan.counts).sort(),['done','dropped','planned','working']);
    assert.equal(plan.items.some(item=>item.sources.some(source=>source.report_id===reportId)),false,'пункт создан отправкой');
    // Пометка сообщения: служба плана возьмёт его именно по plan_state='new'.
    const row=(await pool.query('SELECT kind,plan_state,plan_item_id FROM bug_reports WHERE workspace_id=$1 AND report_id=$2',
      [ws,reportId])).rows[0];
    assert.equal(row.kind,'plan');
    assert.equal(row.plan_state,'new');
    assert.equal(row.plan_item_id,null);
  });
});

test('plan.start создаёт одну задачу и связывает пункт',{skip:!process.env.TEST_DATABASE_URL},async()=>{
  await withPlan(async({pool,ws,adminUid,adminName,itemIds,reportIds})=>{
    const itemId=iid();itemIds.push(itemId);
    await insertItem(pool,ws,{itemId});
    // Номер пункта — место по времени появления, и в общей базе перед нашим
    // пунктом уже могут стоять чужие. Берём ожидаемый номер из самого чтения.
    const expected=(await readPlan(pool,adminUid)).items.find(item=>item.item_id===itemId);
    assert.ok(expected,'пункт не читается планом');
    const id=opId();
    const receipt=await bugOperation(pool,adminUid,{id,type:'plan.start',itemId});
    assert.equal(receipt.outcome,'confirmed');
    assert.equal(receipt.result.itemId,itemId);
    assert.equal(receipt.result.itemNumber,expected.number);
    assert.equal(receipt.result.status,'working');
    assert.match(receipt.result.taskReportId,/^bug_[a-f0-9]{32}$/);
    assert.ok(Number.isInteger(receipt.result.taskNumber)&&receipt.result.taskNumber>=1);
    reportIds.push(receipt.result.taskReportId);
    // Задача — обычная жалоба службы: вид complaint, категория «предложение»,
    // экран из пункта, автор — владелец, ссылка на пункт в diagnosis.
    const task=(await pool.query('SELECT * FROM bug_reports WHERE workspace_id=$1 AND report_id=$2',
      [ws,receipt.result.taskReportId])).rows[0];
    assert.equal(task.kind,'complaint');
    assert.equal(task.category,'suggestion');
    assert.equal(task.screen,'tabel');
    assert.equal(task.status,'new');
    assert.equal(task.uid,adminUid);
    assert.equal(task.author_name,adminName);
    assert.match(task.message,/Липкая шапка в табеле/);
    assert.match(task.message,/Просили: Илья/);
    assert.deepEqual(task.diagnosis.plan,{item_id:itemId,number:expected.number});
    // Пункт переведён в работу и помнит задачу.
    const item=await itemOf(pool,ws,itemId);
    assert.equal(item.status,'working');
    assert.equal(item.task_report_id,receipt.result.taskReportId);
    // Лента «Ход работы»: владелец видит, что пункт взят в работу.
    const events=(await pool.query('SELECT kind,title,report_id FROM bug_events WHERE workspace_id=$1 AND report_id=$2',
      [ws,receipt.result.taskReportId])).rows;
    assert.equal(events.length,1);
    assert.equal(events[0].kind,'plan_start');
    assert.match(events[0].title,/Взято в работу: Липкая шапка в табеле/);
    // Повтор того же запроса (двойное нажатие, повтор после потери связи) —
    // квитанция, а не вторая задача.
    const replay=await bugOperation(pool,adminUid,{id,type:'plan.start',itemId});
    assert.equal(replay.replayed,true);
    assert.equal(replay.result.taskReportId,receipt.result.taskReportId);
    const count=Number((await pool.query('SELECT count(*)::int AS n FROM bug_reports WHERE workspace_id=$1 AND uid=$2',
      [ws,adminUid])).rows[0].n);
    assert.equal(count,1,'повторная операция создала вторую задачу');
    // Пункт уже в работе: второй запуск — отказ, а не вторая задача.
    await assert.rejects(bugOperation(pool,adminUid,{id:opId(),type:'plan.start',itemId}),
      error=>error.code==='bug-plan-item-not-startable');
  });
});

test('план только копится: пункт и источники остаются после «убрать»',{skip:!process.env.TEST_DATABASE_URL},async()=>{
  await withPlan(async({pool,ws,adminUid,itemIds})=>{
    const itemId=iid();itemIds.push(itemId);
    await insertItem(pool,ws,{itemId,at:0});
    const dropped=await bugOperation(pool,adminUid,{id:opId(),type:'plan.drop',itemId,note:'решили не делать'});
    assert.equal(dropped.result.status,'dropped');
    const item=await itemOf(pool,ws,itemId);
    assert.equal(item.status,'dropped');
    // Сообщения не потеряны, причина убирания записана рядом с пунктом.
    assert.equal(item.sources.length,1);
    assert.match(item.detail,/решили не делать/);
    const plan=await readPlan(pool,adminUid);
    const found=plan.items.find(entry=>entry.item_id===itemId);
    assert.ok(found,'убранный пункт исчез из плана');
    assert.equal(found.status,'dropped');
    assert.equal(found.sources.length,1);
    // Убранный пункт заново в работу не берётся: причина уже записана.
    await assert.rejects(bugOperation(pool,adminUid,{id:opId(),type:'plan.start',itemId}),
      error=>error.code==='bug-plan-item-not-startable');
  });
});

test('план читает только администратор',{skip:!process.env.TEST_DATABASE_URL},async()=>{
  await withPlan(async({pool,workerUid})=>{
    await assert.rejects(readPlan(pool,workerUid),error=>error.status===403);
  });
});
