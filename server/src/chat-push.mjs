import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {sendNotification} from 'web-push';
import {fail,map} from './tabel-access.mjs';
const WS=process.env.WORKSPACE_ID||'main_workspace';

// Web Push без Firebase (спецификация 2026-12-02): ключи VAPID только из env
// или файла, никаких значений по умолчанию в коде. Нет ключей — чат работает,
// а маршрут уведомлений честно отвечает `push-disabled`.
let cache={signature:null,keys:{publicKey:'',privateKey:''}};

function keySignature(){
  return [process.env.CHAT_VAPID_PUBLIC_KEY||'',process.env.CHAT_VAPID_PRIVATE_KEY||'',process.env.CHAT_VAPID_KEYS_FILE||''].join('|');
}

function vapidKeys(){
  const signature=keySignature();
  if(cache.signature===signature)return cache.keys;
  let keys={publicKey:'',privateKey:''};
  const publicKey=String(process.env.CHAT_VAPID_PUBLIC_KEY||'').trim();
  const privateKey=String(process.env.CHAT_VAPID_PRIVATE_KEY||'').trim();
  if(publicKey&&privateKey)keys={publicKey,privateKey};
  else if(process.env.CHAT_VAPID_KEYS_FILE){
    try{
      const raw=JSON.parse(readFileSync(process.env.CHAT_VAPID_KEYS_FILE,'utf8'));
      keys={publicKey:String(raw?.publicKey||'').trim(),privateKey:String(raw?.privateKey||'').trim()};
    }catch{keys={publicKey:'',privateKey:''};}
  }
  cache={signature,keys};
  return keys;
}

export function pushConfigured(){
  const keys=vapidKeys();
  return !!(keys.publicKey&&keys.privateKey);
}

export function pushPublicKey(){
  const keys=vapidKeys();
  return keys.publicKey||null;
}

const subject=()=>String(process.env.CHAT_VAPID_SUBJECT||'mailto:chat@samosval.local').trim();

// Подписка браузера: endpoint и два ключа шифрования. Всё остальное — ошибка
// клиента, а не повод писать в базу мусор.
function normalizeSubscription(value){
  if(!map(value))throw fail('invalid-chat-push');
  const endpoint=typeof value.endpoint==='string'?value.endpoint.trim():'';
  if(!/^https?:\/\/\S{1,900}$/.test(endpoint))throw fail('invalid-chat-push');
  const keys=map(value.keys)?value.keys:{};
  const p256dh=typeof keys.p256dh==='string'?keys.p256dh.trim():'';
  const auth=typeof keys.auth==='string'?keys.auth.trim():'';
  if(!p256dh||p256dh.length>200||!auth||auth.length>100)throw fail('invalid-chat-push');
  return {endpoint,keys:{p256dh,auth}};
}

async function pushActor(pool,uid){
  const actor=(await pool.query('SELECT uid,role,status,profile FROM app_users WHERE uid=$1',[uid])).rows[0];
  if(!actor||actor.status!=='active'||actor.profile?.deleted)throw fail('forbidden',403);
  if(actor.role!=='admin'&&!(await pool.query('SELECT 1 FROM role_permissions WHERE role=$1 AND action=$2 AND allowed=true',[actor.role,'tab_chat'])).rowCount)throw fail('forbidden',403);
  return actor;
}

export async function subscribePush(pool,uid,subscription){
  const sub=normalizeSubscription(subscription);
  await pushActor(pool,uid);
  // Человек подписался заново — прежние мёртвые подписки больше не нужны.
  await pool.query('DELETE FROM chat_push_subscriptions WHERE workspace_id=$1 AND uid=$2 AND dead_at IS NOT NULL',[WS,uid]);
  const id='sub_'+createHash('sha256').update(sub.endpoint).digest('hex').slice(0,32);
  // Регистрация подписки — заявление «эта подписка жива». Признак dead_at
  // обязан сниматься и у чужой прежней строки с тем же endpoint (вход другим
  // человеком на том же устройстве): иначе pushDead держит телефон в цикле
  // пересоздания, а уведомления так и не приходят (жалоба 1.17.30).
  await pool.query(
    `INSERT INTO chat_push_subscriptions(subscription_id,workspace_id,uid,endpoint,p256dh,auth)
     VALUES($1,$2,$3,$4,$5,$6)
     ON CONFLICT (workspace_id,endpoint) DO UPDATE
       SET uid=EXCLUDED.uid,p256dh=EXCLUDED.p256dh,auth=EXCLUDED.auth,failures=0,dead_at=NULL`,
    [id,WS,uid,sub.endpoint,sub.keys.p256dh,sub.keys.auth]);
  return {ok:true};
}

export async function unsubscribePush(pool,uid,endpoint){
  if(typeof endpoint!=='string'||!endpoint.trim()||endpoint.length>900)throw fail('invalid-chat-push');
  await pushActor(pool,uid);
  await pool.query('DELETE FROM chat_push_subscriptions WHERE workspace_id=$1 AND uid=$2 AND endpoint=$3',[WS,uid,endpoint.trim()]);
  return {ok:true};
}

