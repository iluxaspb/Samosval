import {truckPhones} from './truck-phone.mjs';
import http from 'node:http';
import {configureHttpServer} from './http-timeouts.mjs';
import {readServerControl,submitServerCommand,observeServerRequest} from './server-control.mjs';
import {sendJson as send} from './json-response.mjs';
import {dataVersion,sharedValue,sendVersioned} from './snapshot-cache.mjs';
import {readNotifications,submitNotificationTest,deliverNotification} from './notification-store.mjs';
import {installDatasetGuard,datasetRequest} from './dataset-guard.mjs';
// Автоловля серверных ошибок и очередь уведомлений о выпуске (задача
// 2026-12-02, части 2 и 3). Оба модуля сами ловят свои сбои: сломанный
// error-sink не должен ронять запрос, а недоставленный push — решение.
import {serverError} from './error-sink.mjs';
import {deliverBugPush} from './bug-push.mjs';
import {readBackups,submitBackup} from './backup-store.mjs';
import {submitReport} from './report-store.mjs';
import {readArchiveSnapshot} from './archive-read.mjs';
import {readLineHistory,historyOperation} from './history-store.mjs';
import { Pool } from 'pg';
import { verifyFirebaseUser, verifyFirebaseIdentity } from './auth.mjs';
import {readSession,registerPending,readAdministration,identityOperation,readMembers,
  registerWithPassword,loginWithPassword,refreshSession,logoutSession,revokeAllSessions,
  listSessions,revokeSession,issuePasswordReset,consumePasswordReset} from './identity-store.mjs';
import {loadSessionSecret} from './auth-config.mjs';
import {verifySession} from './auth-local.mjs';
import { submitLineOperation } from './line-store.mjs';
import { readLineSnapshot } from './line-read.mjs';
import {createPresenceService} from './tabel-presence.mjs';
import {authorizeTabelPresence} from './tabel-store.mjs';
import { readTabel, commitTabel } from './tabel-store.mjs';
import { closeShiftOperation } from './shift-close.mjs';
import { startShiftOperation } from './shift-start.mjs';
import { readCatalog, submitControl } from './control-store.mjs';
import {readSettings,submitSettings} from './settings-store.mjs';
import {submitArchive} from './archive-store.mjs';
import {submitBugReport,readBugReports,readBugQuarantine,readBatches,readPlan,bugOperation,bulkBugOperation,readBugService,setBugServicePause,setBugServiceMode} from './bug-store.mjs';
import {readBugRun,requestBugRun,cancelBugRun} from './bug-runs.mjs';
import {readReleaseRollback,requestReleaseRollback,cancelReleaseRollback} from './release-rollback.mjs';
import {readBugEvents} from './bug-events.mjs';
import {checkBugBody} from './bug-rules.mjs';
import {readChat,postChat,deleteChat,markChatRead,registerChatFile,readChatFile,assertChatWrite,chatFileUnused,staleChatAttachments} from './chat-store.mjs';
import {writeChatFile,openChatFile,removeChatFile} from './chat-files.mjs';
import {normalizeChatFile} from './chat-rules.mjs';
import {pushConfigured,pushPublicKey,pushDeadFor,subscribePush,unsubscribePush,deliverChatPush,sendTestPush} from './chat-push.mjs';
import {readGames,submitGame,loadGamesSnapshot,gamesText} from './game-store.mjs';
import {readAuxiliary,submitAuxiliary,loadAuxiliarySnapshot,auxiliaryText} from './auxiliary-store.mjs';
import {readActor} from './service-command.mjs';
import {handleHealthRequest} from './health.mjs';
import {handleV2Request} from './v2-router.mjs';
import {readAuthorityState,switchAuthority,assertWriteAuthority,touchPresence} from './authority.mjs';
import {appendReplicaBatch,readReplicaJournal} from './replica-store.mjs';
import {applyServiceGate} from './service-gate.mjs';
import {readChanges,createChangeHub,changeSince} from './change-feed.mjs';

