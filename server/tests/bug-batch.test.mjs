import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import pg from 'pg';
import {readBatches} from '../src/bug-store.mjs';
// Лента итераций пачечной обработки (план docs/superpowers/plans/2026-12-02-bug-batch-processing.md,
// задача 3). Главное требование владельца — прозрачность: видно, сколько жалоб
// попало в итерацию, какие из них склеились в одну задачу и что с задачей сейчас.
// Проверяем на настоящей тестовой базе: строки итерации, группировка по group_id,
// номера участников задачи, порядок «последняя сверху» и запрет для не-админа.
const rid=()=>'bug_'+randomUUID().replaceAll('-','');
const bid=()=>'bat_'+randomUUID().replaceAll('-','');
const uid=prefix=>prefix+'_'+randomUUID().replaceAll('-','');
const BASE=Date.parse('2033-01-01T00:00:00Z');
const insertBatch=async(pool,ws,row)=>{
  await pool.query(
    `INSERT INTO bug_batches(workspace_id,batch_id,status,sliced_at,cancel_until,started_at,finished_at,
       report_count,task_count,agent_count,note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [ws,row.id,row.status||'cut',new Date(BASE+(row.at||0)*1000),row.cancelAt?new Date(BASE+(row.at||0)*1000+180000):null,
     row.startedAt?new Date(BASE+(row.at||0)*1000):null,row.finishedAt?new Date(BASE+(row.at||0)*1000):null,
     row.reportCount||0,row.taskCount||0,row.agentCount||0,row.note||null]);
};
const insertReport=async(pool,ws,row)=>{
  await pool.query(
    `INSERT INTO bug_reports(workspace_id,report_id,uid,author_name,author_role,screen,screen_title,message,status,
       category,work_state,group_id,batch_id,diagnosis,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'worker',$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$14)`,
    [ws,row.id,row.uid,'Автор Жалобы',row.screen||'tabel',row.screenTitle||'Табель',
     row.message||`Сообщение ${row.id}`,row.status||'checked',row.category||'bug',row.workState||null,
     row.groupId||null,row.batchId||null,row.diagnosis?JSON.stringify(row.diagnosis):null,
     new Date(BASE+(row.at||0)*1000)]);
};
// Общий набор: старая итерация «готово» и свежая «окно отмены». В свежей две
// жалобы одной группы (одна задача) и одна одиночная (вторая задача).
const seed=async(pool,ws)=>{
  const adminUid=uid('bug_batch_admin');
  await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,'admin','active')",
    [adminUid,adminUid+'@test.local','Админ Пачек']);
  const oldBatch=bid(),newBatch=bid();
  const oldReport=rid(),gluedA=rid(),gluedB=rid(),single=rid();
  const groupId='grp_'+randomUUID().replaceAll('-','');
  await insertBatch(pool,ws,{id:oldBatch,status:'done',at:0,reportCount:1,taskCount:1,finishedAt:true});
  await insertBatch(pool,ws,{id:newBatch,status:'cut',at:600,reportCount:3,taskCount:2,cancelAt:true});
  await insertReport(pool,ws,{id:oldReport,uid:adminUid,batchId:oldBatch,at:10,status:'released',
    workState:'done',diagnosis:{understanding:{name:'кнопка выхода из смены'}}});
  await insertReport(pool,ws,{id:gluedA,uid:adminUid,batchId:newBatch,groupId,at:20,
    diagnosis:{understanding:{name:'строка состояния'}}});
  await insertReport(pool,ws,{id:gluedB,uid:adminUid,batchId:newBatch,groupId,at:21});
  // Одиночная жалоба без разбора: элемент берётся с экрана.
  await insertReport(pool,ws,{id:single,uid:adminUid,batchId:newBatch,at:22,screen:'line',screenTitle:'Линия'});
  return {adminUid,oldBatch,newBatch,oldReport,gluedA,gluedB,single,groupId};
};
const cleanup=async(pool,ws,data)=>{
  await pool.query('DELETE FROM bug_reports WHERE workspace_id=$1 AND report_id=ANY($2::text[])',
    [ws,[data.oldReport,data.gluedA,data.gluedB,data.single]]);
  await pool.query('DELETE FROM bug_batches WHERE workspace_id=$1 AND batch_id=ANY($2::text[])',
    [ws,[data.oldBatch,data.newBatch]]);
  await pool.query('DELETE FROM app_users WHERE uid=$1',[data.adminUid]);
};

test('readBatches: администратор видит итерации с задачами и числом жалоб',
  {skip:!process.env.TEST_DATABASE_URL},async()=>{
  const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
  const ws=process.env.WORKSPACE_ID||'main_workspace';
  const data=await seed(pool,ws);
  try{
    const list=await readBatches(pool,data.adminUid,{limit:50});
    assert.equal(list.format,'samosval-bug-batches');
    const fresh=list.batches.find(batch=>batch.batchId===data.newBatch);
    assert.ok(fresh,'свежая итерация есть в ленте');
    assert.equal(fresh.status,'cut');
    assert.equal(fresh.reportCount,3,'три жалобы в итерации');
    assert.equal(fresh.taskCount,2,'две задачи: склейка и одиночная');
    assert.ok(Number.isFinite(fresh.slicedAt)&&fresh.slicedAt>0,'у итерации есть время среза');
    assert.ok(Number.isFinite(fresh.cancelUntil)&&fresh.cancelUntil>fresh.slicedAt,'видно окно отмены');
    assert.equal(fresh.tasks.length,2,'задачи собраны по жалобам итерации');
    const glued=fresh.tasks.find(task=>task.members.length===2);
    assert.ok(glued,'две жалобы одной группы дали одну задачу');
    assert.equal(glued.key,data.groupId,'ключ задачи — группа');
    assert.equal(glued.element,'строка состояния','элемент из разбора ведущей жалобы');
    assert.ok(glued.lead_number>0,'у задачи есть номер ведущей жалобы');
    const lone=fresh.tasks.find(task=>task.members.length===1);
    assert.ok(lone,'одиночная жалоба — своя задача');
    assert.equal(lone.key,null,'у одиночной задачи ключа группы нет');
    assert.equal(lone.element,'Линия','без разбора элемент берётся с экрана');
    assert.equal(lone.status,'queued','итерация в окне отмены — задача в очереди');
    // Старая итерация тоже видна, со своим статусом и задачей.
    const older=list.batches.find(batch=>batch.batchId===data.oldBatch);
    assert.ok(older,'старая итерация не потеряна');
    assert.equal(older.reportCount,1);
    assert.equal(older.tasks[0].status,'done','выпущенная жалоба — задача готова');
  }finally{
    await cleanup(pool,ws,data);
    await pool.end();
  }
});

test('readBatches: не-администратор получает 403',{skip:!process.env.TEST_DATABASE_URL},async()=>{
  const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
  const ws=process.env.WORKSPACE_ID||'main_workspace';
  const data=await seed(pool,ws);
  const masterUid=uid('bug_batch_master');
  try{
    await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,'master','active')",
      [masterUid,masterUid+'@test.local','Мастер Пачек']);
    await assert.rejects(()=>readBatches(pool,masterUid,{limit:10}),
      error=>error.code==='forbidden'&&error.status===403);
  }finally{
    await pool.query('DELETE FROM app_users WHERE uid=$1',[masterUid]);
    await cleanup(pool,ws,data);
    await pool.end();
  }
});

test('readBatches: последняя итерация первая, номера убывают',{skip:!process.env.TEST_DATABASE_URL},async()=>{
  const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
  const ws=process.env.WORKSPACE_ID||'main_workspace';
  const data=await seed(pool,ws);
  try{
    const list=await readBatches(pool,data.adminUid,{limit:50});
    const freshIndex=list.batches.findIndex(batch=>batch.batchId===data.newBatch);
    const oldIndex=list.batches.findIndex(batch=>batch.batchId===data.oldBatch);
    assert.ok(freshIndex>=0&&oldIndex>=0,'обе итерации в ленте');
    assert.ok(freshIndex<oldIndex,'свежая итерация стоит выше старой');
    const numbers=list.batches.map(batch=>batch.number);
    assert.deepEqual(numbers,[...numbers].sort((a,b)=>b-a),'лента идёт по убыванию номера');
    assert.ok(list.batches[freshIndex].number>list.batches[oldIndex].number,'номер свежей больше');
  }finally{
    await cleanup(pool,ws,data);
    await pool.end();
  }
});

test('readBatches: задача несёт склеенные номера участников',{skip:!process.env.TEST_DATABASE_URL},async()=>{
  const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
  const ws=process.env.WORKSPACE_ID||'main_workspace';
  const data=await seed(pool,ws);
  try{
    const list=await readBatches(pool,data.adminUid,{limit:50});
    const fresh=list.batches.find(batch=>batch.batchId===data.newBatch);
    const glued=fresh.tasks.find(task=>task.members.length===2);
    assert.ok(glued,'задача из двух жалоб есть');
    // Номера жалоб считаются по всей базе, поэтому сверяем с тем, что лежит в
    // строках: лента обязана показать те же номера, что и карточка жалобы.
    const rows=(await pool.query(
      `SELECT report_id,(SELECT count(*)::int FROM bug_reports n
         WHERE n.workspace_id=b.workspace_id AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
         FROM bug_reports b WHERE b.workspace_id=$1 AND b.report_id=ANY($2::text[])`,
      [ws,[data.gluedA,data.gluedB]])).rows;
    const expected=rows.map(row=>Number(row.number)).sort((a,b)=>a-b);
    const actual=glued.members.map(member=>member.number).sort((a,b)=>a-b);
    assert.deepEqual(actual,expected,'участники задачи — жалобы группы со своими номерами');
    assert.equal(glued.lead_number,expected[0],'ведущая — самая старая жалоба задачи');
    assert.ok(glued.members.every(member=>member.author_name==='Автор Жалобы'),'у участников есть автор');
    assert.ok(glued.members.every(member=>member.status==='checked'),'статус участника виден');
    assert.ok(glued.members.every(member=>member.category==='bug'),'категория участника видна');
  }finally{
    await cleanup(pool,ws,data);
    await pool.end();
  }
});
