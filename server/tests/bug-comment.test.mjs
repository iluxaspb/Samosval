import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import pg from 'pg';
import {bugOperation,readBugReports} from '../src/bug-store.mjs';
import {applyMigrationsThrough,hasPrivilegedSetup} from './helpers/isolated-db.mjs';
// Комментарий владельца к жалобе (решение владельца 02.12.2026, задача №3):
// кнопка «💬 Изменить» в админке. Владелец пишет, что хочет видеть, служба
// заново разбирает жалобу с учётом комментария, а исполнитель видит текст.
// Проверяем на настоящей тестовой базе: комментарий дописывается массивом,
// понимание сбрасывается (иначе доразбор не запустится), статус возвращается
// в «проверена», в ленте появляется одна строка. Архивную жалобу менять нельзя.
const rid=()=>'bug_'+randomUUID().replaceAll('-','');
const uid=prefix=>prefix+'_'+randomUUID().replaceAll('-','');
const opId=()=>'op_'+randomUUID().replaceAll('-','');
// Схема: шаблон S24 не содержит таблиц жалоб, а тесту нужны лента событий
// (042), комментарии владельца (047), карантин (055) и поля предварительного
// разбора (061). Как и bug-plan-db, доводим схему привилегированным
// bootstrap-соединением (docs/opyt-oshibok.md §40); без bootstrap схема уже
// подготовлена снаружи.
let schemaReady=null;
const ensureSchema=()=>schemaReady??=(hasPrivilegedSetup()?applyMigrationsThrough(61):Promise.resolve([]));
const BASE=Date.parse('2032-01-01T00:00:00Z');
const insertReport=async(pool,ws,row)=>{
  await pool.query(
    `INSERT INTO bug_reports(workspace_id,report_id,uid,author_name,author_role,screen,message,status,
       diagnosis,created_at,updated_at,archived_at,prev_status)
     VALUES ($1,$2,$3,$4,'worker','tabel',$5,$6,$7::jsonb,$8,$8,$9,$10)`,
    [ws,row.id,row.uid,'Автор Жалобы',row.message||`Сообщение ${row.id}`,row.status||'checked',
     row.diagnosis?JSON.stringify(row.diagnosis):null,new Date(BASE+(row.at||0)*1000),
     row.archivedAt?new Date(BASE+(row.at||0)*1000):null,row.archivedAt?'checked':null]);
};

