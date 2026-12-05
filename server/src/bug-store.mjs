import {createHash,randomUUID} from 'node:crypto';
import {fail} from './tabel-access.mjs';
import {normalizeBugReport,normalizeBugOperation,normalizeBugBulkOperation,bugRateLimit,isBugReporterAllowed,STATUSES,ARCHIVE_STATUSES,CATEGORIES,
  normalizeBugFingerprint,classifyBugNoise,FINGERPRINT_VERSION} from './bug-rules.mjs';
import {recordBugEvent} from './bug-events.mjs';
import {
  BUG_SERVICE_PAUSED, lockBugServiceWrite, readBugServiceState, readBugServiceStateLocked, writeBugServiceState, writeBugMode,
} from './bug-service-state.mjs';
const WS=process.env.WORKSPACE_ID||'main_workspace';
// Короткий текст жалобы для ленты. Копируется в событие навсегда: жалоба из
// архива удаляется через 7 дней, а лента живёт 30, и без копии в ней остались
// бы строки «№ —» без названия.
const shortMessage=message=>String(message||'').slice(0,60);
// Сколько последних payload'ов повторов хранить в строке жалобы. Полная
// история — это repeat_count; сам массив отвечает на вопрос «кто и когда ещё
// присылал», поэтому растёт до предела и дальше вытесняет самое старое.
export const REPEATS_LIMIT=20;
export const capRepeats=list=>Array.isArray(list)?list.slice(-REPEATS_LIMIT):[];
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
// Номера пачкой: действие над группой не должно делать запрос на каждого
// участника — в событии и в ответе владельцу нужны номера, а не reportId.
const reportNumbers=async(client,ids)=>{
  if(!ids.length)return [];
  const rows=(await client.query(
    `SELECT b.report_id,(SELECT count(*)::int FROM bug_reports n
       WHERE n.workspace_id=b.workspace_id AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
       FROM bug_reports b WHERE b.workspace_id=$1 AND b.report_id=ANY($2::text[])`,[WS,ids])).rows;
  const byId=new Map(rows.map(row=>[row.report_id,Number(row.number)]));
  return ids.map(id=>byId.get(id));
};
// Поля строки отдаются как в базе (`author_name`, `created_at`, …): так их ждёт
// Честное состояние выпуска (решение владельца 02.12.2026). Нажатие кнопки
// «Выпустить» — это только просьба: публикацию выполняет служба на хосте
// отдельной сессией. Пока она не закончила, карточка не имеет права писать
// «выпущена», иначе владелец идёт в приложение и не находит исправления.
// Неизвестное состояние считаем «запрошен»: показать «выпущено» без версии и
// сборки хуже, чем показать ожидание.
const PUBLISH_STATES=new Set(['requested','waiting','building','failed']);
export function publishState(decision){
  const publish=decision&&typeof decision==='object'?decision.publish:null;
  if(!publish||typeof publish!=='object'||!publish.requested)return {state:'none',version:null,build:null,reason:null,at:null};
  const at=publish.at?new Date(publish.at).getTime():null;
  const state=publish.done===true?'done':PUBLISH_STATES.has(publish.state)?publish.state:'requested';
  return {state,version:publish.version||null,build:publish.build||null,
    reason:publish.reason||null,at:Number.isFinite(at)?at:null};
}

// админка и так записано в договоре §5 («…поля строки»). Время — миллисекунды,
// чтобы клиент не разбирал строки и часовые пояса.
const reportRow=row=>({report_id:row.report_id,uid:row.uid,author_name:row.author_name,author_role:row.author_role,
  referrer_uid:row.referrer_uid,referrer_name:row.referrer_name,screen:row.screen,screen_title:row.screen_title,
  kind:row.kind,message:row.message,expected:row.expected,tech:row.tech||{},version:row.version,build:row.build,
  channel:row.channel,status:row.status,category:row.category||null,severity:row.severity,value_score:row.value_score,
  reward_coins:Number(row.reward_coins||0),fixer_uid:row.fixer_uid,fixer_name:row.fixer_name,
  fix_version:row.fix_version,duplicate_of:row.duplicate_of,diagnosis:row.diagnosis||null,
  // Путь работы (миграция 041): что готовит служба и что решил владелец.
  work_state:row.work_state||null,work_note:row.work_note||null,candidate:row.candidate||null,
  // Предварительный разбор (миграция 061): состояние и сам разбор. Карточка
  // показывает «разбор готов», а служба пачки берёт его как готовую подсказку.
  analysis_state:row.analysis_state||null,analysis:row.analysis||null,
  analysis_at:row.analysis_at?new Date(row.analysis_at).getTime():null,
  decision:row.decision||null,prev_status:row.prev_status||null,
  // Честный выпуск: «запрошен / ждёт / выпускается / выпущено / не удалось».
  publish:publishState(row.decision),
  archived_at:row.archived_at?new Date(row.archived_at).getTime():null,archived_by:row.archived_by||null,
  archived_by_name:row.archived_by_name||null,archived_reason:row.archived_reason||null,
  archive_note:row.archive_note||null,
  // Группа жалоб (миграция 044): одна тема по одному экрану.
  group_id:row.group_id||null,
  // Комментарии владельца (миграция 047): массив {at,by,text}. Пустой список,
  // а не null: карточка не должна проверять наличие поля.
  notes:Array.isArray(row.notes)?row.notes:[],
  // Точный повтор (миграция 055): сколько раз тот же текст пришёл на тот же
  // экран, когда видели его в последний раз и минимальные payload'ы повторов.
  repeat_count:Number(row.repeat_count||1),
  last_seen:row.last_seen?new Date(row.last_seen).getTime():null,
  repeats:Array.isArray(row.repeats)?row.repeats:[],
  // Карантин шума: время попадания. В обычный список такие строки не входят,
  // поле нужно карточке, чтобы не соврать о состоянии.
  quarantined_at:row.quarantined_at?new Date(row.quarantined_at).getTime():null,
  created_at:new Date(row.created_at).getTime(),updated_at:new Date(row.updated_at).getTime()});

