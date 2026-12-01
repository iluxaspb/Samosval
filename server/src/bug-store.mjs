import {createHash} from 'node:crypto';
import {fail} from './tabel-access.mjs';
import {moscowTime} from './moscow-time.mjs';
import {normalizeBugReport,normalizeBugOperation,bugReward,bugRateLimit,isBugReporterAllowed,STATUSES,CATEGORIES,CATEGORY_LABELS} from './bug-rules.mjs';
const WS=process.env.WORKSPACE_ID||'main_workspace';
const profile=async(client,uid,lock='')=>(await client.query('SELECT uid,email,display_name,role,status,profile FROM app_users WHERE uid=$1 '+lock,[uid])).rows[0];
const active=row=>row?.status==='active'&&!row.profile?.deleted;
// Номер жалобы не хранится в таблице (см. комментарий миграции 039): это её
// место по возрастанию created_at. Так номер одинаков в списке, в ответе на
// отправку и в причине начисления монет, и не требует ни счётчика, ни
// последовательности, которую пришлось бы пересчитывать при восстановлении.
const NUMBER_OF='(SELECT count(*) FROM bug_reports n WHERE n.workspace_id=b.workspace_id AND (n.created_at,n.report_id)<=(b.created_at,b.report_id))';
// Номер конкретной жалобы. Сравнение идёт целиком в базе: дата, переданная из
// JS, теряет микросекунды, и строка оказывалась «новее» самой себя.
const NUMBER_QUERY=`SELECT count(*) AS n FROM bug_reports n JOIN bug_reports b
  ON b.workspace_id=n.workspace_id AND b.report_id=$2
  WHERE n.workspace_id=$1 AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)`;
// Поля строки отдаются как в базе (`author_name`, `created_at`, …): так их ждёт
// админка и так записано в договоре §5 («…поля строки»). Время — миллисекунды,
// чтобы клиент не разбирал строки и часовые пояса.
const reportRow=row=>({report_id:row.report_id,uid:row.uid,author_name:row.author_name,author_role:row.author_role,
  referrer_uid:row.referrer_uid,referrer_name:row.referrer_name,screen:row.screen,screen_title:row.screen_title,
  kind:row.kind,message:row.message,expected:row.expected,tech:row.tech||{},version:row.version,build:row.build,
  channel:row.channel,status:row.status,category:row.category||null,severity:row.severity,value_score:row.value_score,
  reward_coins:Number(row.reward_coins||0),fixer_uid:row.fixer_uid,fixer_name:row.fixer_name,
  fix_version:row.fix_version,duplicate_of:row.duplicate_of,diagnosis:row.diagnosis||null,
  created_at:new Date(row.created_at).getTime(),updated_at:new Date(row.updated_at).getTime()});