function subscriptionOf(row){
  return {endpoint:row.endpoint,keys:{p256dh:row.p256dh,auth:row.auth}};
}

const payloadOf=(title,body)=>({title,body:body.length>160?body.slice(0,157)+'…':body,url:'./index-working-test.html#chat',tag:'chat'});

// Рассылка одной пачки подписок. Общий предел 5 секунд: push — не повод
// задерживать ответ на отправку сообщения. Ошибки не пробрасываются, в журнал
// идёт только код (endpoint и ключи — не для логов).
// `send` — точка подмены для тестов: по умолчанию настоящий web-push, а тест
// может изобразить ответ push-сервиса (например, 410 Gone) без сети.
// Экспорт нужен очереди уведомлений о выпуске (server/src/bug-push.mjs): она
// шлёт те же push-сообщения по тем же подпискам, но адресатам-администраторам
// и со своим текстом. Логика доставки, срока жизни и мёртвых подписок должна
// остаться одна, иначе правила разъедутся между чатом и жалобами.
export async function deliver(pool,rows,payload,{send=sendNotification}={}){
  if(!pushConfigured()||!rows.length)return {sent:0,failed:0,removed:0};
  const keys=vapidKeys(),vapidDetails={subject:subject(),publicKey:keys.publicKey,privateKey:keys.privateKey};
  let sent=0,failed=0,removed=0;
  const sendOne=async row=>{
    try{
      await send(subscriptionOf(row),JSON.stringify(payload),{vapidDetails,TTL:3600,timeout:4000});
      sent+=1;
      await pool.query('UPDATE chat_push_subscriptions SET last_ok_at=now(),failures=0 WHERE subscription_id=$1',[row.subscription_id]).catch(()=>{});
    }catch(error){
      const status=error?.statusCode;
      if(status===404||status===410){
        // Браузер отписался или подписка истекла. Строку НЕ удаляем: по ней
        // клиент узнаёт, что его подписка мертва, и пересоздаёт её. Иначе
        // телефон показывает «уведомления включены» и молчит (дефект 1.17.27).
        removed+=1;
        await pool.query('UPDATE chat_push_subscriptions SET dead_at=now(),failures=failures+1 WHERE subscription_id=$1',[row.subscription_id]).catch(()=>{});
      }else{
        failed+=1;
        await pool.query('UPDATE chat_push_subscriptions SET failures=failures+1 WHERE subscription_id=$1',[row.subscription_id]).catch(()=>{});
        // Пять неудач подряд — подписка мертва, не копим её навсегда.
        await pool.query('DELETE FROM chat_push_subscriptions WHERE subscription_id=$1 AND failures>=5',[row.subscription_id]).catch(()=>{});
      }
      // В журнал — только хост push-сервиса и код: сам endpoint и ключи
      // подписки в логи не попадают.
      let host='?';
      try{host=new URL(row.endpoint).host;}catch{}
      console.error('[chat-push] delivery failed',status||error?.code||'unknown',host);
    }
  };
  let timer;
  const timeout=new Promise(resolve=>{timer=setTimeout(resolve,5000);if(typeof timer.unref==='function')timer.unref();});
  try{await Promise.race([Promise.all(rows.map(sendOne)),timeout]);}
  finally{clearTimeout(timer);}
  return {sent,failed,removed};
}

// Есть ли у человека подписка, которую push-сервис отверг. Клиент по этому
// признаку пересоздаёт подписку при открытии чата — без нажатия на 🔔.
export async function pushDeadFor(pool,uid){
  try{
    const result=await pool.query('SELECT 1 FROM chat_push_subscriptions WHERE workspace_id=$1 AND uid=$2 AND dead_at IS NOT NULL LIMIT 1',[WS,uid]);
    return result.rowCount>0;
  }catch{return false;}
}

export async function deliverChatPush(pool,message,options){
  if(!pushConfigured())return {sent:0,failed:0,removed:0};
  try{
    const rows=(await pool.query(
      'SELECT subscription_id,endpoint,p256dh,auth FROM chat_push_subscriptions WHERE workspace_id=$1 AND uid<>$2 AND dead_at IS NULL',
      [WS,message.authorUid])).rows;
    const text=typeof message.body==='string'?message.body.trim():'';
    const body=`${message.authorName||'Чат'}: ${text||'файл'}`;
    return await deliver(pool,rows,payloadOf('Чат',body),options);
  }catch(error){
    console.error('[chat-push] broadcast failed',error?.code||'unknown');
    return {sent:0,failed:0,removed:0};
  }
}

export async function sendTestPush(pool,uid,options){
  if(!pushConfigured())return {sent:0,failed:0,removed:0};
  const rows=(await pool.query(
    'SELECT subscription_id,endpoint,p256dh,auth FROM chat_push_subscriptions WHERE workspace_id=$1 AND uid=$2 AND dead_at IS NULL',
    [WS,uid])).rows;
  const result=await deliver(pool,rows,payloadOf('Чат','Проверка уведомлений'),options);
  // removed важен клиенту: подписка могла умереть (410), и тогда «отправлено»
  // без единой доставки — ложь. Клиент по этому полю включает подписку заново.
  return {sent:result.sent,failed:result.failed,removed:result.removed};
}