const required = ['POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD', 'FIREBASE_PROJECT_ID'];
for (const key of required) {
  if (!process.env[key] || process.env[key] === 'REPLACE_WITH_A_LONG_RANDOM_SECRET')
    throw new Error(`Missing or unsafe configuration: ${key}`);
}
const permittedOrigins = new Set(String(process.env.ALLOWED_ORIGINS||'').split(',').map(s=>s.trim()).filter(Boolean));
// Секрет подписи сессий загружается один раз при старте: он нужен локальному
// входу и проверке токенов. Заданный, но неверный секрет останавливает запуск,
// отсутствующий — заменяется временным на процесс (auth-config предупреждает).
const sessionSecret = await loadSessionSecret();
const pool = new Pool({
  host:process.env.PGHOST||'postgres', port:Number(process.env.PGPORT||5432),
  database:process.env.POSTGRES_DB, user:process.env.POSTGRES_USER,
  password:process.env.POSTGRES_PASSWORD, max:5,
  connectionTimeoutMillis:2000, idleTimeoutMillis:30000
});
// Обслуживание БД может оборвать простаивающее соединение пула: одиночный
// разрыв логируем и продолжаем — pg создаст новое соединение по запросу.
pool.on('error',error=>console.error('[pg-pool] idle client error',error?.code||error?.name||'unknown'));
installDatasetGuard(pool);
const changeWorkspace=process.env.WORKSPACE_ID||'main_workspace';
// Один таймер журнала изменений на процесс: пока есть подписчики SSE, раз в
// секунду читается только номер версии (миграция 033). Таймер сам останавливается,
// когда подписчиков нет, и не мешает процессу завершиться (unref).
const changeHub=createChangeHub(pool,{workspaceId:changeWorkspace});
const tabelPresence=createPresenceService({authorize:(uid,target)=>authorizeTabelPresence(pool,uid,target),workspaceId:process.env.WORKSPACE_ID||'main_workspace'});
function readJson(req,limit=262144) {
  return new Promise((resolve,reject)=>{
    const chunks=[];let bytes=0,aborted=false;
    req.on('data',chunk=>{
      bytes+=chunk.length;
      if(bytes>limit){aborted=true;reject(Object.assign(new Error('body-too-large'),{status:413}));req.destroy();}
      else if(!aborted)chunks.push(chunk);
    });
    req.on('end',()=>{
      if(aborted)return;
      try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}
      catch{reject(Object.assign(new Error('invalid-json'),{status:400}));}
    });
    req.on('error',reject);
  });
}
const RESET_REQUEST_MESSAGE='Если учётная запись с такой почтой существует, ссылка для восстановления отправлена.';
const AUTH_ERROR_STATUSES=new Set([400,401,403,409,413,415,429]);
// Ответы локального входа не должны раскрывать текст ошибки базы: наружу
// уходит только короткий код из белого списка, остальное — в журнал.
function authFailure(res,error,label){
  const status=AUTH_ERROR_STATUSES.has(error?.status)?error.status:500;
  if(status===500){console.error('[auth-api] '+label+' failed',error?.code||error?.name||'unknown');void serverError(pool,'auth-api',error,{route:label});}
  const code=typeof error?.code==='string'&&/^[a-z][a-z0-9-]{1,63}$/.test(error.code)?error.code:'invalid-request';
  return send(res,status,{error:status===500?'server-error':code});
}
const jsonBody=req=>String(req.headers['content-type']||'').toLowerCase().startsWith('application/json');
const bodyObject=value=>value&&typeof value==='object'&&!Array.isArray(value)?value:{};
const textValue=value=>typeof value==='string'?value:'';
const hasTokens=result=>!!(result&&(result.tokens||result.accessToken||result.refreshToken));
// В журнал устройств уходят только признаки устройства, без адресов и токенов.
function deviceInfoFrom(req,body){
  const info={...bodyObject(body?.device)};
  if(!info.userAgent&&req.headers['user-agent'])info.userAgent=String(req.headers['user-agent']);
  return info;
}
// Проверка локального access-токена: подпись, тип и срок проверяет auth-local,
// затем база подтверждает, что сессия не отозвана и не истекла, а профиль
// активен и не удалён. Ошибка базы не превращается в успешную проверку.
async function verifyAccessToken(req){
  const match=/^Bearer\s+([A-Za-z0-9._-]{1,4096})$/i.exec(String(req.headers.authorization||'').trim());
  if(!match)return null;
  const claims=await verifySession(match[1],{secret:sessionSecret,type:'access'});
  if(!claims||typeof claims.sid!=='string'||!claims.sid||claims.sid.length>128)return null;
  const row=(await pool.query("SELECT s.id,s.uid,s.expires_at,s.revoked_at,u.status,u.profile FROM user_sessions s JOIN app_users u ON u.uid=s.uid WHERE s.id=$1 AND s.uid=$2",[claims.sid,claims.uid])).rows[0];
  if(!row||row.revoked_at||new Date(row.expires_at).getTime()<=Date.now())return null;
  if(row.status!=='active'||row.profile?.deleted)return null;
  return {uid:row.uid,sid:row.id};
}
// Единая проверка запроса: сначала локальная сессия Ubuntu (клиент working-test
// входит через /api/v1/auth/login), затем Firebase ID-токен для legacy-путей.
// Ошибка проверки локального токена не считается отказом: пробуем Firebase.
async function verifyRequestUser(req){
  const local=await verifyAccessToken(req);
  if(local&&local.uid)return local.uid;
  return verifyFirebaseUser(req);
}
const server=http.createServer((req,res)=>datasetRequest(pool,req,res,async()=>{
  observeServerRequest(req,res);
  const origin=req.headers.origin;
  if(origin){
    if(!permittedOrigins.has(origin)) return send(res,403,{error:'origin-not-allowed'});
    res.setHeader('Access-Control-Allow-Origin',origin);
    res.setHeader('Vary','Origin');
    res.setHeader('Access-Control-Allow-Methods','GET, POST, DELETE, OPTIONS');
    // Заголовки загрузки файла чата: тело — сырые байты, а имя, тип и размер
    // приходят отдельно, чтобы сервер не разбирал multipart.
    res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type, X-Samosval-Epoch, X-Samosval-Generation, If-None-Match, X-Chat-File-Id, X-Chat-File-Name, X-Chat-File-Mime, X-Chat-File-Bytes');
    res.setHeader('Access-Control-Max-Age','600');
    res.setHeader('Access-Control-Expose-Headers','X-Samosval-Epoch, X-Samosval-Generation, ETag, Content-Disposition');
  }
  const requestUrl=new URL(req.url||'/', 'http://localhost');
  const path=requestUrl.pathname;
  if(req.method==='OPTIONS')return send(res,204,{});
  if(handleHealthRequest(req,res))return;
  if(req.method==='GET' && path==='/health/live')return send(res,200,{status:'ok'});
  if(req.method==='GET' && path==='/health/ready'){
    try{await pool.query('SELECT 1');return send(res,200,{status:'ready',database:'connected'});}
    catch{return send(res,503,{status:'unavailable'});}
  }
  // Окно обслуживания и переключение протокола (design §9, §13). Гейт стоит
  // после проверки origin/CORS и health-проб (preflight и мониторинг не
  // ломаются), но до разбора тела и любых доменных вызовов: закрытый сервер
  // отвечает `503 maintenance` на все /api/v1|v2 чтения и записи, кроме health
  // и локального входа, а устаревший клиент на v1-маршрутах смен получает
  // `426 protocol-upgrade-required` вместо singleton-данных. Оба флага читаются
  // из env на каждый запрос, перезапуск для окна не нужен.
  if(applyServiceGate({path,method:req.method,res,send,env:process.env}))return;
  // Журнал изменений: «что изменилось с номера N» обычным JSON и потоком SSE.
  // Клиент больше не опрашивает всё состояние каждые 4–5 секунд: сервер сам
  // сообщает, какие виды данных изменились, а клиент перезагружает только их.
  if(path==='/api/v1/changes/stream'&&req.method==='GET'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    const since=changeSince(requestUrl.searchParams.get('since'));
    let sentSeq=since,closed=false,heartbeat=null,unsubscribe=null;
    const write=chunk=>{if(closed)return;try{res.write(chunk);}catch{/* поток уже закрыт */}};
    const event=(name,data)=>write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    // Догоняем только то, что новее уже отправленного номера: полную историю
    // поток не пересылает, даже если клиент отстал надолго.
    const flush=async()=>{
      if(closed)return;
      let result;
      try{result=await readChanges(pool,{workspaceId:changeWorkspace,since:sentSeq});}
      catch(e){console.error('[changes-api] stream read failed',e?.code||e?.name||'unknown');return;}
      if(closed||!result.changes.length)return;
      sentSeq=result.seq;
      event('changes',{seq:result.seq,changes:result.changes});
    };
    const cleanup=()=>{if(closed)return;closed=true;if(heartbeat)clearInterval(heartbeat);heartbeat=null;if(unsubscribe)unsubscribe();unsubscribe=null;};
    // Заголовки SSE: без ETag и без сжатия, прокси не должен буферизовать.
    res.writeHead(200,{
      'Content-Type':'text/event-stream; charset=utf-8',
      'Cache-Control':'no-cache, no-transform',
      'X-Accel-Buffering':'no',
      'Connection':'keep-alive'
    });
    res.write('retry: 3000\n\n');
    try{
      const initial=await readChanges(pool,{workspaceId:changeWorkspace,since});
      if(!closed){
        if(initial.changes.length){sentSeq=initial.seq;event('changes',{seq:initial.seq,changes:initial.changes});}
        else{sentSeq=Math.max(sentSeq,initial.seq);event('ready',{seq:initial.seq});}
      }
    }catch(e){console.error('[changes-api] stream initial read failed',e?.code||e?.name||'unknown');}
    if(!closed){
      unsubscribe=changeHub.subscribe(()=>flush());
      heartbeat=setInterval(()=>write(': ping\n\n'),20000);
      if(typeof heartbeat.unref==='function')heartbeat.unref();
    }
    req.on('close',cleanup);
    res.on('close',cleanup);
    res.on('error',cleanup);
    return;
  }
  if(path==='/api/v1/changes'&&req.method==='GET'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      return send(res,200,await readChanges(pool,{workspaceId:changeWorkspace,since:requestUrl.searchParams.get('since')}));
    }catch(e){
      console.error('[changes-api] read failed',e?.code||e?.name||'unknown');
      return send(res,500,{error:'server-error'});
    }
  }
  // v2 tree: reads (Task 18) and shift metadata/membership commands (Task 19).
  // Everything else under `/api/v2` is answered by the router itself (stable
  // 404/405/426) and never falls through to the v1 routes below.
  if(path.startsWith('/api/v2')){
    await handleV2Request({
      pool, req, res, url:requestUrl, method:req.method,
      authenticate:verifyRequestUser, send, readBody:readJson,
      workspaceId:process.env.WORKSPACE_ID||'main_workspace'
    });
    return;
  }
  if(path==='/api/v1/authority'&&['GET','POST'].includes(req.method)){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(req.method==='GET')return send(res,200,await readAuthorityState(pool,uid));
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await switchAuthority(pool,uid,await readJson(req)));
    }catch(e){const status=[400,403,409,413].includes(e.status)?e.status:500;if(status===500){console.error('[authority-api] request failed',e?.code||e?.name||'unknown');void serverError(pool,'authority-api',e,{route:path});}return send(res,status,{error:status===500?'authority-unavailable':e.code||e.message});}
  }
  if(path==='/api/v1/presence'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await touchPresence(pool,uid,await readJson(req)));
    }catch(e){const status=[400,403,409,413].includes(e.status)?e.status:500;return send(res,status,{error:status===500?'presence-unavailable':e.code||e.message});}
  }
  // Локальный вход: пароль и токены проверяются здесь, без Firebase и без
  // заголовков authority. Поэтому маршруты объявлены до single-writer gate:
  // иначе первый вход после переключения был бы заблокирован.
  if(path==='/api/v1/auth/register'&&req.method==='POST'){
    if(!jsonBody(req))return send(res,415,{error:'unsupported-media-type'});
    try{
      const body=await readJson(req);
      const registered=await registerWithPassword(pool,body);
      if(hasTokens(registered))return send(res,201,registered);
      // Store может вернуть только профиль: тогда сразу выдаём сессию тем же
      // паролем. Если учётная запись ждёт подтверждения, это не ошибка.
      try{
        const session=await loginWithPassword(pool,textValue(body?.email),textValue(body?.password),deviceInfoFrom(req,body));
        return send(res,201,{...bodyObject(registered),...bodyObject(session)});
      }catch(error){
        if(error?.status===403||error?.code==='account-disabled'||error?.code==='pending-approval')return send(res,201,registered);
        throw error;
      }
    }catch(error){return authFailure(res,error,'register');}
  }
  if(path==='/api/v1/auth/login'&&req.method==='POST'){
    if(!jsonBody(req))return send(res,415,{error:'unsupported-media-type'});
    try{
      const body=await readJson(req);
      return send(res,200,await loginWithPassword(pool,textValue(body?.email),textValue(body?.password),deviceInfoFrom(req,body)));
    }catch(error){return authFailure(res,error,'login');}
  }
  if(path==='/api/v1/auth/refresh'&&req.method==='POST'){
    if(!jsonBody(req))return send(res,415,{error:'unsupported-media-type'});
    try{
      const body=await readJson(req);
      return send(res,200,await refreshSession(pool,textValue(body?.refreshToken),deviceInfoFrom(req,body)));
    }catch(error){return authFailure(res,error,'refresh');}
  }
  if(path==='/api/v1/auth/logout'&&req.method==='POST'){
    if(!jsonBody(req))return send(res,415,{error:'unsupported-media-type'});
    try{
      const body=await readJson(req);
      await logoutSession(pool,textValue(body?.refreshToken));
      return send(res,200,{ok:true});
    }catch(error){return authFailure(res,error,'logout');}
  }
  if(path==='/api/v1/auth/forgot'&&req.method==='POST'){
    if(!jsonBody(req))return send(res,415,{error:'unsupported-media-type'});
    let body;
    try{body=await readJson(req);}
    catch(error){return send(res,error?.status===413?413:400,{error:error?.status===413?'body-too-large':'invalid-json'});}
    try{await issuePasswordReset(pool,textValue(body?.email));}
    catch(error){console.error('[auth-api] forgot failed',error?.code||error?.name||'unknown');}
    // Ответ одинаков для известной и неизвестной почты: иначе маршрут стал бы
    // проверкой существования учётной записи. Токен клиенту не возвращается.
    return send(res,200,{ok:true,message:RESET_REQUEST_MESSAGE});
  }
  if(path==='/api/v1/auth/reset'&&req.method==='POST'){
    if(!jsonBody(req))return send(res,415,{error:'unsupported-media-type'});
    try{
      const body=await readJson(req);
      await consumePasswordReset(pool,textValue(body?.token),textValue(body?.newPassword));
      return send(res,200,{ok:true});
    }catch(error){return authFailure(res,error,'reset');}
  }
  if(path==='/api/v1/auth/sessions'&&req.method==='GET'){
    try{
      const auth=await verifyAccessToken(req);
      if(!auth)return send(res,401,{error:'unauthorized'});
      return send(res,200,await listSessions(pool,auth.uid));
    }catch(error){return authFailure(res,error,'sessions');}
  }
  if(path==='/api/v1/auth/sessions'&&req.method==='DELETE'){
    try{
      const auth=await verifyAccessToken(req);
      if(!auth)return send(res,401,{error:'unauthorized'});
      // Только свои сессии: uid из тела запроса не читается.
      const result=await revokeAllSessions(pool,auth.uid);
      return send(res,200,{ok:true,...(Number.isSafeInteger(result?.revoked)?{revoked:result.revoked}:{})});
    }catch(error){return authFailure(res,error,'revoke-all');}
  }
  const ownSessionPath=/^\/api\/v1\/auth\/sessions\/([^/]{1,128})$/.exec(path);
  if(ownSessionPath&&req.method==='DELETE'){
    try{
      const auth=await verifyAccessToken(req);
      if(!auth)return send(res,401,{error:'unauthorized'});
      let id;
      try{id=decodeURIComponent(ownSessionPath[1]);}
      catch{return send(res,400,{error:'invalid-session-id'});}
      await revokeSession(pool,auth.uid,id);
      return send(res,200,{ok:true});
    }catch(error){return authFailure(res,error,'revoke-session');}
  }
  // Single-writer gate. Reads stay open; every authenticated application write
  // is refused unless this server is the declared authority at the current
  // generation. A phone that lags behind cannot write after a switch.
  if(req.method==='POST'&&path.startsWith('/api/v1/')&&path!=='/api/v1/authority'&&path!=='/api/v1/presence'&&path!=='/api/v1/registration'&&path!=='/api/v1/replica/apply'){
    try{await assertWriteAuthority(pool,req);}
    catch(e){const status=[400,403,409].includes(e.status)?e.status:503;return send(res,status,{error:e.code||e.message});}
  }
  if(path==='/api/v1/admin/server'&&['GET','POST'].includes(req.method)){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(req.method==='GET')return send(res,200,await readServerControl(pool,uid));
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await submitServerCommand(pool,uid,await readJson(req)));
    }catch(e){const status=[400,403,409,413].includes(e.status)?e.status:500;return send(res,status,{error:status===500?'server-control-unavailable':e.code||e.message});}
  }
  if(path==='/api/v1/notifications'&&['GET','POST'].includes(req.method)){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{if(req.method==='GET')return send(res,200,await readNotifications(pool,uid));
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await submitNotificationTest(pool,uid,await readJson(req)));
    }catch(e){const status=[400,403,409,413].includes(e.status)?e.status:500;return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if(path==='/api/v1/backups'&&['GET','POST'].includes(req.method)){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(req.method==='GET')return send(res,200,await readBackups(pool,uid,requestUrl.searchParams.get('id')));
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await submitBackup(pool,uid,await readJson(req)));
    }catch(e){const status=[400,403,409,413].includes(e.status)?e.status:500;if(status===500){console.error('[backup-api] request failed',e?.code||e?.name||'unknown');void serverError(pool,'backup-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if(path==='/api/v1/auxiliary'&&['GET','POST'].includes(req.method)){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(req.method==='GET'){
        // Журнал одинаков для всех ролей, а плагины и патчи зависят от роли.
        // Поэтому тяжёлый журнал собирается один раз на версию данных, а ответ
        // роли склеивается из готовых частей без повторной сериализации.
        const version=await dataVersion(pool);
        if(version===null)return send(res,200,await readAuxiliary(pool,uid));
        const actor=await readActor(pool,uid);
        return sendVersioned(req,res,{scope:'auxiliary:'+actor.role,version,build:async()=>{
          const snapshot=await sharedValue('auxiliary',version,()=>loadAuxiliarySnapshot(pool));
          return auxiliaryText(snapshot,actor);
        }});
      }
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await submitAuxiliary(pool,uid,await readJson(req,8000000)));
    }catch(e){const status=[400,403,409,413].includes(e.status)?e.status:500;if(status===500){console.error('[auxiliary-api] request failed',e?.code||e?.name||'unknown');void serverError(pool,'auxiliary-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if(path==='/api/v1/report/operations'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await submitReport(pool,uid,await readJson(req)));
    }catch(e){const status=[400,403,409,413].includes(e.status)?e.status:500;if(status===500){console.error('[report-api] request failed',e?.code||e?.name||'unknown');void serverError(pool,'report-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if(path==='/api/v1/settings'&&['GET','POST'].includes(req.method)){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(req.method==='GET')return send(res,200,await readSettings(pool,uid));
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await submitSettings(pool,uid,await readJson(req)));
    }catch(e){const status=[400,403,409,413].includes(e.status)?e.status:500;if(status===500){console.error('[settings-api] request failed',e?.code||e?.name||'unknown');void serverError(pool,'settings-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  // Жалобы об ошибке (кнопка 🐞, договор docs/bug-report-20261201.md §5).
  // POST идёт через общий шлюз записи выше, как остальные /api/v1/*: жалоба
  // приходит с телефона и не должна обходить правило одного писателя.
  if(path==='/api/v1/bugs'&&['GET','POST'].includes(req.method)){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(req.method==='GET')return send(res,200,await readBugReports(pool,uid,Object.fromEntries(requestUrl.searchParams)));
      if(!jsonBody(req))return send(res,415,{error:'unsupported-media-type'});
      // Тело целиком не больше 32 КБ (договор §3), включая поля, которые
      // сервер потом отбросит. readJson рвёт связь выше 40 КБ, поэтому предел
      // договора проверяется отдельно и отвечает обычной ошибкой 413.
      const body=checkBugBody(await readJson(req,40000));
      return send(res,200,await submitBugReport(pool,uid,body));
    }catch(e){const status=[400,403,409,413,429,503].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] submit failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':status===413?'invalid-bug-report':e.code||e.message});}
  }
  if(path==='/api/v1/bugs/operations'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(!jsonBody(req))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await bugOperation(pool,uid,await readJson(req)));
    }catch(e){const status=[400,403,409,413,429,503].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] operation failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  // Массовое решение владельца (Task 7): один id на весь набор, результат по
  // каждой жалобе. Каждый элемент идёт тем же bugOperation, поэтому частичный
  // отказ не отменяет успешные, а повтор id не запускает действия заново.
  if(path==='/api/v1/bugs/bulk'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(!jsonBody(req))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await bulkBugOperation(pool,uid,await readJson(req)));
    }catch(e){const status=[400,403,409,413,429,503].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] bulk failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  // Карантин шума (Task 5): отдельная выдача отложенных пустых/служебных
  // сообщений. Только администратор — проверка в самом readBugQuarantine.
  if(path==='/api/v1/bugs/quarantine'&&req.method==='GET'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{return send(res,200,await readBugQuarantine(pool,uid,Object.fromEntries(requestUrl.searchParams)));}
    catch(e){const status=[400,403,409,413,429].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] quarantine failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  // Лента событий по жалобам и по всей папке («Ход работы»). Только
  // администратор — это проверяет сам readBugEvents, чтобы правило не
  // разъехалось между маршрутом и модулем.
  if(path==='/api/v1/bugs/events'&&req.method==='GET'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{return send(res,200,await readBugEvents(pool,uid,Object.fromEntries(requestUrl.searchParams)));}
    catch(e){const status=[400,403,409,413,429].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] events failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  // Лента итераций пачечной обработки (план 2026-12-02, задача 3): что
  // склеилось в задачу, сколько их и на каком шаге каждая итерация. Только
  // администратор — это проверяет сам readBatches.
  if(path==='/api/v1/bugs/batches'&&req.method==='GET'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{return send(res,200,await readBatches(pool,uid,Object.fromEntries(requestUrl.searchParams)));}
    catch(e){const status=[400,403,409,413,429].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] batches failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  // План на будущее (договор §9): один растущий список пунктов пожеланий.
  // Только администратор — это проверяет сам readPlan, чтобы правило не
  // разъехалось между маршрутом и модулем.
  if(path==='/api/v1/bugs/plan'&&req.method==='GET'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{return send(res,200,await readPlan(pool,uid));}
    catch(e){const status=[400,403,409,413,429].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] plan failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  // Единая пауза службы жалоб (Task 4 плана 2026-12-04). Пока она включена,
  // новые жалобы не принимаются (POST /api/v1/bugs отвечает 503
  // bug-service-paused), а службы разбора/работы/пачек/плана не начинают новую
  // работу; текущая задача доводится и интегрируется. Читает и переключает
  // только владелец — проверка в самом хранилище, как у списка и плана.
  if(path==='/api/v1/bugs/service'&&req.method==='GET'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{return send(res,200,await readBugService(pool,uid));}
    catch(e){const status=[400,403,409,413,429].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] service state failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  // Причина паузы необязательна: тело может быть пустым или {} — пауза важнее
  // заметки, и её отсутствие не должно мешать остановить службу.
  if(path==='/api/v1/bugs/service/pause'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      const body=await readJson(req).catch(()=>null);
      const note=body&&typeof body.note==='string'?body.note:null;
      return send(res,200,await setBugServicePause(pool,uid,{paused:true,note}));
    }catch(e){const status=[400,403,409,413,429,503].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] pause failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if(path==='/api/v1/bugs/service/play'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{return send(res,200,await setBugServicePause(pool,uid,{paused:false}));}
    catch(e){const status=[400,403,409,413,429,503].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] play failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  // Режим службы жалоб «Жалобы 2.0 / 1.0» и его настройки (05.12.2026).
  // Переключение — настройка в базе, поэтому откат на прежнюю схему не требует
  // выпуска. Тело: {mode:'2.0'|'1.0', agentCap?, autoStart?} — не переданное
  // поле сохраняет прежнее значение.
  if(path==='/api/v1/bugs/service/mode'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      const body=await readJson(req).catch(()=>null);
      const mode=body&&typeof body.mode==='string'?body.mode:undefined;
      const agentCap=body&&body.agentCap!==undefined?body.agentCap:undefined;
      const autoStart=body&&body.autoStart!==undefined?body.autoStart:undefined;
      // Предварительный разбор (миграция 061): галочка «выключен» в настройках.
      const autoAnalysis=body&&body.autoAnalysis!==undefined?body.autoAnalysis:undefined;
      // Постоянная настройка «выпускать тестовую версию сразу» (жалоба №75).
      const autoRelease=body&&body.autoRelease!==undefined?body.autoRelease:undefined;
      return send(res,200,await setBugServiceMode(pool,uid,{mode,agentCap,autoStart,autoAnalysis,autoRelease}));
    }catch(e){const status=[400,403,409,413,429,503].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] mode failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  // Ручной запуск пачки готовых жалоб одной сессией (решение владельца
  // 04.12.2026). Кнопка пишет заявку в bug_runs, сессию поднимает служба на
  // хосте. Читает и создаёт заявку только владелец — проверка в bug-runs.mjs.
  if(path==='/api/v1/bugs/run'&&req.method==='GET'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{return send(res,200,await readBugRun(pool,uid));}
    catch(e){const status=[400,403,409,413,429,503].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] run state failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if(path==='/api/v1/bugs/run'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      // Тело не читаем: выпуск берётся из настройки службы (жалоба №75).
      return send(res,200,await requestBugRun(pool,uid));
    }catch(e){const status=[400,403,409,413,429,503].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] run request failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  // Снять заявку можно только до старта сессии: идущую работу останавливает
  // пауза службы, а не удаление заявки.
  if(path==='/api/v1/bugs/run/cancel'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{return send(res,200,await cancelBugRun(pool,uid));}
    catch(e){const status=[400,403,409,413,429,503].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] run cancel failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  // Откат тестовой версии без нейросети (жалоба №50, 04.12.2026). Заявку
  // выполняет служба на хосте по таймеру пачек: сервер в контейнере до
  // git-копии канала не достаёт.
  if(path==='/api/v1/bugs/releases/rollback'&&req.method==='GET'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{return send(res,200,await readReleaseRollback(pool,uid));}
    catch(e){const status=[400,403,409,413,429,503].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] rollback state failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if(path==='/api/v1/bugs/releases/rollback'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      const body=await readJson(req).catch(()=>null);
      return send(res,200,await requestReleaseRollback(pool,uid,body));
    }catch(e){const status=[400,403,409,413,429,503].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] rollback request failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if(path==='/api/v1/bugs/releases/rollback/cancel'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{return send(res,200,await cancelReleaseRollback(pool,uid));}
    catch(e){const status=[400,403,409,413,429,503].includes(e.status)?e.status:500;if(status===500){console.error('[bug-api] rollback cancel failed',e?.code||e?.name||'unknown');void serverError(pool,'bug-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  // Общий чат бригады (спецификация 2026-12-02). Чтение — право tab_chat,
  // отправка — chat_write; проверяет само хранилище, чтобы правило не
  // разъехалось между маршрутом и модулем.
  if(path==='/api/v1/chat'&&req.method==='GET'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      // Без параметра `limit` в запросе Number(null) даёт 0 — целое число,
      // которое превращалось в «одно сообщение». Размер страницы передаём
      // только когда он действительно положительный.
      const raw=Number(requestUrl.searchParams.get('limit'));
      const data=await readChat(pool,uid,{after:requestUrl.searchParams.get('after'),limit:Number.isInteger(raw)&&raw>0?raw:undefined});
      // Публичный ключ VAPID нужен клиенту для подписки на push. Нет ключей —
      // null: чат работает, кнопка уведомлений покажет «не настроено».
      // pushDead — «твоя подписка отвергнута push-сервисом»: клиент сам
      // пересоздаст её, иначе уведомления не придут никогда.
      return send(res,200,{...data,pushPublicKey:pushPublicKey(),pushDead:await pushDeadFor(pool,uid)});
    }catch(e){const status=[400,403,404,409,413,429].includes(e.status)?e.status:500;if(status===500){console.error('[chat-api] read failed',e?.code||e?.name||'unknown');void serverError(pool,'chat-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if(path==='/api/v1/chat/messages'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(!jsonBody(req))return send(res,415,{error:'unsupported-media-type'});
      const message=await postChat(pool,uid,await readJson(req));
      // Уведомление не задерживает ответ на отправку: рассылка идёт фоном, а
      // её ошибки уже обработаны внутри deliverChatPush.
      deliverChatPush(pool,message).catch(()=>{});
      return send(res,200,{outcome:'confirmed',message});
    }catch(e){const status=[400,403,404,409,413,429].includes(e.status)?e.status:500;if(status===500){console.error('[chat-api] send failed',e?.code||e?.name||'unknown');void serverError(pool,'chat-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if(path==='/api/v1/chat/messages/delete'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(!jsonBody(req))return send(res,415,{error:'unsupported-media-type'});
      const body=await readJson(req);
      const result=await deleteChat(pool,uid,body?.id);
      // Файл убирается с диска, только когда на него больше никто не ссылается:
      // это уже посчитал deleteChat.
      for(const sha256 of result.files)await removeChatFile(sha256);
      return send(res,200,{outcome:'confirmed',deleted:true});
    }catch(e){const status=[400,403,404,409,413,429].includes(e.status)?e.status:500;if(status===500){console.error('[chat-api] delete failed',e?.code||e?.name||'unknown');void serverError(pool,'chat-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if(path==='/api/v1/chat/read'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(!jsonBody(req))return send(res,415,{error:'unsupported-media-type'});
      const body=await readJson(req);
      return send(res,200,{outcome:'confirmed',...await markChatRead(pool,uid,body?.at)});
    }catch(e){const status=[400,403,404,409,413,429].includes(e.status)?e.status:500;if(status===500){console.error('[chat-api] read mark failed',e?.code||e?.name||'unknown');void serverError(pool,'chat-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  // Загрузка файла: тело — сырые байты, имя/тип/размер в заголовках. Имя
  // приходит в percent-encoding (в заголовке допустима только latin-1).
  if(path==='/api/v1/chat/files'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase()!=='application/octet-stream')return send(res,415,{error:'unsupported-media-type'});
      let name=String(req.headers['x-chat-file-name']||'');
      try{name=decodeURIComponent(name);}catch{/* оставляем как есть, проверит normalizeChatFile */}
      // Проверяем заголовки до чтения тела: неверный запрос не должен
      // заставить сервер принять 50 МБ в никуда.
      const declared=normalizeChatFile({id:String(req.headers['x-chat-file-id']||''),name,mime:String(req.headers['x-chat-file-mime']||''),bytes:Number(req.headers['x-chat-file-bytes'])});
      // Право записи — до чтения тела: отказ не должен оставлять файл на диске.
      await assertChatWrite(pool,uid);
      const saved=await writeChatFile(req,{bytes:declared.bytes});
      let file;
      try{
        file=await registerChatFile(pool,uid,{...declared,sha256:saved.sha256});
      }catch(error){
        // Регистрация не удалась (конфликт id): файл уже на диске, но на него
        // никто не ссылается — убираем, иначе он останется мусором навсегда.
        if(await chatFileUnused(pool,saved.sha256).catch(()=>false))await removeChatFile(saved.sha256);
        throw error;
      }
      return send(res,200,file);
    }catch(e){
      if(['ERR_STREAM_PREMATURE_CLOSE','ECONNRESET','ERR_STREAM_DESTROYED'].includes(e?.code))return send(res,400,{error:'incomplete-upload'});
      // 503 — хранилище файлов недоступно на запись (жалоба №98). Человек
      // должен увидеть «сообщите администратору», а не безликий server-error.
      const status=[400,403,404,409,413,429,503].includes(e.status)?e.status:500;
      if(status>=500){console.error('[chat-api] upload failed',e?.code||e?.name||'unknown');void serverError(pool,'chat-api',e,{route:path});}
      return send(res,status,{error:status===500?'server-error':e.code||e.message});
    }
  }
  // Файл отдаётся потоком, без чтения в память. inline — чтобы фото
  // открывалось в браузере, ?download=1 — чтобы сохранить документ.
  if(path.startsWith('/api/v1/chat/files/')&&req.method==='GET'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      let id='';
      try{id=decodeURIComponent(path.slice('/api/v1/chat/files/'.length));}catch{return send(res,400,{error:'invalid-chat-file'});}
      const meta=await readChatFile(pool,uid,id);
      const file=await openChatFile(meta.sha256);
      if(!file)return send(res,404,{error:'chat-file-not-found'});
      const disposition=requestUrl.searchParams.get('download')==='1'?'attachment':'inline';
      res.writeHead(200,{
        'Content-Type':meta.mime,
        'Content-Length':file.size,
        // Содержимое пришло от пользователя: браузер не должен угадывать тип
        // по байтам и превращать файл в страницу.
        'X-Content-Type-Options':'nosniff',
        // Содержимое адресуется sha256 и не меняется: кэш безопасен.
        'Cache-Control':'private, max-age=86400',
        'Content-Disposition':disposition+"; filename*=UTF-8''"+encodeURIComponent(meta.name),
      });
      file.stream.on('error',error=>{
        // Чтение упало уже после заголовков ответа: без обработчика это
        // необработанная ошибка процесса. Обрываем ответ, клиент повторит.
        console.error('[chat-api] file stream failed',error?.code||error?.name||'unknown');
        res.destroy();
      });
      file.stream.pipe(res);
      return;
    }catch(e){const status=[400,403,404,409,413,429].includes(e.status)?e.status:500;if(status===500){console.error('[chat-api] download failed',e?.code||e?.name||'unknown');void serverError(pool,'chat-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if(path==='/api/v1/chat/push'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(!jsonBody(req))return send(res,415,{error:'unsupported-media-type'});
      // Без VAPID-ключей чат работает, а уведомления честно выключены.
      if(!pushConfigured())return send(res,503,{error:'push-disabled'});
      const body=await readJson(req);
      if(body?.type==='subscribe')return send(res,200,{outcome:'confirmed',...await subscribePush(pool,uid,body.subscription)});
      if(body?.type==='unsubscribe')return send(res,200,{outcome:'confirmed',...await unsubscribePush(pool,uid,body.endpoint)});
      if(body?.type==='test')return send(res,200,{outcome:'confirmed',...await sendTestPush(pool,uid)});
      return send(res,400,{error:'invalid-chat-push'});
    }catch(e){const status=[400,403,404,409,413,429].includes(e.status)?e.status:500;if(status===500){console.error('[chat-api] push failed',e?.code||e?.name||'unknown');void serverError(pool,'chat-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if(path==='/api/v1/games'&&['GET','POST'].includes(req.method)){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(req.method==='GET'){
        // Записи раундов и история одинаковы для всех: сериализуются один раз
        // на версию данных. Свои поправки монет каждый видит только сам.
        const version=await dataVersion(pool);
        if(version===null)return send(res,200,await readGames(pool,uid));
        const actor=await readActor(pool,uid);
        return sendVersioned(req,res,{scope:'games:'+uid,version,build:async()=>{
          const snapshot=await sharedValue('games',version,()=>loadGamesSnapshot(pool));
          return gamesText(snapshot,actor,uid);
        }});
      }
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await submitGame(pool,uid,await readJson(req)));
    }catch(e){const status=[400,403,409,413].includes(e.status)?e.status:500;if(status===500){console.error('[game-api] request failed',e?.code||e?.name||'unknown');void serverError(pool,'game-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if(path==='/api/v1/archive/snapshot'&&req.method==='GET'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{return send(res,200,await readArchiveSnapshot(pool,uid));}
    catch(e){
      const status=[400,403,409].includes(e.status)?e.status:500;
      if(status===500){console.error('[archive-api] request failed',e?.code||e?.name||'unknown');void serverError(pool,'archive-api',e,{route:path});}
      return send(res,status,{error:status===500?'server-error':e.code||e.message});
    }
  }
  if(path==='/api/v1/archive/operations'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await submitArchive(pool,uid,await readJson(req)));
    }catch(e){const status=[400,403,409,413].includes(e.status)?e.status:500;if(status===500){console.error('[archive-api] mutation failed',e?.code||e?.name||'unknown');void serverError(pool,'archive-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if(path==='/api/v1/history'&&['GET','POST'].includes(req.method)){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(req.method==='GET')return send(res,200,await readLineHistory(pool,uid));
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await historyOperation(pool,uid,await readJson(req)));
    }catch(e){
      const status=[400,403,409,413].includes(e.status)?e.status:500;
      if(status===500){console.error('[history-api] request failed',e?.code||e?.name||'unknown');void serverError(pool,'history-api',e,{route:path});}
      return send(res,status,{error:status===500?'server-error':e.code||e.message});
    }
  }
  if(path==='/api/v1/replica/apply'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await appendReplicaBatch(pool,uid,await readJson(req)));
    }catch(e){
      const status=[400,403,409,413].includes(e.status)?e.status:500;
      if(status===500){console.error('[replica-api] apply failed',e?.code||e?.name||'unknown');void serverError(pool,'replica-api',e,{route:path});}
      return send(res,status,{error:status===500?'server-error':e.code||e.message});
    }
  }
  if(path==='/api/v1/replica/journal'&&req.method==='GET'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      return send(res,200,await readReplicaJournal(pool,uid,{
        since:requestUrl.searchParams.get('since')??0,
        limit:requestUrl.searchParams.get('limit')??100
      }));
    }catch(e){
      const status=[400,403,409,413].includes(e.status)?e.status:500;
      if(status===500){console.error('[replica-api] journal failed',e?.code||e?.name||'unknown');void serverError(pool,'replica-api',e,{route:path});}
      return send(res,status,{error:status===500?'server-error':e.code||e.message});
    }
  }
  if(path==='/api/v1/registration'&&req.method==='POST'){
    const identity=await verifyFirebaseIdentity(req);
    if(!identity)return send(res,401,{error:'unauthorized'});
    try{
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await registerPending(pool,identity,await readJson(req)));
    }catch(e){
      const status=[400,403,409,413].includes(e.status)?e.status:500;
      if(status===500){console.error('[registration-api] request failed',e?.code||e?.name||'unknown');void serverError(pool,'registration-api',e,{route:path});}
      return send(res,status,{error:status===500?'server-error':e.code||e.message});
    }
  }
  if(req.method==='GET'&&['/api/v1/session','/api/v1/members','/api/v1/admin/access'].includes(path)||req.method==='POST'&&path==='/api/v1/admin/access'){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(path==='/api/v1/session')return send(res,200,await readSession(pool,uid));
      if(path==='/api/v1/members')return send(res,200,await readMembers(pool,uid));
      if(req.method==='GET')return send(res,200,await readAdministration(pool,uid));
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await identityOperation(pool,uid,await readJson(req)));
    }catch(e){
      const status=[400,403,409,413].includes(e.status)?e.status:500;
      if(status===500){console.error('[identity-api] request failed',e?.code||e?.name||'unknown');void serverError(pool,'identity-api',e,{route:path});}
      return send(res,status,{error:status===500?'server-error':e.code||e.message});
    }
  }
  if(path==='/api/v1/truck-phones'&&['GET','POST'].includes(req.method)){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(req.method==='POST'&&!jsonBody(req))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await truckPhones(pool,uid,req.method==='POST'?await readJson(req,1024):undefined));
    }catch(e){const status=[400,403,409,413].includes(e.status)?e.status:500;return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if((path==='/api/v1/catalog'&&req.method==='GET')||(path==='/api/v1/controls'&&req.method==='POST')){
    const uid=await verifyRequestUser(req);
    if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(req.method==='GET')return send(res,200,await readCatalog(pool,uid));
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await submitControl(pool,uid,await readJson(req)));
    }catch(e){
      const status=[400,403,409,413].includes(e.status)?e.status:500;
      if(status===500){console.error('[control-api] request failed',e?.code||e?.name||'unknown');void serverError(pool,'control-api',e,{route:path});}
      return send(res,status,{error:status===500?'server-error':e.code||e.message});
    }
  }
  if(path==='/api/v1/tabel/presence'&&['GET','POST'].includes(req.method)){
    const uid=await verifyRequestUser(req);if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(req.method==='GET')return send(res,200,await tabelPresence.list(uid,Object.fromEntries(requestUrl.searchParams)));
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await tabelPresence.write(uid,await readJson(req)));
    }catch(e){const status=[400,403,409,413,429].includes(e.status)?e.status:500;if(status===500){console.error('[presence-api] request failed',e?.code||e?.name||'unknown');void serverError(pool,'presence-api',e,{route:path});}return send(res,status,{error:status===500?'server-error':e.code||e.message});}
  }
  if(path==='/api/v1/tabel/records' && ['GET','POST'].includes(req.method)){
    const uid=await verifyRequestUser(req);
    if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      if(req.method==='GET'){
        const query=Object.fromEntries(requestUrl.searchParams);
        return send(res,200,await readTabel(pool,uid,query));
      }
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))
        return send(res,415,{error:'unsupported-media-type'});
      return send(res,200,await commitTabel(pool,uid,await readJson(req,800000)));
    }catch(e){
      const status=[400,403,409,413].includes(e.status)?e.status:500;
      if(status===500){console.error('[tabel-api] request failed',e?.code||e?.name||'unknown');void serverError(pool,'tabel-api',e,{route:path});}
      return send(res,status,{error:status===500?'server-error':e.code||e.message});
    }
  }
  if(path==='/api/v1/shifts/start'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);
    if(!uid)return send(res,401,{error:'unauthorized'});
    if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))
      return send(res,415,{error:'unsupported-media-type'});
    try{return send(res,200,await startShiftOperation(pool,uid,await readJson(req)));}
    catch(e){
      const status=[400,403,409,413].includes(e.status)?e.status:500;
      if(status===500){console.error('[shift-api] start failed',e?.code||e?.name||'unknown');void serverError(pool,'shift-api',e,{route:path});}
      return send(res,status,{error:status===500?'server-error':e.code||e.message});
    }
  }
  if(path==='/api/v1/shifts/close'&&req.method==='POST'){
    const uid=await verifyRequestUser(req);
    if(!uid)return send(res,401,{error:'unauthorized'});
    if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))
      return send(res,415,{error:'unsupported-media-type'});
    try{return send(res,200,await closeShiftOperation(pool,uid,await readJson(req)));}
    catch(e){
      const status=[400,403,409,413].includes(e.status)?e.status:500;
      if(status===500){console.error('[shift-api] close failed',e?.code||e?.name||'unknown');void serverError(pool,'shift-api',e,{route:path});}
      return send(res,status,{error:status===500?'server-error':e.code||e.message});
    }
  }
  if(path==='/api/v1/line/snapshot'&&req.method==='GET'){
    const uid=await verifyRequestUser(req);
    if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      const snapshot=await readLineSnapshot(pool,uid);
      return send(res,200,snapshot);
    }catch(e){
      const status=[403,409].includes(e.status)?e.status:500;
      if(status===500){console.error('[line-api] snapshot failed',e?.code||e?.name||'unknown');void serverError(pool,'line-api',e,{route:path});}
      return send(res,status,{error:status===500?'server-error':e.message});
    }
  }
  if(path==='/api/v1/line/operations'&&req.method==='POST'){
    if(!String(req.headers['content-type']||'').toLowerCase().startsWith('application/json'))
      return send(res,415,{error:'unsupported-media-type'});
    const uid=await verifyRequestUser(req);
    if(!uid)return send(res,401,{error:'unauthorized'});
    try{
      const op=await readJson(req);
      const outcome=await submitLineOperation(pool,uid,op);
      return send(res,200,outcome);
    }catch(e){
      const status=[400,403,409,413].includes(e.status)?e.status:500;
      if(status===500){console.error('[line-api] operation failed',e?.code||e?.name||'unknown');void serverError(pool,'line-api',e,{route:path});}
      return send(res,status,{error:status===500?'server-error':e.code||e.message||'invalid'});
    }
  }
  return send(res,404,{error:'not-found'});
}));
configureHttpServer(server);
const port=Number(process.env.PORT||8080);
server.listen(port,'0.0.0.0',()=>console.info(`Samosval TEST API listening on ${port}`));
let notificationBusy=false;const notificationTimer=setInterval(async()=>{if(notificationBusy)return;notificationBusy=true;try{await deliverNotification(pool);}catch(e){console.error('[notification-worker] failed',e?.code||e?.name||'unknown');}finally{notificationBusy=false;}},2000);
// Уборка вложений, которые загрузили, но так и не отправили (человек закрыл
// приложение). Раз в час, не чаще двухсот файлов за проход. Историю чата это
// не трогает: удаляются только строки без сообщения старше недели.
let chatSweepBusy=false;const chatSweepTimer=setInterval(async()=>{
  if(chatSweepBusy)return;chatSweepBusy=true;
  try{
    for(const row of await staleChatAttachments(pool)){
      const removed=(await pool.query('DELETE FROM chat_attachments WHERE workspace_id=$1 AND attachment_id=$2 AND message_id IS NULL',[process.env.WORKSPACE_ID||'main_workspace',row.attachment_id])).rowCount;
      if(removed&&await chatFileUnused(pool,row.sha256))await removeChatFile(row.sha256);
    }
  }catch(e){console.error('[chat-sweep] failed',e?.code||e?.name||'unknown');}
  finally{chatSweepBusy=false;}
},60*60*1000);
if(typeof chatSweepTimer.unref==='function')chatSweepTimer.unref();
// Доставка уведомлений «нужно выпустить обновление» (задача 2026-12-02,
// часть 3). Раз в 5 секунд, но только когда очередь не пуста: чтение
// `bug_push_outbox` дешёвое, а сам проход берёт не больше двадцати событий.
// Ошибка прохода не останавливает таймер — следующая попытка через 5 секунд.
let bugPushBusy=false;const bugPushTimer=setInterval(async()=>{
  if(bugPushBusy)return;
  bugPushBusy=true;
  try{await deliverBugPush(pool);}
  catch(e){console.error('[bug-push] worker failed',e?.code||e?.name||'unknown');}
  finally{bugPushBusy=false;}
},5000);
if(typeof bugPushTimer.unref==='function')bugPushTimer.unref();
// Необработанные ошибки процесса раньше только попадали в журнал контейнера.
// Теперь они становятся жалобами в админке 🐞 (с дедупликацией и потолком),
// а процесс НЕ завершается: бригада продолжает работать, а сбой виден.
process.on('unhandledRejection',(e)=>{
  console.error('[process] unhandledRejection',e?.code||e?.name||'unknown');
  void serverError(pool,'process',e);
});
process.on('uncaughtException',(e)=>{
  console.error('[process] uncaughtException',e?.code||e?.name||'unknown');
  void serverError(pool,'process',e);
});
let stopping=false;
async function shutdown(){
  if(stopping)return;
  stopping=true;clearInterval(notificationTimer);clearInterval(chatSweepTimer);clearInterval(bugPushTimer);
  changeHub.close();
  server.close();
  try{await pool.end();}finally{process.exit(0);}
}
process.on('SIGTERM',shutdown);
process.on('SIGINT',shutdown);