export async function submitBugReport(pool,uid,input){
  const bug=normalizeBugReport(input);
  const hash=createHash('sha256').update(JSON.stringify(bug)).digest('hex'),client=await pool.connect();
  try{
    await client.query('BEGIN');
    const author=await profile(client,uid,'FOR SHARE');
    if(!active(author))throw fail('forbidden',403);
    if(!isBugReporterAllowed(author))throw fail('bug-report-not-allowed',403);
    // Квитанция по reportId: телефон повторяет отправку после потери связи и
    // обязан получить тот же номер, а не вторую жалобу.
    const inserted=await client.query("INSERT INTO bug_report_receipts(operation_id,uid,request_hash,result) VALUES ($1,$2,$3,'{}'::jsonb) ON CONFLICT DO NOTHING RETURNING operation_id",[bug.reportId,uid,hash]);
    if(!inserted.rowCount){
      const old=(await client.query('SELECT uid,request_hash,result FROM bug_report_receipts WHERE operation_id=$1',[bug.reportId])).rows[0];
      if(!old||old.uid!==uid||old.request_hash!==hash)throw fail('operation-id-reused',409);
      await client.query('COMMIT');
      return {...old.result,replayed:true};
    }
    // Частота считается по созданным жалобам: дубль строки не создаёт, поэтому
    // и лимит не тратит.
    const {limit,windowMs}=bugRateLimit(author.role);
    const recent=Number((await client.query("SELECT count(*) AS n FROM bug_reports WHERE workspace_id=$1 AND uid=$2 AND created_at > now() - ($3::text || ' milliseconds')::interval",[WS,uid,String(windowMs)])).rows[0].n);
    if(recent>=limit)throw fail('bug-report-rate-limit',429);
    // Дубль: та же учётная запись, тот же экран и совпадающий текст без регистра
    // и лишних пробелов за последние 24 часа.
    const duplicate=(await client.query(
      `SELECT b.report_id, b.status, ${NUMBER_OF}::int AS number
         FROM bug_reports b
        WHERE b.workspace_id=$1 AND b.uid=$2 AND b.screen=$3
          AND lower(regexp_replace(b.message,'\\s+',' ','g'))=lower($4)
          AND b.created_at > now() - interval '24 hours'
        ORDER BY b.created_at LIMIT 1`,
      [WS,uid,bug.screen,bug.message.replace(/\s+/g,' ')])).rows[0];
    if(duplicate){
      const result={reportId:duplicate.report_id,number:Number(duplicate.number),status:duplicate.status,duplicate:true};
      await client.query('UPDATE bug_report_receipts SET result=$2::jsonb WHERE operation_id=$1',[bug.reportId,JSON.stringify(result)]);
      await client.query('COMMIT');
      return result;
    }
    // Пригласивший — тот, кто одобрил учётную запись (profile.decisionBy).
    const referrer=typeof author.profile?.decisionBy==='string'&&author.profile.decisionBy
      ? (await client.query('SELECT uid,display_name FROM app_users WHERE uid=$1',[author.profile.decisionBy])).rows[0]||null
      : null;
    const saved=(await client.query(
      `INSERT INTO bug_reports(workspace_id,report_id,uid,author_name,author_role,referrer_uid,referrer_name,
         screen,screen_title,kind,message,expected,tech,version,build,channel)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16)
       RETURNING report_id`,
      [WS,bug.reportId,uid,author.display_name,author.role,referrer?.uid||null,referrer?.display_name||null,
       bug.screen,bug.screenTitle||null,bug.kind,bug.message,bug.expected||null,JSON.stringify(bug.tech),
       bug.tech.version||null,bug.tech.build||null,bug.tech.channel||null])).rows[0];
    const number=Number((await client.query(NUMBER_QUERY,[WS,saved.report_id])).rows[0].n);
    const result={reportId:bug.reportId,number,status:'new',duplicate:false};
    await client.query('UPDATE bug_report_receipts SET result=$2::jsonb WHERE operation_id=$1',[bug.reportId,JSON.stringify(result)]);
    await client.query('COMMIT');
    return result;
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}

export async function readBugReports(pool,uid,query={}){
  const status=typeof query.status==='string'?query.status.trim():'';
  if(status&&status!=='all'&&!STATUSES.includes(status))throw fail('invalid-bug-query');
  // Фильтр по категории: «все» и «ещё не определена» (жалоба только пришла,
  // служба проверки её ещё не смотрела).
  const category=typeof query.category==='string'?query.category.trim():'';
  if(category&&category!=='all'&&category!=='none'&&!CATEGORIES.includes(category))throw fail('invalid-bug-query');
  const rawLimit=Number(query.limit);
  const limit=Number.isInteger(rawLimit)&&rawLimit>0?Math.min(rawLimit,200):50;
  const client=await pool.connect();
  try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const actor=await profile(client,uid);
    if(!active(actor)||actor.role!=='admin')throw fail('forbidden',403);
    // Номер считается до фильтра: «Жалоба №12» — это место жалобы в общем
    // списке, а не в выбранном статусе.
    const rows=(await client.query(
      `SELECT * FROM (SELECT b.*, row_number() OVER (ORDER BY b.created_at, b.report_id) AS number
                        FROM bug_reports b WHERE b.workspace_id=$1) t
        WHERE ($2::text='' OR status=$2)
          AND ($4::text='' OR ($4::text='none' AND category IS NULL) OR category=$4)
        ORDER BY created_at DESC, report_id DESC LIMIT $3`,
      [WS,status==='all'?'':status,limit,category==='all'?'':category])).rows;
    const steps=rows.length?(await client.query(
      'SELECT report_id,stage,detail,ok,at FROM bug_report_steps WHERE workspace_id=$1 AND report_id=ANY($2::text[]) ORDER BY report_id,step_no',
      [WS,rows.map(row=>row.report_id)])).rows:[];
    const stepMap=new Map();
    for(const step of steps){
      const list=stepMap.get(step.report_id)||[];
      list.push({stage:step.stage,detail:step.detail,ok:step.ok===null?null:step.ok===true,at:new Date(step.at).getTime()});
      stepMap.set(step.report_id,list);
    }
    const countRows=(await client.query('SELECT status,count(*)::int AS n FROM bug_reports WHERE workspace_id=$1 GROUP BY status',[WS])).rows;
    const counts=Object.fromEntries(STATUSES.map(name=>[name,0]));
    for(const row of countRows)if(row.status in counts)counts[row.status]=Number(row.n);
    // Разбивка по категориям: сколько багов, предложений, критичных и сколько
    // ещё не разобрано («не определена»). Считается по всей базе, а не по
    // фильтру — иначе фильтр обнулял бы остальные счётчики.
    const categoryRows=(await client.query('SELECT category,count(*)::int AS n FROM bug_reports WHERE workspace_id=$1 GROUP BY category',[WS])).rows;
    const categories=Object.fromEntries([...CATEGORIES,'none'].map(name=>[name,0]));
    for(const row of categoryRows){
      if(row.category===null)categories.none=Number(row.n);
      else if(row.category in categories)categories[row.category]=Number(row.n);
    }
    // «Подтверждено» — вердикт проверки confirmed/likely: именно такие жалобы
    // владелец считает полезными, независимо от того, исправлены они или нет.
    const totals=(await client.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE diagnosis->>'verdict' IN ('confirmed','likely'))::int AS confirmed,
              count(*) FILTER (WHERE status='fixed')::int AS fixed,
              coalesce(sum(reward_coins),0)::int AS coins
         FROM bug_reports WHERE workspace_id=$1`,[WS])).rows[0];
    const authors=(await client.query(
      `SELECT uid,(array_agg(author_name ORDER BY created_at DESC))[1] AS name,
              count(*)::int AS reports,
              count(*) FILTER (WHERE diagnosis->>'verdict' IN ('confirmed','likely'))::int AS confirmed,
              count(*) FILTER (WHERE status='fixed')::int AS fixed,
              coalesce(sum(reward_coins),0)::int AS coins
         FROM bug_reports WHERE workspace_id=$1
        GROUP BY uid ORDER BY reports DESC, coins DESC, uid`,[WS])).rows.map(row=>({uid:row.uid,name:row.name,reports:Number(row.reports),confirmed:Number(row.confirmed),fixed:Number(row.fixed),coins:Number(row.coins)}));
    const fixers=(await client.query(
      `SELECT fixer_uid AS uid,(array_agg(fixer_name ORDER BY updated_at DESC))[1] AS name,
              count(*)::int AS fixed,
              round((avg(extract(epoch FROM (updated_at-created_at)))/3600.0)::numeric,1) AS avg_hours
         FROM bug_reports WHERE workspace_id=$1 AND fixer_uid IS NOT NULL
        GROUP BY fixer_uid ORDER BY fixed DESC, uid`,[WS])).rows.map(row=>({uid:row.uid,name:row.name,fixed:Number(row.fixed),avgHours:Number(row.avg_hours||0)}));
    const state=(await client.query('SELECT last_run_at,note FROM bug_worker_state WHERE workspace_id=$1',[WS])).rows[0];
    const worker={alive:false,lastRunAt:null,note:state?.note||null};
    if(state?.last_run_at){
      worker.lastRunAt=new Date(state.last_run_at).getTime();
      // Разборщик ходит раз в 2 минуты; 10 минут тишины — уже «остановлен».
      worker.alive=Date.now()-worker.lastRunAt<=10*60*1000;
    }
    await client.query('COMMIT');
    return {format:'samosval-bugs',version:1,source:'ubuntu',worker,counts,categories,
      reports:rows.map(row=>({...reportRow(row),number:Number(row.number),steps:stepMap.get(row.report_id)||[]})),
      stats:{total:Number(totals.total),confirmed:Number(totals.confirmed),fixed:Number(totals.fixed),coins:Number(totals.coins),authors,fixers}};
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}

export async function bugOperation(pool,uid,input){
  const op=normalizeBugOperation(input),hash=createHash('sha256').update(JSON.stringify(op)).digest('hex'),client=await pool.connect();
  try{
    await client.query('BEGIN');
    const actor=await profile(client,uid,'FOR SHARE');
    if(!active(actor)||actor.role!=='admin')throw fail('forbidden',403);
    const inserted=await client.query("INSERT INTO bug_report_receipts(operation_id,uid,request_hash,result) VALUES ($1,$2,$3,'{}'::jsonb) ON CONFLICT DO NOTHING RETURNING operation_id",[op.id,uid,hash]);
    if(!inserted.rowCount){
      const old=(await client.query('SELECT uid,request_hash,result FROM bug_report_receipts WHERE operation_id=$1',[op.id])).rows[0];
      if(!old||old.uid!==uid||old.request_hash!==hash)throw fail('operation-id-reused',409);
      await client.query('COMMIT');
      return {...old.result,replayed:true};
    }
    const target=(await client.query('SELECT * FROM bug_reports WHERE workspace_id=$1 AND report_id=$2 FOR UPDATE',[WS,op.reportId])).rows[0];
    if(!target)throw fail('bug-report-not-found',409);
    const number=Number((await client.query(NUMBER_QUERY,[WS,target.report_id])).rows[0].n);
    let result;
    if(op.type==='bug.fix'){
      // Ставка монет зависит от категории (решение владельца 02.12.2026):
      // критическая ошибка — 50, баг — 2…20 по ценности, предложение — до 10.
      const coins=bugReward(op.valueScore,target.category);
      await client.query(
        `UPDATE bug_reports SET status='fixed',fixer_uid=$3,fixer_name=$4,fix_version=$5,value_score=$6,reward_coins=$7,updated_at=now()
          WHERE workspace_id=$1 AND report_id=$2`,
        [WS,op.reportId,uid,actor.display_name,op.fixVersion||null,op.valueScore,coins]);
      // Монеты автору — запись того же вида, что у game.grant (game-store.mjs):
      // кошелёк считает поправки по collection='coinTransactions'.
      if(coins>0){
        const author=(await client.query('SELECT uid,email,display_name FROM app_users WHERE uid=$1',[target.uid])).rows[0];
        const now=Date.now(),reason='Жалоба №'+number+' зачтена'+(target.category?` (${CATEGORY_LABELS[target.category]||target.category})`:'');
        const entry={userUid:uid,userEmail:actor.email,createdByEmail:actor.email,userName:actor.display_name,
          timestamp:now,timeStr:moscowTime(now),eventType:'game_coin_adjustment',amount:coins,
          targetUid:author?.uid||target.uid,targetEmail:author?.email||null,
          targetName:author?.display_name||target.author_name,reason,createdByUid:uid,
          text:'Начисление +'+coins+' монет: '+reason};
        // Первичный ключ записи не даёт начислить по той же жалобе второй раз.
        await client.query("INSERT INTO game_records(workspace_id,record_id,collection,payload) VALUES ($1,$2,'coinTransactions',$3::jsonb) ON CONFLICT DO NOTHING",
          [WS,'coin_grant_bug_'+op.reportId,JSON.stringify(entry)]);
      }
      result={reportId:op.reportId,status:'fixed',category:target.category||null,valueScore:op.valueScore,rewardCoins:coins,fixerUid:uid,fixerName:actor.display_name};
    }else if(op.type==='bug.reject'){
      // Причина отказа кладётся рядом с вердиктом проверки: сам диагноз не стираем.
      await client.query(
        `UPDATE bug_reports SET status='rejected',diagnosis=coalesce(diagnosis,'{}'::jsonb)||jsonb_build_object('adminReason',$3::text),updated_at=now()
          WHERE workspace_id=$1 AND report_id=$2`,[WS,op.reportId,op.reason||'']);
      result={reportId:op.reportId,status:'rejected'};
    }else if(op.type==='bug.duplicate'){
      // Админка показывает номер жалобы, а не reportId, поэтому ссылка может
      // прийти числом. Номер переводим в reportId по тому же порядку, что и в
      // списке: иначе в базе осталась бы ссылка «12», не связанная со строкой.
      let duplicateOf=op.duplicateOf;
      if(!duplicateOf.startsWith('bug_')){
        const ref=(await client.query(
          `SELECT report_id FROM (SELECT report_id,row_number() OVER (ORDER BY created_at,report_id) AS number
                                    FROM bug_reports WHERE workspace_id=$1) t WHERE number=$2`,
          [WS,Number(duplicateOf)])).rows[0];
        if(!ref)throw fail('bug-report-not-found',409);
        duplicateOf=ref.report_id;
      }
      if(duplicateOf===op.reportId)throw fail('invalid-bug-operation');
      await client.query("UPDATE bug_reports SET status='duplicate',duplicate_of=$3,updated_at=now() WHERE workspace_id=$1 AND report_id=$2",
        [WS,op.reportId,duplicateOf]);
      result={reportId:op.reportId,status:'duplicate',duplicateOf};
    }else{
      // bug.rescore — только ценность, статус и монеты не трогаем.
      await client.query('UPDATE bug_reports SET value_score=$3,updated_at=now() WHERE workspace_id=$1 AND report_id=$2',
        [WS,op.reportId,op.valueScore]);
      result={reportId:op.reportId,status:target.status,valueScore:op.valueScore,rewardCoins:Number(target.reward_coins||0)};
    }
    const receipt={outcome:'confirmed',operationId:op.id,result};
    await client.query('UPDATE bug_report_receipts SET result=$2::jsonb WHERE operation_id=$1',[op.id,JSON.stringify(receipt)]);
    await client.query('COMMIT');
    return receipt;
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}