test('bug.comment: комментарий сохраняется, понимание сбрасывается, жалоба возвращается в очередь',
  {skip:!process.env.TEST_DATABASE_URL},async()=>{
  await ensureSchema();
  const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
  const ws=process.env.WORKSPACE_ID||'main_workspace';
  const adminUid=uid('bug_comment_admin'),adminName='Админ Комментариев';
  const live=rid(),archived=rid();
  try{
    await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,'admin','active')",
      [adminUid,adminUid+'@test.local',adminName]);
    // Живая жалоба уже разобрана: у неё есть understanding — его и сбрасываем.
    await insertReport(pool,ws,{id:live,uid:adminUid,status:'ready',at:0,
      diagnosis:{verdict:'confirmed',understanding:{element:'presence-online-counter',essence:'два вместо одного'}}});
    await insertReport(pool,ws,{id:archived,uid:adminUid,status:'archived',at:1,archivedAt:true});
    // Готовый предварительный разбор (05.12.2026): комментарий меняет
    // требование, поэтому старая причина должна быть сброшена.
    await pool.query(
      `UPDATE bug_reports SET analysis_state='ready',analysis=$3::jsonb,analysis_started_at=now(),
              analysis_at=now(),analysis_sha='abc',analysis_tries=1,analysis_session_id='ses_test'
        WHERE workspace_id=$1 AND report_id=$2`,
      [ws,live,JSON.stringify({cause:'старая причина',plan:'старый план',sha:'abc'})]);

    const receipt=await bugOperation(pool,adminUid,{id:opId(),type:'bug.comment',reportId:live,
      note:'Снизу строку убрать совсем, сверху — 14 px бегущей строкой'});
    const result=receipt.result;
    assert.equal(result.reportId,live);
    assert.equal(result.status,'checked');
    assert.equal(result.reanalysis,true);

    const row=(await pool.query(
      'SELECT status,notes,diagnosis,work_state FROM bug_reports WHERE workspace_id=$1 AND report_id=$2',
      [ws,live])).rows[0];
    assert.equal(row.status,'checked','жалоба возвращается в очередь разбора');
    assert.equal(row.notes.length,1,'комментарий дописан одним элементом');
    assert.equal(row.notes[0].text,'Снизу строку убрать совсем, сверху — 14 px бегущей строкой');
    assert.equal(row.notes[0].by,adminName);
    assert.ok(Number.isFinite(Date.parse(row.notes[0].at)),'у комментария есть время');
    assert.equal(row.diagnosis.understanding,null,
      'понимание сброшено: иначе служба не перечитает жалобу');
    assert.equal(row.diagnosis.verdict,'confirmed','остальной разбор не потерян');

    // Предварительный разбор сброшен: иначе служба сочла бы старую причину
    // свежей и не перечитала жалобу с учётом комментария.
    const analysisRow=(await pool.query(
      `SELECT analysis_state,analysis,analysis_started_at,analysis_tries,analysis_session_id
         FROM bug_reports WHERE workspace_id=$1 AND report_id=$2`,[ws,live])).rows[0];
    assert.equal(analysisRow.analysis_state,null,'готовый разбор сброшен');
    assert.equal(analysisRow.analysis,null,'старая причина не остаётся');
    assert.equal(analysisRow.analysis_started_at,null,'время старого разбора стёрто');
    assert.equal(analysisRow.analysis_tries,0,'попытки разбора начинаются заново');
    assert.equal(analysisRow.analysis_session_id,'ses_test',
      'сессию разбора оставляем службе: она прервёт её на ближайшем проходе');

    // Второй комментарий дописывается, а не заменяет первый.
    await bugOperation(pool,adminUid,{id:opId(),type:'bug.comment',reportId:live,note:'И ещё: кнопки в шапку'});
    const notes=(await pool.query(
      'SELECT notes FROM bug_reports WHERE workspace_id=$1 AND report_id=$2',[ws,live])).rows[0].notes;
    assert.equal(notes.length,2,'комментарии копятся по порядку');
    assert.equal(notes[1].text,'И ещё: кнопки в шапку');

    // Лента: одна строка на комментарий, с текстом в подробностях.
    const events=(await pool.query(
      `SELECT kind,title,detail FROM bug_events
        WHERE workspace_id=$1 AND report_id=$2 ORDER BY id`,[ws,live])).rows;
    assert.equal(events.length,2,'по строке ленты на каждый комментарий');
    assert.equal(events[0].kind,'comment');
    assert.equal(events[0].title,'Комментарий владельца');
    assert.equal(events[0].detail,'Снизу строку убрать совсем, сверху — 14 px бегущей строкой');

    // Карточка отдаёт комментарии вместе с жалобой: без этого владелец их не увидит.
    const list=await readBugReports(pool,adminUid,{status:'all',limit:50});
    const card=list.reports.find(report=>report.report_id===live);
    assert.ok(card,'жалоба есть в списке');
    assert.equal(card.notes.length,2,'список отдаёт комментарии');

    // Архивную жалобу менять нельзя: сначала «Вернуть».
    await assert.rejects(
      () => bugOperation(pool,adminUid,{id:opId(),type:'bug.comment',reportId:archived,note:'ещё правка'}),
      error => error.code==='bug-report-archived');
  }finally{
    await pool.query('DELETE FROM bug_events WHERE workspace_id=$1 AND report_id=ANY($2::text[])',[ws,[live,archived]]);
    await pool.query('DELETE FROM bug_reports WHERE workspace_id=$1 AND report_id=ANY($2::text[])',[ws,[live,archived]]);
    await pool.query('DELETE FROM app_users WHERE uid=$1',[adminUid]);
    await pool.end();
  }
});
