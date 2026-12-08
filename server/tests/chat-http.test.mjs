import test from 'node:test';import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';import http from 'node:http';import {once} from 'node:events';
import {createHash} from 'node:crypto';import {mkdtemp,readdir,rm,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {fileURLToPath} from 'node:url';
import pg from 'pg';import {signSession} from '../src/auth-local.mjs';
import {CHAT_MAX_FILE_BYTES} from '../src/chat-rules.mjs';
import {applyMigrationsThrough,hasPrivilegedSetup} from './helpers/isolated-db.mjs';

// Маршруты /api/v1/chat на живом сервере: права, загрузка потоком, отдача
// файла, отправка сообщения с вложением и удаление. Push без VAPID-ключей
// обязан отвечать push-disabled, а не ломать чат.
// Снимок каталога файлов: относительные пути, чтобы увидеть и временный хвост,
// и уже переименованный файл.
async function filesSnapshot(directory){
 const out=[];
 const walk=async(current,prefix)=>{
  let items=[];try{items=await readdir(current,{withFileTypes:true});}catch{return;}
  for(const item of items){
   const rel=prefix?prefix+'/'+item.name:item.name;
   if(item.isDirectory())await walk(join(current,item.name),rel);else out.push(rel);
  }
 };
 await walk(directory,'');
 return out.sort();
}

test('chat HTTP: права, загрузка и отдача файла, сообщение и удаление',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 // Изолированный стенд клонирует цель из шаблона S24: таблицы чата (049)
 // добавляем привилегированным соединением, которое он выдаёт.
 if(hasPrivilegedSetup())await applyMigrationsThrough(50);
 const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
 const secret='7c'.repeat(32),origin='http://127.0.0.1:18098';
 const filesRoot=await mkdtemp(join(tmpdir(),'samosval-chat-http-'));
 const uids={admin:'chat_http_admin',viewer:'chat_http_viewer',master:'chat_http_master',reader:'chat_http_reader'};
 const tokens={};const attachmentId='att_http_1',messageId='msg_http_1';
 let child=null;
 try{
  for(const [key,role] of [['admin','admin'],['viewer','viewer'],['master','master'],['reader','viewer']]){
   const uid=uids[key];
   await pool.query('INSERT INTO app_users(uid,email,display_name,role,status) VALUES($1,$1,$1,$2,\'active\')',[uid,role]);
   await pool.query("INSERT INTO user_sessions(id,uid,token_hash,expires_at) VALUES($1,$1,$1,now()+interval '1 hour')",[uid]);
   tokens[key]=await signSession({uid,sid:uid},{secret,type:'access'});
  }
  // Наблюдателю вкладка запрещена, мастеру разрешены чтение и запись, а
  // «читателю» — только чтение (как у роли viewer в миграции 049).
  for(const [role,action,allowed] of [['viewer','tab_chat',false],['viewer','chat_write',false],['master','tab_chat',true],['master','chat_write',true],['reader','tab_chat',true],['reader','chat_write',false]])
   await pool.query('INSERT INTO role_permissions(role,action,allowed) VALUES($1,$2,$3) ON CONFLICT(role,action) DO UPDATE SET allowed=EXCLUDED.allowed',[role,action,allowed]);

  const serverDirectory=fileURLToPath(new URL('..',import.meta.url));
  const dbUrl=new URL(process.env.TEST_DATABASE_URL);
  const dbEnv={POSTGRES_DB:decodeURIComponent(dbUrl.pathname.slice(1)),POSTGRES_USER:decodeURIComponent(dbUrl.username),POSTGRES_PASSWORD:decodeURIComponent(dbUrl.password),PGHOST:dbUrl.hostname,PGPORT:dbUrl.port||'5432'};
  child=spawn(process.execPath,['src/index.mjs'],{cwd:serverDirectory,env:{...process.env,...dbEnv,AUTH_SESSION_SECRET:secret,FIREBASE_PROJECT_ID:'synthetic-chat-qa',WORKSPACE_ID:'main_workspace',PORT:'18098',ALLOWED_ORIGINS:origin,CHAT_FILES_DIR:filesRoot,
   // Явно пустые ключи: уведомления выключены, чат обязан работать.
   CHAT_VAPID_PUBLIC_KEY:'',CHAT_VAPID_PRIVATE_KEY:'',CHAT_VAPID_KEYS_FILE:''},stdio:'ignore'});
  for(let i=0;i<100;i++){try{await fetch(origin+'/health/live');break;}catch{await new Promise(r=>setTimeout(r,50));}}

  const api=(key,method,path,body,extra={})=>fetch(origin+path,{method,headers:{Origin:origin,...(key?{Authorization:'Bearer '+tokens[key]}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{}),...extra},...(body!==undefined?{body:JSON.stringify(body)}:{})});
  // Загрузка сырым телом: fetch не умеет прогресс и легко упирается в лимиты,
  // поэтому пишем потоком через http.request и слушаем ответ.
  const upload=(key,headers,chunks)=>new Promise((resolve,reject)=>{
   let settled=false,response=null;
   const request=http.request(origin+'/api/v1/chat/files',{method:'POST',headers:{Origin:origin,Authorization:'Bearer '+tokens[key],'Content-Type':'application/octet-stream',...headers}},res=>{
    const parts=[];res.on('data',chunk=>parts.push(chunk));
    res.on('end',()=>{const body=Buffer.concat(parts);response={status:res.statusCode,headers:res.headers,text:body.toString('utf8')};settled=true;resolve(response);});
   });
   request.on('error',error=>{if(!settled){settled=true;reject(error);}});
   (async()=>{
    for(const chunk of chunks){
     if(settled)break;
     try{if(!request.write(chunk))await once(request,'drain');}catch{if(settled)break;throw new Error('write failed');}
    }
    if(!settled)request.end();
   })().catch(error=>{if(!settled){settled=true;reject(error);}});
  });

  // 1. Без токена — 401, без права tab_chat — 403.
  assert.equal((await api(null,'GET','/api/v1/chat')).status,401);
  assert.equal((await api('viewer','GET','/api/v1/chat')).status,403);
  const read=await api('master','GET','/api/v1/chat?limit=5');
  assert.equal(read.status,200);
  const readBody=await read.json();
  assert.equal(readBody.format,'samosval-chat');
  assert.equal(readBody.workspaceId,'main_workspace');
  assert.equal(readBody.pushPublicKey,null);

  // 2. Загрузка файла: имя в percent-encoding, ответ — метаданные и sha256.
  const data=Buffer.from('фото самосвала '.repeat(64));
  const sha256=createHash('sha256').update(data).digest('hex');
  const uploaded=await upload('master',{'X-Chat-File-Id':attachmentId,'X-Chat-File-Name':encodeURIComponent('фото.png'),'X-Chat-File-Mime':'image/png','X-Chat-File-Bytes':String(data.length)},[data]);
  assert.equal(uploaded.status,200,uploaded.text);
  const file=JSON.parse(uploaded.text);
  assert.deepEqual(file,{id:attachmentId,name:'фото.png',mime:'image/png',bytes:data.length,sha256});

  // 3. Отдача файла теми же байтами; inline по умолчанию.
  const downloaded=await api('master','GET','/api/v1/chat/files/'+attachmentId);
  assert.equal(downloaded.status,200);
  assert.equal(downloaded.headers.get('content-type'),'image/png');
  assert.match(downloaded.headers.get('content-disposition'),/^inline;/);
  // Тип не угадывается браузером: содержимое пришло от пользователя.
  assert.equal(downloaded.headers.get('x-content-type-options'),'nosniff');
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()),data);
  const asAttachment=await api('master','GET','/api/v1/chat/files/'+attachmentId+'?download=1');
  assert.match(asAttachment.headers.get('content-disposition'),/^attachment;/);
  // Наблюдатель без tab_chat не читает и файл.
  assert.equal((await api('viewer','GET','/api/v1/chat/files/'+attachmentId)).status,403);

  // 3.1. Конфликт id вложения (тот же id, другое содержимое) — 409, и файл,
  // который уже лёг на диск, не остаётся там навсегда.
  const conflictData=Buffer.from('другое содержимое под тем же id вложения');
  const beforeConflict=await filesSnapshot(filesRoot);
  const conflict=await upload('master',{'X-Chat-File-Id':attachmentId,'X-Chat-File-Name':encodeURIComponent('другое.png'),'X-Chat-File-Mime':'image/png','X-Chat-File-Bytes':String(conflictData.length)},[conflictData]);
  assert.equal(conflict.status,409,conflict.text);
  assert.deepEqual(await filesSnapshot(filesRoot),beforeConflict,'конфликт id не должен оставлять файл на диске');

  // 3.2. Право записи проверяется до чтения тела. Иначе отказ приходил бы уже
  // после того, как байты легли на диск: читатель без chat_write мог бы
  // забивать диск мусором, на который никто не ссылается.
  // Содержимое отличается от уже загруженного: иначе дедупликация по sha256
  // спрятала бы новый файл за существующим.
  const deniedData=Buffer.from('отказ без права записи в чат');
  const beforeUpload=await filesSnapshot(filesRoot);
  const denied=await upload('reader',{'X-Chat-File-Id':'att_http_denied','X-Chat-File-Name':'denied.bin','X-Chat-File-Mime':'application/octet-stream','X-Chat-File-Bytes':String(deniedData.length)},[deniedData]);
  assert.equal(denied.status,403,denied.text);
  assert.deepEqual(await filesSnapshot(filesRoot),beforeUpload,'отказ без права записи не должен оставлять файл на диске');

  // 4. Отправка сообщения с вложением и чтение ленты.
  const sent=await api('master','POST','/api/v1/chat/messages',{id:messageId,text:'  привет  ',attachments:[{id:attachmentId,name:'фото.png',mime:'image/png',bytes:data.length,sha256}]});
  assert.equal(sent.status,200);
  const sentBody=await sent.json();
  assert.equal(sentBody.outcome,'confirmed');
  assert.equal(sentBody.message.id,messageId);
  assert.equal(sentBody.message.body,'привет');
  assert.deepEqual(sentBody.message.attachments,[{id:attachmentId,name:'фото.png',mime:'image/png',bytes:data.length}]);
  const feed=await (await api('master','GET','/api/v1/chat')).json();
  assert.ok(feed.messages.some(item=>item.id===messageId));
  // Без `limit` сервер отдаёт страницу по умолчанию, а не одно сообщение:
  // Number(null) давал 0, и лента показывала только последнюю строку.
  const secondId='msg_http_2';
  assert.equal((await api('master','POST','/api/v1/chat/messages',{id:secondId,text:'второе'})).status,200);
  const both=await (await api('master','GET','/api/v1/chat')).json();
  assert.deepEqual(both.messages.map(item=>item.id).sort(),[messageId,secondId].sort());

  // 5. Отметка прочтения и отказ наблюдателю в записи.
  const marked=await api('master','POST','/api/v1/chat/read',{at:new Date().toISOString()});
  assert.equal(marked.status,200);
  assert.match((await marked.json()).readAt,/^\d{4}-\d{2}-\d{2}T/);
  assert.equal((await api('viewer','POST','/api/v1/chat/messages',{id:'msg_http_denied',text:'нельзя'})).status,403);

  // 6. Лимит 50 МБ: по заголовку и по факту. По заголовку — сразу, тело не
  // читается; по факту — заголовок врёт на байт, поток обрывается на 413.
  const headerOver=await upload('master',{'X-Chat-File-Id':'att_http_big','X-Chat-File-Name':'big.bin','X-Chat-File-Mime':'application/octet-stream','X-Chat-File-Bytes':String(CHAT_MAX_FILE_BYTES+1)},[Buffer.alloc(16)]);
  assert.equal(headerOver.status,413);
  const chunk=Buffer.alloc(1024*1024,1);
  const realOver=await upload('master',{'X-Chat-File-Id':'att_http_big2','X-Chat-File-Name':'big.bin','X-Chat-File-Mime':'application/octet-stream','X-Chat-File-Bytes':String(CHAT_MAX_FILE_BYTES)},(function*(){for(let i=0;i<50;i++)yield chunk;yield Buffer.alloc(1);})());
  assert.equal(realOver.status,413);

  // 7. Push без ключей — 503 push-disabled, чат при этом уже работает.
  const push=await api('master','POST','/api/v1/chat/push',{type:'subscribe',subscription:{endpoint:'https://example.invalid/push',keys:{p256dh:'p',auth:'a'}}});
  assert.equal(push.status,503);
  assert.deepEqual(await push.json(),{error:'push-disabled'});

  // 8. Автор удаляет своё сообщение: файл больше не отдаётся.
  const removed=await api('master','POST','/api/v1/chat/messages/delete',{id:messageId});
  assert.equal(removed.status,200);
  assert.deepEqual(await removed.json(),{outcome:'confirmed',deleted:true});
  assert.equal((await api('master','GET','/api/v1/chat/files/'+attachmentId)).status,404);
  assert.equal((await api('master','GET','/api/v1/chat')).status,200);

  // 9. Хранилище недоступно на запись (жалоба №98: том Docker смонтирован
  // root:root). Человек должен получить 503 с понятным кодом, а не безликий
  // server-error, и файл не должен остаться на диске.
  if(typeof process.getuid!=='function'||process.getuid()!==0){
   const tmpDir=join(filesRoot,'.tmp');
   const beforeDenied=await filesSnapshot(filesRoot);
   await chmod(tmpDir,0o555);
   try{
    const storage=await upload('master',{'X-Chat-File-Id':'att_http_no_store','X-Chat-File-Name':'no-store.bin','X-Chat-File-Mime':'application/octet-stream','X-Chat-File-Bytes':'5'},[Buffer.from('данные')]);
    assert.equal(storage.status,503,storage.text);
    assert.deepEqual(JSON.parse(storage.text),{error:'chat-files-unavailable'});
    assert.deepEqual(await filesSnapshot(filesRoot),beforeDenied,'недоступное хранилище не оставляет файл');
   }finally{
    await chmod(tmpDir,0o755);
   }
  }
 }finally{
  if(child){child.kill();await once(child,'exit');}
  await pool.query('DELETE FROM chat_messages WHERE workspace_id=$1 AND message_id=ANY($2::text[])',['main_workspace',[messageId,'msg_http_2','msg_http_denied']]);
  await pool.query('DELETE FROM chat_attachments WHERE workspace_id=$1 AND attachment_id=ANY($2::text[])',['main_workspace',[attachmentId,'att_http_big','att_http_big2']]);
  await pool.query('DELETE FROM chat_reads WHERE workspace_id=$1 AND uid=ANY($2::text[])',['main_workspace',Object.values(uids)]);
  await pool.query('DELETE FROM app_users WHERE uid=ANY($1::text[])',[Object.values(uids)]);
  await rm(filesRoot,{recursive:true,force:true});
  await pool.end();
 }
});
