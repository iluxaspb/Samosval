import {fail} from './tabel-access.mjs';
const WS=process.env.WORKSPACE_ID||'main_workspace';
// Виды событий ленты. Список закрытый: админка раскрашивает и фильтрует по
// нему, поэтому опечатка в kind должна падать сразу, а не молча оседать в
// базе строкой, которую никто не покажет.
export const EVENT_KINDS=['created','checked','analyze','analysis','launch','stage','ready','rework',
  'release_requested','release_waiting','release_building','released','release_failed','failed','archived','restored',
  // Карантин шума (Task 5): жалоба отложена как уверенно пустая/служебная и
  // возвращена администратором в обычный поток. `quarantined` пока не пишется
  // (шум не должен засорять ленту работы), но вид зарезервирован, чтобы
  // будущая запись не падала на закрытом списке.
  'quarantined','recovered',
  // «Разделить»: жалоба больше не в группе, у неё снова своя жизнь.
  'split',
  // Жалоба вошла в общую задачу с другой: склейка видна в ленте «Ход работы».
  'grouped',
  // Комментарий владельца: он же повод перечитать жалобу заново.
  'comment',
  // Итерация пачечной обработки (план 2026-12-02, задача 5): пачку остановили
  // или в неё добавили срочную жалобу. Строка ленты пишется по ведущей жалобе
  // каждой задачи — событие без report_id лента жалобы не показала бы.
  'batch_cancelled',
  'batch_added',
  // Уведомление о выпуске (задача 2026-12-02, часть 3). `release_needed` —
  // разбор подтвердил ошибку, без новой сборки её не исправить.
  // `release_ready` — итерация влита в целевую ветку, обновление готово к
  // выпуску. Оба вида лента показывает владельцу рядом с «Выпуск запрошен».
  'release_needed',
  'release_ready',
  // Пункт плана взят в работу: из него создана жалоба-задача (договор §9).
  // Событие пишется по этой задаче — у пункта плана своей ленты нет.
  'plan_start'];
const profile=async(client,uid)=>(await client.query('SELECT uid,role,status,profile FROM app_users WHERE uid=$1',[uid])).rows[0];
const active=row=>row?.status==='active'&&!row.profile?.deleted;
const text=value=>typeof value==='string'?value.trim():'';
// Запись события. Работает внутри транзакции вызывающего (сервер пишет событие
// в той же транзакции, что и саму операцию) и сам COMMIT не делает: иначе
// откат операции оставил бы в ленте строку о том, чего не случилось.
export async function recordBugEvent(client,{workspaceId=WS,reportId=null,reportNumber=null,reportTitle=null,
  kind,stage=null,title,detail=null,actorUid=null,actorName=null}){
  if(!EVENT_KINDS.includes(kind))throw fail('invalid-bug-event',400);
  if(!text(title))throw fail('invalid-bug-event',400);
  await client.query(
    `INSERT INTO bug_events(workspace_id,report_id,report_number,report_title,kind,stage,title,detail,actor_uid,actor_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [workspaceId,reportId||null,reportNumber??null,reportTitle||null,kind,stage||null,text(title),detail||null,actorUid||null,actorName||null]);
}
// Чтение ленты: только администратор. Номер и текст жалобы берутся из самой
// строки события, а не из bug_reports: жалоба из архива удаляется раньше, чем
// истекает срок хранения ленты.
export async function readBugEvents(pool,uid,query={}){
  const kind=text(query.kind);
  if(kind&&!EVENT_KINDS.includes(kind))throw fail('invalid-bug-query',400);
  const rawLimit=query.limit;
  const limit=rawLimit===undefined||rawLimit===null||rawLimit===''?50:Number(rawLimit);
  if(!Number.isInteger(limit)||limit<1)throw fail('invalid-bug-query',400);
  const since=text(query.since);
  let sinceAt=null;
  if(since){
    sinceAt=new Date(since);
    if(Number.isNaN(sinceAt.getTime()))throw fail('invalid-bug-query',400);
  }
  const report=text(query.report)||null;
  const client=await pool.connect();
  try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const actor=await profile(client,uid);
    if(!active(actor)||actor.role!=='admin')throw fail('forbidden',403);
    const rows=(await client.query(
      `SELECT id,report_id,report_number,report_title,kind,stage,title,detail,actor_uid,actor_name,created_at
         FROM bug_events
        WHERE workspace_id=$1
          AND ($2::text IS NULL OR report_id=$2)
          AND ($3::timestamptz IS NULL OR created_at>$3)
          AND ($4::text IS NULL OR kind=$4)
        ORDER BY created_at DESC,id DESC LIMIT $5`,
      [WS,report,sinceAt,kind||null,Math.min(limit,200)])).rows;
    await client.query('COMMIT');
    return {format:'samosval-bug-events',version:1,events:rows.map(row=>({
      id:Number(row.id),reportId:row.report_id,reportNumber:row.report_number===null?null:Number(row.report_number),
      reportTitle:row.report_title,kind:row.kind,stage:row.stage,title:row.title,detail:row.detail,
      actorName:row.actor_name,at:new Date(row.created_at).getTime()}))};
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}