export async function submitBugReport(pool,uid,input){
  const bug=normalizeBugReport(input);
  const hash=createHash('sha256').update(JSON.stringify(bug)).digest('hex'),client=await pool.connect();
  try{
    await client.query('BEGIN');
    const author=await profile(client,uid,'FOR SHARE');
    if(!active(author))throw fail('forbidden',403);
    if(!isBugReporterAllowed(author))throw fail('bug-report-not-allowed',403);
    // Пауза службы (Task 4): приём закрыт до квитанции и до строки жалобы, в
    // той же транзакции и под общим advisory-lock с переключением паузы. Так
    // гонка «отправка против паузы» даёт либо законченный приём, либо 503 без
    // единой записи — проверка только в маршруте такой гарантии не даёт.
    const service=await readBugServiceStateLocked(client,WS);
    if(service.paused){
      // Повтор уже принятой жалобы паузу не обходит по-новому: телефон после
      // потери связи обязан получить прежнюю квитанцию, но новой строки и
      // нового расхода лимита быть не должно.
      const old=(await client.query('SELECT uid,request_hash,result FROM bug_report_receipts WHERE operation_id=$1',[bug.reportId])).rows[0];
      if(old&&old.uid===uid&&old.request_hash===hash){
        await client.query('COMMIT');
        return {...old.result,replayed:true};
      }
      if(old)throw fail('operation-id-reused',409);
      throw fail(BUG_SERVICE_PAUSED,503);
    }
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
    // Точный повтор (Task 5). Один и тот же нормализованный текст на одном и
    // том же экране в окне 24 часов — это одна карточка: повтор увеличивает
    // repeat_count/last_seen исходной записи и сохраняет свой минимальный
    // payload, но второй строки не создаёт. Пожелание плана (`kind='plan'`)
    // сюда не попадает вовсе: его склеивает служба плана, а не этот механизм.
    let fingerprint=null;
    let noise={noise:false,reason:null};
    if(bug.kind!=='plan'){
      fingerprint=normalizeBugFingerprint({message:bug.message,screen:bug.screen}).fingerprint;
      // Классификатор шума детерминирован по нормализованному тексту. Он нужен
      // и в ветке повтора: если каноническая карточка уже отсеяна, повтор
      // нельзя выдавать за обычную принятую жалобу.
      noise=classifyBugNoise({message:bug.message,kind:bug.kind});
      // Advisory-lock по ключу отпечатка сериализует одновременные отправки:
      // без него две транзакции обе увидели бы «повтора нет» и создали две
      // карточки с двойным счётчиком. Блокировка живёт до COMMIT.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`bug-repeat:${WS}:${bug.screen}:${fingerprint}`]);
      const duplicate=(await client.query(
        `SELECT b.report_id, b.status, b.repeat_count, b.quarantined_at, b.repeats,
                ${NUMBER_OF}::int AS number
           FROM bug_reports b
          WHERE b.workspace_id=$1 AND b.screen=$2 AND b.fingerprint=$3
            AND b.fingerprint_version=$4 AND b.kind<>'plan' AND b.archived_at IS NULL
            AND b.created_at > now() - interval '24 hours'
          ORDER BY b.created_at LIMIT 1
          FOR UPDATE`,
        [WS,bug.screen,fingerprint,FINGERPRINT_VERSION])).rows[0];
      if(duplicate){
        // Минимальный payload повтора: кто и когда прислал, исходный текст и
        // технические поля версии. Старые поля карточки не переписываются, а
        // квитанция повтора по-прежнему указывает на канонический reportId.
        const repeat={reportId:bug.reportId,uid,authorName:author.display_name,at:new Date().toISOString(),
          message:bug.message,expected:bug.expected||null,screen:bug.screen,kind:bug.kind,
          version:bug.tech.version||null,build:bug.tech.build||null,channel:bug.tech.channel||null,
          role:bug.tech.role||null};
        // Храним только последние REPEATS_LIMIT payload'ов: строка не должна
        // расти без предела, а полное число повторов остаётся в repeat_count.
        // Строка уже заблокирована FOR UPDATE, поэтому чтение-запись безопасны.
        const repeats=capRepeats([...(Array.isArray(duplicate.repeats)?duplicate.repeats:[]),repeat]);
        const updated=await client.query(
          `UPDATE bug_reports
              SET repeat_count=repeat_count+1, last_seen=now(), updated_at=now(),
                  repeats=$3::jsonb
            WHERE workspace_id=$1 AND report_id=$2
            RETURNING repeat_count`,
          [WS,duplicate.report_id,JSON.stringify(repeats)]);
        const repeatCount=Number(updated.rows[0]?.repeat_count??(Number(duplicate.repeat_count||1)+1));
        // Повтор шумовой жалобы возвращает те же quarantined/reason, что и
        // первый приём: текст отложен, а не принят в работу.
        const quarantined=Boolean(duplicate.quarantined_at)||noise.noise;
        const result={reportId:duplicate.report_id,number:Number(duplicate.number),status:duplicate.status,
          duplicate:true,repeatCount,...(quarantined?{quarantined:true,reason:noise.reason}:{})};
        await client.query('UPDATE bug_report_receipts SET result=$2::jsonb WHERE operation_id=$1',[bug.reportId,JSON.stringify(result)]);
        await client.query('COMMIT');
        return result;
      }
    }
    // Пригласивший — тот, кто одобрил учётную запись (profile.decisionBy).
    const referrer=typeof author.profile?.decisionBy==='string'&&author.profile.decisionBy
      ? (await client.query('SELECT uid,display_name FROM app_users WHERE uid=$1',[author.profile.decisionBy])).rows[0]||null
      : null;
    const saved=(await client.query(
      `INSERT INTO bug_reports(workspace_id,report_id,uid,author_name,author_role,referrer_uid,referrer_name,
         screen,screen_title,kind,message,expected,tech,version,build,channel,plan_state,
         fingerprint,fingerprint_version,last_seen,quarantined_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17,$18,$19,now(),$20)
       RETURNING report_id`,
      [WS,bug.reportId,uid,author.display_name,author.role,referrer?.uid||null,referrer?.display_name||null,
       bug.screen,bug.screenTitle||null,bug.kind,bug.message,bug.expected||null,JSON.stringify(bug.tech),
       bug.tech.version||null,bug.tech.build||null,bug.tech.channel||null,
       // Пожелание ждёт вливания в пункт плана: служба плана берёт только
       // строки с plan_state='new'. У жалобы пометки нет — её ведёт разборщик.
       bug.kind==='plan'?'new':null,
       fingerprint,bug.kind==='plan'?null:FINGERPRINT_VERSION,noise.noise?new Date():null])).rows[0];
    // Отдельная строка карантина хранит неизменяемый исходный текст, источник
    // (ручная жалоба или автоловля сбоя), причину и отпечаток. Сама жалоба
    // остаётся в bug_reports: recover вернёт ту же строку, а не создаст вторую.
    if(noise.noise){
      await client.query(
        `INSERT INTO bug_quarantine(workspace_id,report_id,source,reason,fingerprint,fingerprint_version,
           original_message,original_expected,original_screen,original_kind)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [WS,saved.report_id,bug.kind==='error'?'auto':'manual',noise.reason,fingerprint,FINGERPRINT_VERSION,
         bug.message,bug.expected||null,bug.screen,bug.kind]);
    }
    const number=Number((await client.query(NUMBER_QUERY,[WS,saved.report_id])).rows[0].n);
    const result={reportId:bug.reportId,number,status:'new',duplicate:false,
      ...(noise.noise?{quarantined:true,reason:noise.reason}:{})};
    await client.query('UPDATE bug_report_receipts SET result=$2::jsonb WHERE operation_id=$1',[bug.reportId,JSON.stringify(result)]);
    await client.query('COMMIT');
    return result;
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}

// ───────────────────── пауза службы жалоб (Task 4) ─────────────────────

// Состояние паузы для админки. Читает и переключает только владелец
// (role='admin'), как список жалоб и план: правило проверяется здесь, а не в
// маршруте, чтобы не разъехалось между вызовами.
export async function readBugService(pool,uid){
  const client=await pool.connect();
  try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const actor=await profile(client,uid);
    if(!active(actor)||actor.role!=='admin')throw fail('forbidden',403);
    const state=await readBugServiceState(client,WS);
    await client.query('COMMIT');
    // Договор: пауза и режим. Время — миллисекунды.
    return {paused:state.paused,pausedAt:state.pausedAt,pausedBy:state.pausedBy,note:state.note,
      mode:state.mode,agentCap:state.agentCap,autoStart:state.autoStart,autoAnalysis:state.autoAnalysis,
      autoRelease:state.autoRelease};
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}

// Переключение режима «Жалобы 2.0 / 1.0» и его настроек (05.12.2026).
// Владелец может вернуться к прежней схеме одной настройкой — без выпуска.
// Права те же, что у паузы: только владелец (role='admin'). Проверка админа и
// запись идут в одной транзакции под exclusive-lock, как у паузы.
export async function setBugServiceMode(pool,uid,{mode,agentCap,autoStart,autoAnalysis,autoRelease}={}){
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const actor=await profile(client,uid,'FOR SHARE');
    if(!active(actor)||actor.role!=='admin')throw fail('forbidden',403);
    await lockBugServiceWrite(client,WS);
    const state=await writeBugMode(client,WS,{mode,agentCap,autoStart,autoAnalysis,autoRelease});
    await client.query('COMMIT');
    return {paused:state.paused,pausedAt:state.pausedAt,pausedBy:state.pausedBy,note:state.note,
      mode:state.mode,agentCap:state.agentCap,autoStart:state.autoStart,autoAnalysis:state.autoAnalysis,
      autoRelease:state.autoRelease};
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}

// Включить или снять паузу. Проверка админа и переключение идут в одной
// транзакции под exclusive-lock: два одновременных нажатия сериализуются, а
// приём жалобы не проскочит между проверкой и записью.
export async function setBugServicePause(pool,uid,{paused,note=null}={}){
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const actor=await profile(client,uid,'FOR SHARE');
    if(!active(actor)||actor.role!=='admin')throw fail('forbidden',403);
    await lockBugServiceWrite(client,WS);
    const state=await writeBugServiceState(client,WS,{
      paused:paused===true,by:uid,
      // Причина нужна только у паузы; при снятии её не храним, иначе в
      // админке осталась бы причина паузы, которой уже нет.
      note:typeof note==='string'?note.slice(0,500):null,
    });
    await client.query('COMMIT');
    return state;
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}

// Операции, которые начинают новую работу. При паузе они отказывают тем же
// кодом, что и приём жалобы: иначе владелец «остановил службу», а кнопка
// «Запустить» или «Выпустить» тихо подняла бы сессию. Отмена, остановка,
// «в архив» и правка оценки работой не являются и остаются доступными —
// владелец не должен терять управление над уже начатым.
const WORK_STARTING_OPS=new Set(['bug.analyze','bug.launch','bug.rework','bug.release','bug.batchAdd','plan.start']);
// Предикат вынесен наружу, чтобы правило «что считается началом работы» было
// видно и проверялось тестом, а не пряталось в середине транзакции.
export const startsBugWork=type=>WORK_STARTING_OPS.has(type);

// Вердикт группы для карточки: поля как у diagnosis жалобы плюс общий итог по
// всем текстам. `texts` — рабочий материал склейки: карточка берёт тексты из
// members, поэтому в список их не отдаём и не гоняем на каждый ответ лишнее.
const VERDICT_FIELDS=['category','severity','cause','next_step','summary','at'];
const groupVerdict=verdict=>{
  if(!verdict||typeof verdict!=='object')return null;
  const picked=Object.fromEntries(VERDICT_FIELDS.filter(field=>field in verdict).map(field=>[field,verdict[field]]));
  // Вердикт из одних текстов карточке показать нечего — значит вывода нет.
  return Object.keys(picked).length?picked:null;
};

export async function readBugReports(pool,uid,query={}){
  const status=typeof query.status==='string'?query.status.trim():'';
  // 'archive' — отдельный вид списка: закрытые жалобы, которые можно вернуть
  // 7 дней. Он не статус в базе, поэтому проверяется отдельно.
  if(status&&status!=='all'&&status!=='archive'&&!STATUSES.includes(status))throw fail('invalid-bug-query');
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
    // списке, а не в выбранном статусе. Пожелания плана тоже занимают своё
    // место (номер сообщения плана — «План №7»), но в сам список не попадают:
    // у них своя карточка «План на будущее».
    const rows=(await client.query(
      `SELECT * FROM (SELECT b.*, row_number() OVER (ORDER BY b.created_at, b.report_id) AS number
                        FROM bug_reports b WHERE b.workspace_id=$1) t
        WHERE kind<>'plan' AND quarantined_at IS NULL
          -- Жалоба №6 (04.12.2026): опубликованная жалоба — архив, даже если
          -- archived_at не проставлен старыми выпусками. Иначе «выпущено»
          -- навсегда висело бы в текущих и сводка не показала бы «0 текущих».
          AND (($2::text='archive' AND (archived_at IS NOT NULL OR status=ANY($5::text[])
                 OR (status='released' AND (decision->'publish'->>'done')='true')))
            OR ($2::text<>'archive' AND archived_at IS NULL AND NOT (status=ANY($5::text[]))
                AND NOT (status='released' AND (decision->'publish'->>'done')='true')
                AND ($2::text='' OR $2::text='all' OR status=$2)))
          AND ($4::text='' OR ($4::text='none' AND category IS NULL) OR category=$4)
        ORDER BY created_at DESC, report_id DESC LIMIT $3`,
      [WS,status==='all'?'':status,limit,category==='all'?'':category,ARCHIVE_STATUSES])).rows;
    const steps=rows.length?(await client.query(
      'SELECT report_id,stage,detail,ok,at FROM bug_report_steps WHERE workspace_id=$1 AND report_id=ANY($2::text[]) ORDER BY report_id,step_no',
      [WS,rows.map(row=>row.report_id)])).rows:[];
    const stepMap=new Map();
    for(const step of steps){
      const list=stepMap.get(step.report_id)||[];
      list.push({stage:step.stage,detail:step.detail,ok:step.ok===null?null:step.ok===true,at:new Date(step.at).getTime()});
      stepMap.set(step.report_id,list);
    }
    // Состав групп для карточки: «№4 · вместе с №2, №5». Берём только живых
    // участников — архивные в подписи не нужны, они уже не в работе.
    const groupIds=[...new Set(rows.map(row=>row.group_id).filter(Boolean))];
    const groupMembers=new Map();
    if(groupIds.length){
      // Одним запросом берём и номера соседей, и весь состав карточки: два
      // прохода по тем же строкам стоили бы лишнего чтения на каждый список.
      const members=(await client.query(
        `SELECT b.report_id,b.group_id,b.author_name,b.message,b.expected,b.status,b.category,b.severity,b.notes,
                (SELECT count(*)::int FROM bug_reports n
                   WHERE n.workspace_id=b.workspace_id AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number,
                -- Номер дубля ищем по всей таблице, включая архив: ссылка может
                -- вести на жалобу, которой в живых уже нет. NULLIF(…,0) — ноль
                -- строк значит битую ссылку, и номера у неё нет.
                NULLIF((SELECT count(*)::int FROM bug_reports n JOIN bug_reports d
                          ON d.workspace_id=n.workspace_id AND d.report_id=b.duplicate_of
                         WHERE n.workspace_id=b.workspace_id
                           AND (n.created_at,n.report_id)<=(d.created_at,d.report_id)),0) AS duplicate_of_number
           FROM bug_reports b
          WHERE b.workspace_id=$1 AND b.group_id=ANY($2::text[])
            AND b.archived_at IS NULL AND NOT (b.status=ANY($3::text[])) AND b.kind<>'plan'
            AND b.quarantined_at IS NULL
          ORDER BY b.created_at,b.report_id`,[WS,groupIds,ARCHIVE_STATUSES])).rows;
      for(const member of members){
        const list=groupMembers.get(member.group_id)||[];
        list.push(member);
        groupMembers.set(member.group_id,list);
      }
    }
    // Карточка группы: одна тема — одна карточка, поэтому фронтенду нужен весь
    // живой состав, ведущая жалоба и общий вердикт. Собираем заранее, чтобы в
    // ответе у каждой жалобы был один и тот же объект группы.
    const groupViews=new Map();
    if(groupIds.length){
      const groups=(await client.query(
        'SELECT group_id,status,lead_report_id,verdict FROM bug_groups WHERE workspace_id=$1 AND group_id=ANY($2::text[])',
        [WS,groupIds])).rows;
      const byGroup=new Map(groups.map(group=>[group.group_id,group]));
      for(const groupId of groupIds){
        const group=byGroup.get(groupId)||null,members=groupMembers.get(groupId)||[];
        // Ведущая — самая старая жалоба группы. Если она ушла в архив, карточку
        // ведёт самый старый живой участник: показывать номер архивной значило
        // бы открывать карточку на записи, которой в работе нет.
        const lead=members.find(member=>member.report_id===group?.lead_report_id)||members[0]||null;
        groupViews.set(groupId,{group_id:groupId,
          // Строки группы нет — состав ещё открыт: так карточка не соврёт о
          // «закрытой» теме, которой никто не закрывал.
          status:group?.status||'open',
          lead_number:lead?Number(lead.number):null,
          verdict:groupVerdict(group?.verdict),
          members:members.map(member=>({number:Number(member.number),author_name:member.author_name,
            message:member.message,expected:member.expected,category:member.category||null,
            severity:member.severity,status:member.status,
            // Комментарии владельца у каждого участника свои: карточка группы
            // показывает их под текстом той жалобы, к которой они написаны.
            notes:Array.isArray(member.notes)?member.notes:[],
            duplicate_of_number:member.duplicate_of_number===null?null:Number(member.duplicate_of_number)}))});
      }
    }
    // Отдельный счётчик карантина: он виден в админке своей секцией и не
    // попадает ни в «новые», ни в «всего». Считаем до блока counts, чтобы не
    // обращаться к переменной раньше её объявления.
    const quarantined=Number((await client.query(
      "SELECT count(*)::int AS n FROM bug_reports WHERE workspace_id=$1 AND kind<>'plan' AND quarantined_at IS NOT NULL",[WS])).rows[0].n);
    const countRows=(await client.query("SELECT status,count(*)::int AS n FROM bug_reports WHERE workspace_id=$1 AND kind<>'plan' AND quarantined_at IS NULL GROUP BY status",[WS])).rows;
    const counts=Object.fromEntries(STATUSES.map(name=>[name,0]));
    for(const row of countRows)if(row.status in counts)counts[row.status]=Number(row.n);
    // Архив одним числом: явно закрытые плюс записи прошлых выпусков
    // (fixed/rejected/duplicate). Итог уточняется ниже по авторитетному
    // счётчику archived_at — туда входят и выпущенные жалобы (жалоба №6).
    counts.archive=ARCHIVE_STATUSES.reduce((sum,name)=>sum+counts[name],0);
    // Карантин шума — отдельное число, а не статус: в counts по статусам его
    // нет, иначе он попал бы в «новые» и в сумму активных.
    counts.quarantined=quarantined;
    // Разбивка по категориям: сколько багов, предложений, критичных и сколько
    // ещё не разобрано («не определена»). Считается по всей базе, а не по
    // фильтру — иначе фильтр обнулял бы остальные счётчики.
    const categoryRows=(await client.query("SELECT category,count(*)::int AS n FROM bug_reports WHERE workspace_id=$1 AND kind<>'plan' AND quarantined_at IS NULL GROUP BY category",[WS])).rows;
    const categories=Object.fromEntries([...CATEGORIES,'none'].map(name=>[name,0]));
    for(const row of categoryRows){
      if(row.category===null)categories.none=Number(row.n);
      else if(row.category in categories)categories[row.category]=Number(row.n);
    }
    // «Подтверждено» — вердикт проверки confirmed/likely: именно такие жалобы
    // владелец считает полезными, независимо от того, что с ними дальше.
    // Монет нет (решение владельца 02.12.2026): считаем этапы работы.
    // Карантин шума в эти числа не входит: это не жалоба, а отложенный мусор,
    // у него отдельный счётчик. Повторы тоже не новые карточки — они уже
    // учтены в строке исходной жалобы (repeat_count), поэтому total не растёт.
    const totals=(await client.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE kind='error')::int AS auto,
              count(*) FILTER (WHERE kind<>'error')::int AS human,
              coalesce(sum(greatest(repeat_count-1,0)),0)::int AS repeats,
              count(*) FILTER (WHERE diagnosis->>'verdict' IN ('confirmed','likely'))::int AS confirmed,
              count(*) FILTER (WHERE status='released')::int AS released,
              -- Жалоба №11 (04.12.2026): «выпущено» — только подтверждённая
              -- публикация. Запрос выпуска без подтверждения считается
              -- отдельно, иначе счётчик обещал выпуск, которого не было.
              count(*) FILTER (WHERE status='released' AND (decision->'publish'->>'done')='true')::int AS published,
              count(*) FILTER (WHERE status='released' AND archived_at IS NULL
                                 AND coalesce(decision->'publish'->>'done','false')<>'true')::int AS awaiting_release,
              count(*) FILTER (WHERE status='working')::int AS working,
              count(*) FILTER (WHERE status='ready')::int AS waiting,
              count(*) FILTER (WHERE archived_at IS NOT NULL OR status=ANY($2::text[])
                                 OR (status='released' AND (decision->'publish'->>'done')='true'))::int AS archived
         FROM bug_reports WHERE workspace_id=$1 AND kind<>'plan' AND quarantined_at IS NULL`,[WS,ARCHIVE_STATUSES])).rows[0];
    // Архив — авторитетный счётчик: закрытые статусы плюс всё, что закрыто по
    // archived_at. Сюда входят и выпущенные жалобы (жалоба №6): они уходят из
    // текущих в архив, поэтому кнопка «Архив (N)» и «0 текущих» сходятся.
    counts.archive=Number(totals.archived);
    const authors=(await client.query(
      `SELECT uid,(array_agg(author_name ORDER BY created_at DESC))[1] AS name,
              count(*)::int AS reports,
              count(*) FILTER (WHERE diagnosis->>'verdict' IN ('confirmed','likely'))::int AS confirmed,
              count(*) FILTER (WHERE status='released')::int AS released
         FROM bug_reports WHERE workspace_id=$1 AND kind<>'plan' AND quarantined_at IS NULL
        GROUP BY uid ORDER BY reports DESC, released DESC, uid`,[WS])).rows.map(row=>({uid:row.uid,name:row.name,reports:Number(row.reports),confirmed:Number(row.confirmed),released:Number(row.released)}));
    // Рейтинг тех, кто довёл жалобу до выпуска: решение владельца «Выпустить».
    const fixers=(await client.query(
      `SELECT decision->>'by' AS uid,decision->>'byName' AS name,
              count(*)::int AS released,
              round((avg(extract(epoch FROM (updated_at-created_at)))/3600.0)::numeric,1) AS avg_hours
         FROM bug_reports WHERE workspace_id=$1 AND status='released' AND kind<>'plan' AND quarantined_at IS NULL AND decision->>'type'='bug.release'
        GROUP BY 1,2 ORDER BY released DESC, uid`,[WS])).rows.map(row=>({uid:row.uid,name:row.name||row.uid,released:Number(row.released),avgHours:Number(row.avg_hours||0)}));
    const state=(await client.query('SELECT last_run_at,note FROM bug_worker_state WHERE workspace_id=$1',[WS])).rows[0];
    const worker={alive:false,lastRunAt:null,note:state?.note||null};
    if(state?.last_run_at){
      worker.lastRunAt=new Date(state.last_run_at).getTime();
      // Разборщик ходит раз в 2 минуты; 10 минут тишины — уже «остановлен».
      worker.alive=Date.now()-worker.lastRunAt<=10*60*1000;
    }
    await client.query('COMMIT');
    return {format:'samosval-bugs',version:1,source:'ubuntu',worker,counts,categories,
      reports:rows.map(row=>({...reportRow(row),number:Number(row.number),
        // Остальные живые участники группы — для подписи «вместе с №2, №5».
        group_numbers:(groupMembers.get(row.group_id)||[]).filter(member=>member.report_id!==row.report_id).map(member=>Number(member.number)),
        // Полная группа — только у жалобы с группой. У одиночной поля нет
        // совсем: её карточка должна выглядеть как раньше.
        ...(row.group_id&&groupViews.has(row.group_id)?{group:groupViews.get(row.group_id)}:{}),
        steps:stepMap.get(row.report_id)||[]})),
      stats:{total:Number(totals.total),confirmed:Number(totals.confirmed),released:Number(totals.released),
             published:Number(totals.published),awaitingRelease:Number(totals.awaiting_release),
             working:Number(totals.working),waiting:Number(totals.waiting),archived:Number(totals.archived),
             human:Number(totals.human),auto:Number(totals.auto),repeats:Number(totals.repeats),
             quarantined,authors,fixers}};
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}

// Карантин шума (Task 5): отдельная выдача. Это не жалоба и не архив — это
// отложенный мусор, который владелец может посмотреть и вернуть в поток.
// Только администратор: причина и исходный текст видны ему, а не автору.
export async function readBugQuarantine(pool,uid,query={}){
  const state=typeof query.state==='string'?query.state.trim():'';
  if(state&&state!=='all'&&state!=='quarantined'&&state!=='recovered')throw fail('invalid-bug-query');
  const rawLimit=Number(query.limit);
  const limit=Number.isInteger(rawLimit)&&rawLimit>0?Math.min(rawLimit,200):50;
  const client=await pool.connect();
  try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const actor=await profile(client,uid);
    if(!active(actor)||actor.role!=='admin')throw fail('forbidden',403);
    // Номер жалобы — её место в общем списке, как везде: владелец видит
    // «№12», а не длинный reportId.
    const rows=(await client.query(
      `SELECT q.*,b.author_name,b.author_role,b.kind,b.screen_title,b.repeat_count,b.last_seen,
              (SELECT count(*)::int FROM bug_reports n
                 WHERE n.workspace_id=b.workspace_id
                   AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
         FROM bug_quarantine q
         JOIN bug_reports b ON b.workspace_id=q.workspace_id AND b.report_id=q.report_id
        WHERE q.workspace_id=$1 AND ($2::text='' OR q.state=$2)
        ORDER BY q.created_at DESC, q.report_id DESC LIMIT $3`,
      [WS,state==='all'?'':state,limit])).rows;
    const countRows=(await client.query(
      'SELECT state,count(*)::int AS n FROM bug_quarantine WHERE workspace_id=$1 GROUP BY state',[WS])).rows;
    const counts={quarantined:0,recovered:0};
    for(const row of countRows)if(row.state in counts)counts[row.state]=Number(row.n);
    await client.query('COMMIT');
    return {format:'samosval-bugs-quarantine',version:1,counts,items:rows.map(row=>({
      reportId:row.report_id,number:Number(row.number),state:row.state,
      // Возврат в работу (сшивка с админкой, Task 6): кнопку «Вернуть в работу»
      // рисует только серверное имя операции, а не догадка клиента. В карантине
      // путь ровно один — `bug.recover`; у уже восстановленной записи возврата
      // нет, поэтому `restorable:false` и поля `restore_type` не появляется.
      restorable:row.state==='quarantined',
      ...(row.state==='quarantined'?{restore_type:'bug.recover'}:{}),
      // source — кто породил жалобу: ручная кнопка 🐞 или автоловля сбоя.
      source:row.source,reason:row.reason,
      fingerprint:row.fingerprint,fingerprintVersion:Number(row.fingerprint_version),
      // Исходный текст не переписывается и не нормализуется: владелец видит
      // ровно то, что пришло, даже если в нём остался мусор.
      originalMessage:row.original_message,originalExpected:row.original_expected||null,
      screen:row.original_screen,screenTitle:row.screen_title||null,kind:row.kind,
      authorName:row.author_name,authorRole:row.author_role,
      repeatCount:Number(row.repeat_count||1),
      quarantinedAt:new Date(row.created_at).getTime(),
      recoveredAt:row.recovered_at?new Date(row.recovered_at).getTime():null,
      recoveredBy:row.recovered_by||null,
      lastSeen:row.last_seen?new Date(row.last_seen).getTime():null}))};
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}

// Лента итераций пачечной обработки (план docs/superpowers/plans/2026-12-02-bug-batch-processing.md,
// задача 3). Владелец должен видеть, что склеилось в одну задачу, сколько их и
// на каком шаге каждая итерация: без этого пачка — чёрный ящик.
// Номер итерации не хранится в таблице (см. миграцию 048): это её место по
// времени среза, как у жалоб — место по created_at.
export async function readBatches(pool,uid,query={}){
  const rawLimit=Number(query.limit);
  // Лента короткая: владельцу нужны последние итерации, а не вся история.
  const limit=Number.isInteger(rawLimit)&&rawLimit>0?Math.min(rawLimit,50):10;
  const client=await pool.connect();
  try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const actor=await profile(client,uid);
    if(!active(actor)||actor.role!=='admin')throw fail('forbidden',403);
    // Свежие сверху: номер считается по времени среза и id, чтобы две итерации
    // одного мгновения не переставлялись между запросами.
    const rows=(await client.query(
      `SELECT * FROM (SELECT b.*, row_number() OVER (ORDER BY b.sliced_at, b.batch_id) AS number
                        FROM bug_batches b WHERE b.workspace_id=$1) t
        ORDER BY number DESC LIMIT $2`,[WS,limit])).rows;
    const ids=rows.map(row=>row.batch_id);
    // Жалобы итераций одним запросом: номер жалобы — её место в общем списке,
    // как в карточке, поэтому задача подписана «№4 + №11», а не сырыми id.
    const reports=ids.length?(await client.query(
      `SELECT * FROM (SELECT b.*, row_number() OVER (ORDER BY b.created_at, b.report_id) AS number
                        FROM bug_reports b WHERE b.workspace_id=$1) t
        WHERE batch_id=ANY($2::text[]) AND quarantined_at IS NULL ORDER BY number`,[WS,ids])).rows:[];
    // Задачи: группа жалоб — одна задача. Одиночная жалоба — своя задача с
    // ключом null: склеивать её не с чем, но в ленте она тоже видна.
    const tasksOf=new Map(ids.map(id=>[id,new Map()]));
    for(const report of reports){
      const tasks=tasksOf.get(report.batch_id);
      if(!tasks)continue;
      const mapKey=report.group_id||report.report_id;
      const task=tasks.get(mapKey)||{key:report.group_id||null,lead:report,members:[]};
      task.members.push(report);
      // Ведущая — самая старая жалоба задачи: по ней берётся элемент карты.
      if(Number(report.number)<Number(task.lead.number))task.lead=report;
      tasks.set(mapKey,task);
    }
    // Человеческое имя элемента — из разбора ведущей жалобы. Если разбор его не
    // дал, показываем экран: «Задача» без пояснения владельцу ничего не скажет.
    const elementOf=report=>{
      const diagnosis=report.diagnosis&&typeof report.diagnosis==='object'?report.diagnosis:null;
      const understanding=diagnosis&&diagnosis.understanding&&typeof diagnosis.understanding==='object'
        ?diagnosis.understanding:null;
      const name=understanding?String(understanding.name||'').trim():'';
      if(name)return name;
      return String(report.screen_title||'').trim()||String(report.screen||'').trim()||null;
    };
    // Готовые жалобы вне итерации: из них владелец выбирает «срочную» и
    // добавляет в открытую итерацию. Свежие сверху — срочное обычно только что
    // пришло, — и не больше десяти: это выбор из короткого списка, а не экран.
    const pending=(await client.query(
      `SELECT * FROM (SELECT b.*, row_number() OVER (ORDER BY b.created_at, b.report_id) AS number
                        FROM bug_reports b WHERE b.workspace_id=$1) t
        WHERE status='checked' AND batch_id IS NULL AND archived_at IS NULL AND quarantined_at IS NULL
        ORDER BY number DESC LIMIT 10`,[WS])).rows.map(row=>({number:Number(row.number),
          // reportId нужен админке для самой операции: номер — это подпись для
          // человека, а не идентификатор строки.
          reportId:row.report_id,message:row.message,element:elementOf(row),category:row.category||null}));
    // Состояние задачи для ленты: работает ли агент, ждёт ли очереди, готово ли.
    // Статус считается по всем участникам: одна жалоба в сбое — сбой задачи.
    const taskStatus=(task,batch)=>{
      const states=task.members.map(member=>String(member.work_state||''));
      const statuses=task.members.map(member=>String(member.status||''));
      if(states.includes('running'))return 'running';
      if(batch.status==='cut'||batch.status==='running')return 'queued';
      if(statuses.every((status,index)=>status==='ready'||status==='released'||states[index]==='done'))return 'done';
      if(states.includes('failed'))return 'failed';
      return 'waiting';
    };
    const batches=rows.map(row=>{
      const tasks=[...tasksOf.get(row.batch_id).values()].map(task=>({
        key:task.key,
        lead_number:Number(task.lead.number),
        element:elementOf(task.lead),
        status:taskStatus(task,row),
        members:task.members.map(member=>({number:Number(member.number),author_name:member.author_name,
          status:member.status,category:member.category||null,work_state:member.work_state||null}))
      })).sort((a,b)=>a.lead_number-b.lead_number);
      // Числа в строке итерации могут отставать (жалоба ушла в архив, срез
      // ещё не пересчитал): если в строке ноль, считаем по факту — лента не врёт.
      const own=reports.filter(report=>report.batch_id===row.batch_id);
      return {batchId:row.batch_id,number:Number(row.number),status:row.status,
        slicedAt:row.sliced_at?new Date(row.sliced_at).getTime():null,
        cancelUntil:row.cancel_until?new Date(row.cancel_until).getTime():null,
        startedAt:row.started_at?new Date(row.started_at).getTime():null,
        finishedAt:row.finished_at?new Date(row.finished_at).getTime():null,
        reportCount:Number(row.report_count)||own.length,
        taskCount:Number(row.task_count)||tasks.length,
        agentCount:Number(row.agent_count)||0,
        note:row.note||null,tasks};
    });
    await client.query('COMMIT');
    return {format:'samosval-bug-batches',version:1,batches,pending};
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}

// План на будущее (договор §9, проект docs/superpowers/specs/2026-12-02-future-plan-design.md).
// Один растущий список пунктов: номер пункта — его место по времени появления,
// как номер жалобы, а не отдельное поле (миграция 052). Порядок чтения: сначала
// то, что ждёт работы и уже в работе, потом сделанное и убранное — владельцу
// нужен верх списка, а не архив.
const PLAN_ITEMS_SQL=`SELECT t.*,
    (SELECT count(*)::int FROM bug_plan_items n
      WHERE n.workspace_id=t.workspace_id AND (n.created_at,n.item_id)<=(t.created_at,t.item_id)) AS number,
    task.task_number,task.task_status
  FROM bug_plan_items t
  LEFT JOIN LATERAL (
    SELECT b.status AS task_status,
           (SELECT count(*)::int FROM bug_reports n
             WHERE n.workspace_id=b.workspace_id AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS task_number
      FROM bug_reports b WHERE b.workspace_id=t.workspace_id AND b.report_id=t.task_report_id) task ON true
  WHERE t.workspace_id=$1
  ORDER BY CASE t.status WHEN 'planned' THEN 0 WHEN 'working' THEN 1 WHEN 'done' THEN 2 ELSE 3 END,
           t.created_at,t.item_id`;

export async function readPlan(pool,uid){
  const client=await pool.connect();
  try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const actor=await profile(client,uid);
    // План ведёт владелец: читать его чужим нельзя, там пожелания бригады.
    if(!active(actor)||actor.role!=='admin')throw fail('forbidden',403);
    const rows=(await client.query(PLAN_ITEMS_SQL,[WS])).rows;
    const counts={planned:0,working:0,done:0,dropped:0};
    for(const row of rows)if(row.status in counts)counts[row.status]+=1;
    await client.query('COMMIT');
    return {format:'samosval-bugs-plan',version:1,counts,items:rows.map(row=>({
      item_id:row.item_id,number:Number(row.number),title:row.title,detail:row.detail||'',
      screen:row.screen||null,status:row.status,task_report_id:row.task_report_id||null,
      // Номер и статус задачи — только у пункта, из которого её создали.
      task_number:row.task_report_id&&row.task_number!==null?Number(row.task_number):null,
      task_status:row.task_report_id?row.task_status||null:null,
      // sources отдаём массивом как есть: он только дописывается, и карточка
      // показывает все сообщения с авторами и датами.
      sources:Array.isArray(row.sources)?row.sources:[],
      created_at:new Date(row.created_at).getTime(),updated_at:new Date(row.updated_at).getTime()}))};
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}

// Номер итерации: её место по времени среза, как у жалобы место по created_at
// (миграция 048). В ленте и в событии нужен номер для человека, а не batchId.
const BATCH_NUMBER=`SELECT count(*)::int AS n FROM bug_batches n JOIN bug_batches b
  ON b.workspace_id=n.workspace_id AND b.batch_id=$2
  WHERE n.workspace_id=$1 AND (n.sliced_at,n.batch_id)<=(b.sliced_at,b.batch_id)`;
// Остановка итерации из админки (план 2026-12-02, задача 5). Жалобы
// возвращаются в накопитель и уйдут в следующую итерацию, сама итерация
// закрывается как cancelled. Правило то же, что у службы на хосте
// (tools/bug-batch.mjs): отменять можно только отрезанную итерацию — в работе
// и после вливания откат уже небезопасен. Порядок блокировок — жалобы, потом
// строка итерации: так же делает служба на хосте, иначе две отмены одной пачки
// могли бы встать вклиньями друг в друга.
async function cancelBatchOperation(client,uid,actor,op){
  const rows=(await client.query(
    `SELECT report_id,group_id,message FROM bug_reports
      WHERE workspace_id=$1 AND batch_id=$2 ORDER BY created_at,report_id FOR UPDATE`,[WS,op.batchId])).rows;
  // Статус проверяется тем же UPDATE: между проверкой и записью итерацию мог
  // остановить кто-то ещё, и второй раз отменять уже нечего.
  const cancelled=await client.query(
    `UPDATE bug_batches SET status='cancelled',finished_at=now(),note=$3
      WHERE workspace_id=$1 AND batch_id=$2 AND status='cut' RETURNING batch_id`,
    [WS,op.batchId,op.note||null]);
  if(!cancelled.rowCount){
    const batch=(await client.query('SELECT status FROM bug_batches WHERE workspace_id=$1 AND batch_id=$2',
      [WS,op.batchId])).rows[0];
    if(!batch)throw fail('bug-batch-not-found',409);
    throw fail('bug-batch-not-cancellable',409);
  }
  const batchNumber=Number((await client.query(BATCH_NUMBER,[WS,op.batchId])).rows[0].n);
  const released=await client.query(
    'UPDATE bug_reports SET batch_id=NULL,updated_at=now() WHERE workspace_id=$1 AND batch_id=$2',[WS,op.batchId]);
  const numbers=await reportNumbers(client,rows.map(row=>row.report_id));
  // Событие — по ведущей жалобе каждой задачи: лента показывает, кого именно
  // коснулась отмена, и не раздувается десятком одинаковых строк. Событие без
  // report_id лента жалобы не показала бы, поэтому пишем на конкретную жалобу.
  const leads=new Map();
  for(const [index,row] of rows.entries()){
    const key=row.group_id||row.report_id;
    if(!leads.has(key))leads.set(key,{row,number:numbers[index]});
  }
  const detail=op.note?`Итерация №${batchNumber} · ${op.note}`:`Итерация №${batchNumber}`;
  for(const lead of leads.values()){
    await recordBugEvent(client,{reportId:lead.row.report_id,reportNumber:lead.number,
      reportTitle:shortMessage(lead.row.message),kind:'batch_cancelled',
      title:'Итерация остановлена, жалоба вернулась в очередь',detail,actorUid:uid,actorName:actor.display_name});
  }
  return {batchId:op.batchId,status:'cancelled',number:batchNumber,
    released:Number(released.rowCount??0)};
}
// «Добавить срочную»: готовая жалоба вне итерации входит в открытую итерацию.
// Числа итерации пересчитываются по факту — лента не должна врать о составе.
async function addToBatchOperation(client,uid,actor,op){
  const batch=(await client.query('SELECT status FROM bug_batches WHERE workspace_id=$1 AND batch_id=$2',
    [WS,op.batchId])).rows[0];
  if(!batch)throw fail('bug-batch-not-found',409);
  // После старта работы задачи уже разложены по агентам: новая жалоба попала
  // бы в пустоту, поэтому добавлять можно только в отрезанную итерацию.
  if(batch.status!=='cut')throw fail('bug-batch-closed',409);
  const report=(await client.query('SELECT * FROM bug_reports WHERE workspace_id=$1 AND report_id=$2 FOR UPDATE',
    [WS,op.reportId])).rows[0];
  if(!report)throw fail('bug-report-not-found',409);
  // В итерацию берём только готовую к работе жалобу: проверенную, не архивную
  // и ещё не занятую другой итерацией.
  if(report.status!=='checked'||report.batch_id||report.archived_at)throw fail('bug-report-not-ready',409);
  await client.query('UPDATE bug_reports SET batch_id=$3,updated_at=now() WHERE workspace_id=$1 AND report_id=$2',
    [WS,op.reportId,op.batchId]);
  // Задача — группа жалоб или одиночная жалоба: считаем уникальные group_id
  // плюс одиночек (у них вместо группы ключ — свой report_id).
  const counts=(await client.query(
    `SELECT count(*)::int AS reports,count(DISTINCT coalesce(group_id,report_id))::int AS tasks
       FROM bug_reports WHERE workspace_id=$1 AND batch_id=$2`,[WS,op.batchId])).rows[0];
  // Числа пишутся тем же условием «итерация ещё отрезана»: если её успели
  // остановить, жалоба не должна остаться в закрытой пачке.
  const updated=await client.query(
    `UPDATE bug_batches SET report_count=$3,task_count=$4
      WHERE workspace_id=$1 AND batch_id=$2 AND status='cut' RETURNING batch_id`,
    [WS,op.batchId,Number(counts.reports),Number(counts.tasks)]);
  if(!updated.rowCount)throw fail('bug-batch-closed',409);
  const batchNumber=Number((await client.query(BATCH_NUMBER,[WS,op.batchId])).rows[0].n);
  const number=Number((await client.query(NUMBER_QUERY,[WS,op.reportId])).rows[0].n);
  await recordBugEvent(client,{reportId:op.reportId,reportNumber:number,
    reportTitle:shortMessage(report.message),kind:'batch_added',
    title:'Жалоба добавлена в итерацию',detail:`Итерация №${batchNumber}`,actorUid:uid,actorName:actor.display_name});
  return {batchId:op.batchId,reportId:op.reportId,number,batchNumber,
    reportCount:Number(counts.reports),taskCount:Number(counts.tasks)};
}

// Номер пункта плана: его место по времени появления, как номер жалобы.
const PLAN_ITEM_NUMBER=`SELECT count(*)::int AS n FROM bug_plan_items n JOIN bug_plan_items i
  ON i.workspace_id=n.workspace_id AND i.item_id=$2
  WHERE n.workspace_id=$1 AND (n.created_at,n.item_id)<=(i.created_at,i.item_id)`;

// «Приступить» (договор §9): из пункта плана рождается обычная жалоба-задача.
// Дальше она идёт тем же путём, что и жалоба: разбор → работа → решение
// владельца → выпуск. Никакой отдельной очереди у плана нет — иначе владелец
// искал бы задачу в двух местах.
async function startPlanItemOperation(client,uid,actor,op){
  const item=(await client.query('SELECT * FROM bug_plan_items WHERE workspace_id=$1 AND item_id=$2 FOR UPDATE',
    [WS,op.itemId])).rows[0];
  if(!item)throw fail('bug-plan-item-not-found',409);
  // Только из «записан»: у пункта в работе уже есть задача, а убранный пункт
  // заново не берут — причина уже записана в его подробностях.
  if(item.status!=='planned')throw fail('bug-plan-item-not-startable',409);
  const itemNumber=Number((await client.query(PLAN_ITEM_NUMBER,[WS,op.itemId])).rows[0].n);
  // Текст задачи — заголовок, подробности и авторы пожелания: исполнитель
  // должен видеть, чего именно просили, не открывая карточку плана.
  const sources=Array.isArray(item.sources)?item.sources:[];
  const who=[...new Set(sources.map(source=>String(source?.author_name||'').trim()).filter(Boolean))];
  const message=[item.title,item.detail&&item.detail!==item.title?item.detail:'',
    who.length?`Просили: ${who.join(', ')}`:''].filter(Boolean).join('\n\n').slice(0,4000);
  const reportId=`bug_${randomUUID().replaceAll('-','')}`;
  await client.query(
    `INSERT INTO bug_reports(workspace_id,report_id,uid,author_name,author_role,screen,kind,message,diagnosis,status,category)
     VALUES ($1,$2,$3,$4,'admin',$5,'complaint',$6,$7::jsonb,'new','suggestion')`,
    [WS,reportId,uid,actor.display_name,item.screen,message,JSON.stringify({plan:{item_id:op.itemId,number:itemNumber}})]);
  await client.query(
    `UPDATE bug_plan_items SET status='working',task_report_id=$3,updated_at=now()
      WHERE workspace_id=$1 AND item_id=$2 AND status='planned'`,[WS,op.itemId,reportId]);
  const taskNumber=Number((await client.query(NUMBER_QUERY,[WS,reportId])).rows[0].n);
  // Лента «Ход работы» пишется по созданной задаче: у пункта плана своей ленты
  // нет, а владелец должен видеть, кто и когда взял пожелание в работу.
  await recordBugEvent(client,{reportId,reportNumber:taskNumber,reportTitle:shortMessage(message),
    kind:'plan_start',title:`Взято в работу: ${item.title}`,detail:`Пункт плана ${itemNumber}`,
    actorUid:uid,actorName:actor.display_name});
  return {itemId:op.itemId,itemNumber,taskReportId:reportId,taskNumber,status:'working'};
}

// «Убрать» (договор §9): пункт остаётся в свёрнутом списке навсегда, поэтому
// причина убирания дописывается к подробностям — отдельной колонки нет, а без
// причины строка выглядела бы забытой. Задача, если она уже шла, не
// останавливается: пункт убрали из плана, а не отменили работу.
async function dropPlanItemOperation(client,uid,actor,op){
  const item=(await client.query('SELECT * FROM bug_plan_items WHERE workspace_id=$1 AND item_id=$2 FOR UPDATE',
    [WS,op.itemId])).rows[0];
  if(!item)throw fail('bug-plan-item-not-found',409);
  if(item.status!=='planned'&&item.status!=='working')throw fail('bug-plan-item-not-droppable',409);
  const itemNumber=Number((await client.query(PLAN_ITEM_NUMBER,[WS,op.itemId])).rows[0].n);
  const detail=[item.detail||'',`Убрано: ${op.note}`].filter(Boolean).join('\n\n');
  await client.query(
    `UPDATE bug_plan_items SET status='dropped',detail=$3,updated_at=now()
      WHERE workspace_id=$1 AND item_id=$2 AND status IN ('planned','working')`,[WS,op.itemId,detail]);
  return {itemId:op.itemId,itemNumber,status:'dropped',taskReportId:item.task_report_id||null};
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
    // Пауза службы (Task 4): работа-начинающие операции отказывают так же, как
    // приём жалобы. Повтор уже выполненной операции сюда не доходит — его
    // квитанция возвращена выше, поэтому пауза не «переигрывает» прошлое.
    if(startsBugWork(op.type)){
      const service=await readBugServiceStateLocked(client,WS);
      if(service.paused)throw fail(BUG_SERVICE_PAUSED,503);
    }
    // Итерация пачки — отдельная ветка: у неё своя цель (сама пачка), и
    // загружать жалобу как обязательную нельзя — у «Остановить» её в запросе
    // может не быть вовсе.
    if(op.type==='bug.batchCancel'||op.type==='bug.batchAdd'){
      const result=op.type==='bug.batchCancel'
        ?await cancelBatchOperation(client,uid,actor,op)
        :await addToBatchOperation(client,uid,actor,op);
      const batchReceipt={outcome:'confirmed',operationId:op.id,result};
      await client.query('UPDATE bug_report_receipts SET result=$2::jsonb WHERE operation_id=$1',
        [op.id,JSON.stringify(batchReceipt)]);
      await client.query('COMMIT');
      return batchReceipt;
    }
    // Пункт плана — отдельная ветка по той же причине: у операции нет
    // reportId, её цель — строка bug_plan_items.
    if(op.type==='plan.start'||op.type==='plan.drop'){
      const result=op.type==='plan.start'
        ?await startPlanItemOperation(client,uid,actor,op)
        :await dropPlanItemOperation(client,uid,actor,op);
      const planReceipt={outcome:'confirmed',operationId:op.id,result};
      await client.query('UPDATE bug_report_receipts SET result=$2::jsonb WHERE operation_id=$1',
        [op.id,JSON.stringify(planReceipt)]);
      await client.query('COMMIT');
      return planReceipt;
    }
    const target=(await client.query('SELECT * FROM bug_reports WHERE workspace_id=$1 AND report_id=$2 FOR UPDATE',[WS,op.reportId])).rows[0];
    if(!target)throw fail('bug-report-not-found',409);
    const number=Number((await client.query(NUMBER_QUERY,[WS,target.report_id])).rows[0].n);
    // Архив — отдельная ветка: закрытую жалобу нельзя «запустить» или
    // «выпустить», пока её не вернули. Старые статусы (fixed/rejected/duplicate)
    // тоже считаются архивом: это записи прошлых выпусков.
    const archived=Boolean(target.archived_at)||ARCHIVE_STATUSES.includes(target.status);
    // Группа — одна тема по одному экрану. Действия владельца меняют статус
    // всем живым участникам сразу: иначе они разъедутся по стадиям, а карточка
    // группы начнёт врать. Строку группы держим до конца транзакции: пока
    // действие не завершилось, состав менять нельзя.
    const group=target.group_id?(await client.query(
      'SELECT group_id,status FROM bug_groups WHERE workspace_id=$1 AND group_id=$2 FOR UPDATE',[WS,target.group_id])).rows[0]||null:null;
    const members=group?(await client.query(
      `SELECT * FROM bug_reports WHERE workspace_id=$1 AND group_id=$2
        ORDER BY created_at, report_id FOR UPDATE`,[WS,group.group_id])).rows:[target];
    const isArchived=row=>Boolean(row.archived_at)||ARCHIVE_STATUSES.includes(row.status);
    // Архивные участники остаются как есть: вернуть их может только «Вернуть».
    const affected=members.filter(row=>!isArchived(row));
    // Карантин шума (Task 5): отсеянная строка невидима в обычном списке.
    // Любая операция, кроме возврата из карантина, оставила бы её скрытой с
    // уже изменённым статусом. Поэтому разрешён ровно один путь — bug.recover.
    if(op.type!=='bug.recover'&&(target.quarantined_at||affected.some(row=>row.quarantined_at)))
      throw fail('bug-report-quarantined',409);
    const affectedIds=affected.map(row=>row.report_id);
    const numbers=await reportNumbers(client,affectedIds);
    // Из какого статуса какое действие осмысленно. Проверка на сервере
    // обязательна: старая админка могла остаться открытой на телефоне, а кнопка
    // «Выпустить» на недоделанной жалобе — это публикация пустоты.
    const TRANSITIONS={
      'bug.analyze':['new','checking','checked'],
      'bug.launch':['new','checking','checked','analysis'],
      'bug.rework':['ready'],
      'bug.release':['ready'],
    };
    // Все участники должны быть в подходящем статусе: частичное применение
    // оставило бы группу в разных стадиях. Отказ — до любого UPDATE.
    const requireStatus=type=>{
      if(archived)throw fail('bug-report-archived',409);
      if(affected.some(row=>!TRANSITIONS[type].includes(row.status)))throw fail('bug-report-wrong-status',409);
    };
    const actorName=actor.display_name;
    const nowIso=new Date().toISOString();
    // Одна строка ленты на операцию. Пишется в этой же транзакции: если
    // UPDATE откатится, лента не соврёт о том, чего не случилось.
    const eventOn=(row,rowNumber,kind,title,detail=null)=>recordBugEvent(client,{reportId:row.report_id,
      reportNumber:rowNumber,reportTitle:shortMessage(row.message),kind,title,detail,actorUid:uid,actorName});
    const event=(kind,title,detail=null)=>eventOn(target,number,kind,title,detail);
    // Одна строка на всю группу: десять участников не должны давать десять
    // одинаковых строк — иначе лента перестаёт читаться. Номера в заголовке
    // показывают, кого именно касается действие.
    const groupTitle=title=>numbers.length>1?`${title} · ${numbers.map(n=>`№${n}`).join(', ')}`:title;
    const groupInfo=status=>group?{id:group.group_id,status}:null;
    const decision=extra=>({type:op.type,by:uid,byName:actorName,at:nowIso,note:op.note||'',...extra});
    let result;
    if(op.type==='bug.analyze'||op.type==='bug.launch'||op.type==='bug.rework'){
      requireStatus(op.type);
      // Работу ведёт не сервер, а служба на хосте (tools/bug-work.mjs): она
      // поднимает сессию OpenCode, следит за ней и складывает результат в
      // candidate. Здесь только очередь и намерение — так кнопка не зависит от
      // того, жива ли сессия прямо сейчас.
      const next=op.type==='bug.analyze'?'analysis':'working';
      const extra=op.type==='bug.rework'?{rework:{note:op.note||'',at:nowIso,by:actorName}}:{};
      await client.query(
        `UPDATE bug_reports SET status=$3,work_state='idle',work_note=NULL,updated_at=now(),
                decision=coalesce(decision,'{}'::jsonb)||$4::jsonb
          WHERE workspace_id=$1 AND report_id=ANY($2::text[])`,
        [WS,affectedIds,next,JSON.stringify(decision(extra))]);
      if(op.type==='bug.analyze')await event('analyze',groupTitle('Владелец отправил на анализ'));
      else if(op.type==='bug.launch')await event('launch',groupTitle('Владелец запустил работу'));
      else await event('rework',groupTitle('Возвращено на доработку'),op.note||null);
      // «На анализ» и «Запустить» фиксируют состав: новая похожая жалоба
      // начнёт свою группу, а не изменит идущую задачу.
      const fixed=op.type==='bug.analyze'||op.type==='bug.launch';
      if(group&&fixed)await client.query(
        "UPDATE bug_groups SET status='fixed',updated_at=now() WHERE workspace_id=$1 AND group_id=$2 AND status='open'",
        [WS,group.group_id]);
      result={reportId:op.reportId,status:next,affected:numbers,group:groupInfo(fixed?'fixed':group?.status||null)};
    }else if(op.type==='bug.release'){
      requireStatus('bug.release');
      // Решение владельца: публикацию выполняет та же служба отдельной сессией
      // (publish.done), чтобы выпуск шёл по правилам проекта, а не «на веру».
      await client.query(
        `UPDATE bug_reports SET status='released',work_state='idle',updated_at=now(),
                decision=$3::jsonb
          WHERE workspace_id=$1 AND report_id=ANY($2::text[])`,
        [WS,affectedIds,JSON.stringify(decision({publish:{requested:true,done:false,state:'requested',at:nowIso}}))]);
      await event('release_requested',groupTitle('Выпуск запрошен'));
      result={reportId:op.reportId,status:'released',affected:numbers,group:groupInfo(group?.status||null)};
    }else if(op.type==='bug.done'||op.type==='bug.reject'||op.type==='bug.cancel'){
      // «Сделано», «Отклонить» и «Отменить жалобу» уводят жалобу с глаз в архив.
      // Прежний статус запоминаем: в течение 7 дней запись можно вернуть туда же.
      if(archived)throw fail('bug-report-archived',409);
      const reason=op.type==='bug.done'?'done':op.type==='bug.cancel'?'cancelled':'rejected';
      // Сессию, которая ещё работает, останавливает служба: у неё есть доступ к
      // OpenCode. Сервер только просит — work_state='stopping'.
      const stop=affected.some(row=>row.work_state==='running');
      // prev_status берём из самой строки: у участников группы он свой.
      await client.query(
        `UPDATE bug_reports SET status='archived',prev_status=status,archived_at=now(),archived_by=$3,
                archived_by_name=$4,archived_reason=$5,archive_note=$6,
                work_state=CASE WHEN work_state='running' THEN 'stopping' ELSE 'idle' END,updated_at=now(),
                decision=coalesce(decision,'{}'::jsonb)||$7::jsonb
          WHERE workspace_id=$1 AND report_id=ANY($2::text[])`,
        [WS,affectedIds,uid,actorName,reason,op.note||'',JSON.stringify(decision())]);
      await event('archived',groupTitle(op.type==='bug.done'?'В архив: сделано':
        op.type==='bug.cancel'?'В архив: отменена':'В архив: отклонено'),op.note||null);
      // Живых участников не осталось — группа закрыта: новая похожая жалоба
      // не должна входить в архивную группу и наследовать её вердикт.
      if(group)await client.query(
        "UPDATE bug_groups SET status='closed',updated_at=now() WHERE workspace_id=$1 AND group_id=$2 AND status<>'closed'",
        [WS,group.group_id]);
      result={reportId:op.reportId,status:'archived',reason,stopped:stop,affected:numbers,group:groupInfo(group?'closed':null)};
    }else if(op.type==='bug.comment'){
      // Комментарий владельца к одной жалобе (решение владельца 02.12.2026):
      // «что изменить или добавить». Применяется только к этой карточке, а не
      // ко всей группе: замечание относится к конкретной формулировке.
      if(archived)throw fail('bug-report-archived',409);
      // Работающую сессию останавливает служба — так же, как при закрытии.
      // Понимание сбрасывается в null: условие отбора в mullChecked
      // (`diagnosis->'understanding' IS NULL`) снова сработает, и служба
      // перечитает жалобу с учётом комментария. Статус «проверена» возвращает
      // её в обычную очередь разбора.
      // Готовый предварительный разбор сбрасывается: требование изменилось, и
      // старая причина могла перестать быть верной (решение владельца
      // 05.12.2026). Сессию разбора не трогаем здесь — служба прервёт её на
      // ближайшем проходе (stopOrphanAnalyses) и разберёт жалобу заново.
      await client.query(
        `UPDATE bug_reports SET status='checked',updated_at=now(),
                work_state=CASE WHEN work_state='running' THEN 'stopping' ELSE 'idle' END,
                analysis_state=NULL,analysis=NULL,analysis_started_at=NULL,analysis_tries=0,
                notes=coalesce(notes,'[]'::jsonb)||jsonb_build_array(
                  jsonb_build_object('at',$3::text,'by',$4::text,'text',$5::text)),
                diagnosis=jsonb_set(coalesce(diagnosis,'{}'::jsonb),'{understanding}','null'::jsonb)
          WHERE workspace_id=$1 AND report_id=$2`,
        [WS,op.reportId,nowIso,actorName,op.note]);
      await eventOn(target,number,'comment','Комментарий владельца',op.note);
      result={reportId:op.reportId,status:'checked',reanalysis:true,number};
    }else if(op.type==='bug.duplicate'){
      if(archived)throw fail('bug-report-archived',409);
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
      // Дубль не может быть участником той же группы: мы бы закрыли жалобу
      // ссылкой на неё саму.
      if(affectedIds.includes(duplicateOf))throw fail('invalid-bug-operation');
      const duplicateNumber=Number((await client.query(NUMBER_QUERY,[WS,duplicateOf])).rows[0].n);
      const stop=affected.some(row=>row.work_state==='running');
      await client.query(
        `UPDATE bug_reports SET status='archived',prev_status=status,archived_at=now(),archived_by=$3,
                archived_by_name=$4,archived_reason='duplicate',archive_note=$5,duplicate_of=$6,
                work_state=CASE WHEN work_state='running' THEN 'stopping' ELSE 'idle' END,updated_at=now(),
                decision=coalesce(decision,'{}'::jsonb)||$7::jsonb
          WHERE workspace_id=$1 AND report_id=ANY($2::text[])`,
        [WS,affectedIds,uid,actorName,op.note||'',duplicateOf,JSON.stringify(decision({duplicateOf}))]);
      await event('archived',groupTitle(`В архив: дубль №${duplicateNumber}`),op.note||null);
      if(group)await client.query(
        "UPDATE bug_groups SET status='closed',updated_at=now() WHERE workspace_id=$1 AND group_id=$2 AND status<>'closed'",
        [WS,group.group_id]);
      result={reportId:op.reportId,status:'archived',reason:'duplicate',duplicateOf,stopped:stop,
        affected:numbers,group:groupInfo(group?'closed':null)};
    }else if(op.type==='bug.split'){
      // Разделение возвращает каждой жалобе отдельную жизнь: машина иногда
      // ошибается, и отменить её ошибку владелец должен уметь сам. Вердикты
      // жалоб и общий вердикт группы остаются: делим состав, а не вывод.
      if(!group)throw fail('bug-report-not-grouped',409);
      if(archived)throw fail('bug-report-archived',409);
      const allNumbers=await reportNumbers(client,members.map(row=>row.report_id));
      await client.query('UPDATE bug_reports SET group_id=NULL,updated_at=now() WHERE workspace_id=$1 AND group_id=$2',
        [WS,group.group_id]);
      await client.query("UPDATE bug_groups SET status='closed',updated_at=now() WHERE workspace_id=$1 AND group_id=$2",
        [WS,group.group_id]);
      // Здесь событие пишется каждому: после разделения у жалобы своя жизнь, и
      // в её ленте должно быть видно, почему она больше не вместе с другими.
      for(const [i,row] of members.entries()){
        const others=allNumbers.filter((_,j)=>j!==i).map(n=>`№${n}`).join(', ');
        await eventOn(row,allNumbers[i],'split',others
          ?`Разделено: №${allNumbers[i]} больше не вместе с ${others}`
          :`Разделено: №${allNumbers[i]} — снова отдельно`);
      }
      result={reportId:op.reportId,status:target.status,affected:allNumbers,group:groupInfo('closed')};
    }else if(op.type==='bug.recover'){
      // Карантин шума (Task 5): вернуть ту же строку в обычный поток. Второй
      // жалобы не появляется — report_id, номер, автор и история остаются
      // прежними, снимается только пометка quarantined_at. CAS по
      // state='quarantined' не даёт двум администраторам вернуть запись
      // дважды: второй recover получает 409, а не переписывает чужой.
      const recovered=await client.query(
        `UPDATE bug_quarantine
            SET state='recovered',recovered_at=now(),recovered_by=$3,
                recover_operation_id=$4,updated_at=now()
          WHERE workspace_id=$1 AND report_id=$2 AND state='quarantined'
          RETURNING report_id`,
        [WS,op.reportId,uid,op.id]);
      if(!recovered.rowCount){
        const existing=(await client.query(
          'SELECT state FROM bug_quarantine WHERE workspace_id=$1 AND report_id=$2',[WS,op.reportId])).rows[0];
        if(!existing)throw fail('bug-report-not-quarantined',409);
        throw fail('bug-report-quarantine-stale',409);
      }
      // Вторая половина CAS: пометка на самой жалобе. Если её уже сняли,
      // транзакция откатится целиком и состояние карантина не разъедется.
      const back=await client.query(
        `UPDATE bug_reports SET quarantined_at=NULL,updated_at=now()
          WHERE workspace_id=$1 AND report_id=$2 AND quarantined_at IS NOT NULL
          RETURNING status`,
        [WS,op.reportId]);
      if(!back.rowCount)throw fail('bug-report-quarantine-stale',409);
      await event('recovered','Возвращено из карантина',op.note||null);
      result={reportId:op.reportId,status:back.rows[0].status,quarantined:false,number};
    }else if(op.type==='bug.restore'){
      // Возврат из архива: только 7 дней, дальше запись удаляется службой и
      // восстанавливать нечего — текст остаётся в общем файле жалоб.
      if(!archived)throw fail('bug-report-not-archived',409);
      const closedAt=target.archived_at?new Date(target.archived_at).getTime():new Date(target.updated_at).getTime();
      if(Date.now()-closedAt>7*24*60*60*1000)throw fail('bug-report-archive-expired',409);
      const back=target.prev_status&&!ARCHIVE_STATUSES.includes(target.prev_status)?target.prev_status:'checked';
      await client.query(
        `UPDATE bug_reports SET status=$3,prev_status=NULL,archived_at=NULL,archived_by=NULL,
                archived_by_name=NULL,archived_reason=NULL,archive_note=NULL,updated_at=now()
          WHERE workspace_id=$1 AND report_id=$2`,[WS,op.reportId,back]);
      await event('restored','Возвращено из архива');
      result={reportId:op.reportId,status:back};
    }else{
      // bug.rescore — только оценка важности. Ни статуса, ни архива, ни монет:
      // монет за жалобы больше нет (решение владельца 02.12.2026). События
      // тоже нет: лента — про ход работы, а не про бухгалтерию оценок.
      await client.query('UPDATE bug_reports SET value_score=$3,updated_at=now() WHERE workspace_id=$1 AND report_id=$2',
        [WS,op.reportId,op.valueScore]);
      result={reportId:op.reportId,status:target.status,valueScore:op.valueScore};
    }
    const receipt={outcome:'confirmed',operationId:op.id,result};
    await client.query('UPDATE bug_report_receipts SET result=$2::jsonb WHERE operation_id=$1',[op.id,JSON.stringify(receipt)]);
    await client.query('COMMIT');
    return receipt;
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}

// ───────────────────── массовые решения (Task 7) ─────────────────────

// Массовые действия над жалобами. Это не второй конвейер и не второй
// диспетчер: каждый элемент выполняется тем же bugOperation, поэтому у него
// своя квитанция и своя сессия/задача. Квитанция пачки хранится под id всего
// запроса: повтор возвращает сохранённый результат и не запускает действия
// заново, а другое тело с тем же id — 409.
//
// Группа жалоб — одна тема и одна задача: первая жалоба группы запускает
// операцию (bugOperation сам раскрывает группу в участников), остальные
// участники получают accepted с пометкой covered и второго действия не дают.
// Так массовый запуск двух жалоб одной группы создаёт ровно одну задачу/слот.
const BULK_OPERATIONS=new Set([
  'bug.analyze','bug.launch','bug.rework','bug.release',
  'bug.done','bug.reject','bug.cancel',
]);
const BULK_REPORT_ID=/^bug_[a-f0-9]{32}$/;

// Производный id элемента: <id пачки>_<hash8 от reportId>. Схема хранит
// operation_id как text, но normalizeBugOperation ограничивает id 128 знаками,
// поэтому длинный id пачки безопасно укорачиваем, оставляя суффикс.
function bulkItemOperationId(bulkId,reportId){
  const suffix='_'+createHash('sha256').update(reportId).digest('hex').slice(0,8);
  return bulkId.slice(0,128-suffix.length)+suffix;
}

export async function bulkBugOperation(pool,uid,input,{operation=bugOperation}={}){
  const bulk=normalizeBugBulkOperation(input);
  if(!BULK_OPERATIONS.has(bulk.type))throw fail('invalid-bug-operation');
  const hash=createHash('sha256').update(JSON.stringify(bulk)).digest('hex');
  // Короткая транзакция только для прав, квитанции, паузы и снимка статусов.
  // Действия по элементам идут отдельными bugOperation, поэтому нельзя держать
  // соединение пула открытым на всю пачку: пять параллельных пачек заняли бы
  // весь пул (max 5) и элементы ждали бы соединение вечно.
  let rows=[];
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const actor=await profile(client,uid,'FOR SHARE');
    if(!active(actor)||actor.role!=='admin')throw fail('forbidden',403);
    const inserted=await client.query("INSERT INTO bug_report_receipts(operation_id,uid,request_hash,result) VALUES ($1,$2,$3,'{}'::jsonb) ON CONFLICT DO NOTHING RETURNING operation_id",[bulk.id,uid,hash]);
    if(!inserted.rowCount){
      const old=(await client.query('SELECT uid,request_hash,result FROM bug_report_receipts WHERE operation_id=$1',[bulk.id])).rows[0];
      if(!old||old.uid!==uid||old.request_hash!==hash)throw fail('operation-id-reused',409);
      // Готовый результат возвращаем как есть. Незавершённую пачку (сбой
      // посреди действий) безопасно повторить: у каждого элемента свой
      // производный id, поэтому уже выполненные вернутся из своей квитанции.
      if(old.result&&typeof old.result==='object'&&old.result.outcome){
        await client.query('COMMIT');
        return {...old.result,replayed:true};
      }
    }
    // Пауза службы: если действие начинает работу, вся пачка отклоняется
    // целиком (503), без частичного применения. Проверка до первого действия.
    if(startsBugWork(bulk.type)){
      const service=await readBugServiceStateLocked(client,WS);
      if(service.paused)throw fail(BUG_SERVICE_PAUSED,503);
    }
    // Один предварительный снимок: статус, архив, карантин, вид и группа.
    // Проверки построчные, чтобы один плохой ID не отменял остальные.
    const known=bulk.reportIds.filter(reportId=>BULK_REPORT_ID.test(reportId));
    rows=known.length?(await client.query(
      `SELECT b.report_id,b.group_id,b.kind,b.status,b.archived_at,b.quarantined_at,
              (SELECT count(*)::int FROM bug_reports n
                 WHERE n.workspace_id=b.workspace_id AND (n.created_at,n.report_id)<=(b.created_at,b.report_id)) AS number
         FROM bug_reports b WHERE b.workspace_id=$1 AND b.report_id=ANY($2::text[])`,
      [WS,known])).rows:[];
    await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  const byId=new Map(rows.map(row=>[row.report_id,row]));
  const results=[];
  // Группа, по которой действие уже выполнено (или уже отказало): повторно
  // её не запускаем — иначе две жалобы одной группы дали бы две сессии.
  const processed=new Map();
  for(const reportId of bulk.reportIds){
    if(!BULK_REPORT_ID.test(reportId)){
      results.push({reportId,outcome:'rejected',code:'invalid-bug-operation'});
      continue;
    }
    const row=byId.get(reportId);
    if(!row){
      results.push({reportId,outcome:'rejected',code:'bug-report-not-found'});
      continue;
    }
    const number=Number(row.number)||undefined;
    if(row.kind==='plan'){
      results.push({reportId,outcome:'rejected',code:'invalid-bug-operation',number});
      continue;
    }
    if(row.quarantined_at){
      results.push({reportId,outcome:'rejected',code:'bug-report-quarantined',number});
      continue;
    }
    if(row.archived_at||ARCHIVE_STATUSES.includes(row.status)){
      results.push({reportId,outcome:'rejected',code:'bug-report-archived',number});
      continue;
    }
    const groupKey=row.group_id?`g:${row.group_id}`:`r:${reportId}`;
    const previous=processed.get(groupKey);
    if(previous){
      results.push({reportId,outcome:previous.outcome,code:previous.code,number,
        covered:true,coveredBy:previous.reportId});
      continue;
    }
    try{
      await operation(pool,uid,{id:bulkItemOperationId(bulk.id,reportId),type:bulk.type,reportId,note:bulk.note});
      const accepted={reportId,outcome:'accepted',number};
      results.push(accepted);
      processed.set(groupKey,accepted);
    }catch(error){
      // Отказ по правилам (статус, архив, пауза) — результат по элементу.
      // Неожиданную ошибку базы не прячем: пачка прерывается, а повтор с тем
      // же id безопасен, потому что действия идемпотентны по производному id.
      if(!error||typeof error.status!=='number')throw error;
      const code=typeof error.code==='string'&&error.code?error.code:'invalid-bug-operation';
      const rejected={reportId,outcome:'rejected',code,number};
      results.push(rejected);
      processed.set(groupKey,{...rejected,reportId});
    }
  }
  const accepted=results.filter(row=>row.outcome==='accepted').map(row=>row.reportId);
  const rejected=results.filter(row=>row.outcome==='rejected').map(row=>row.reportId);
  const receipt={outcome:rejected.length?'partial':'confirmed',operationId:bulk.id,results,accepted,rejected};
  // Финал — отдельным автокоммитом: соединение на время действий не держим.
  await pool.query('UPDATE bug_report_receipts SET result=$2::jsonb WHERE operation_id=$1',[bulk.id,JSON.stringify(receipt)]);
  return receipt;
}
