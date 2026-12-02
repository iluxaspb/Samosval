import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {generateVAPIDKeys} from 'web-push';
import {pushConfigured,pushPublicKey,pushDeadFor,subscribePush,deliverChatPush,sendTestPush} from '../src/chat-push.mjs';

// Push без сети: проверяем чтение ключей (env и файл), отказ на неполную
// подписку и то, что недоступный endpoint считается ошибкой доставки, а не
// падением отправки сообщения.
const ENV=['CHAT_VAPID_PUBLIC_KEY','CHAT_VAPID_PRIVATE_KEY','CHAT_VAPID_KEYS_FILE'];
function clearKeys(){for(const key of ENV)delete process.env[key];}
function restore(saved){for(const key of ENV){if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];}}

test('chat-push: без ключей выключен, с ключами работает, ошибки доставки не бросают',async()=>{
 const saved=Object.fromEntries(ENV.map(key=>[key,process.env[key]]));
 const dir=await mkdtemp(join(tmpdir(),'samosval-chat-push-'));
 try{
  clearKeys();
  assert.equal(pushConfigured(),false);
  assert.equal(pushPublicKey(),null);
  // Без ключей пул даже не нужен: рассылка сразу возвращает нули.
  const unused={query:()=>{throw new Error('база не должна запрашиваться');}};
  assert.deepEqual(await deliverChatPush(unused,{authorUid:'a',authorName:'A',body:'текст'}),{sent:0,failed:0,removed:0});
  assert.deepEqual(await sendTestPush(unused,'a'),{sent:0,failed:0,removed:0});

  const keys=generateVAPIDKeys();
  process.env.CHAT_VAPID_PUBLIC_KEY=keys.publicKey;
  process.env.CHAT_VAPID_PRIVATE_KEY=keys.privateKey;
  assert.equal(pushConfigured(),true);
  assert.equal(pushPublicKey(),keys.publicKey);

  // Неполная подписка — отказ до любого обращения к базе.
  await assert.rejects(()=>subscribePush(unused,'a',{endpoint:'https://example.invalid/push',keys:{p256dh:'p'}}),error=>error.code==='invalid-chat-push');
  await assert.rejects(()=>subscribePush(unused,'a',{endpoint:'ftp://example.invalid',keys:{p256dh:'p',auth:'a'}}),error=>error.code==='invalid-chat-push');

  // Недоступный endpoint: одна ошибка доставки, исключения нет.
  const queries=[];
  const pool={async query(sql,params){
    queries.push({sql,params});
    if(sql.startsWith('SELECT subscription_id'))return {rows:[{subscription_id:'sub_1',endpoint:'http://127.0.0.1:1/push',p256dh:'p',auth:'a'}],rowCount:1};
    return {rows:[],rowCount:0};
  }};
  const result=await deliverChatPush(pool,{authorUid:'admin',authorName:'Админ',body:'привет'});
  assert.equal(result.sent,0);
  assert.equal(result.failed,1);
  assert.equal(result.removed,0);
  // Счётчик неудач увеличивается, но подписка с одной ошибкой не удаляется.
  assert.ok(queries.some(item=>/failures=failures\+1/.test(item.sql)));

  // Отвергнутая подписка (410) НЕ удаляется, а помечается dead_at: по этому
  // признаку клиент узнаёт о поломке и пересоздаёт подписку. Дефект 1.17.27 —
  // строка удалялась молча, телефон показывал «включено», уведомлений не было.
  const deadQueries=[];
  const deadPool={async query(sql,params){
    deadQueries.push({sql,params});
    if(sql.startsWith('SELECT subscription_id'))return {rows:[{subscription_id:'sub_dead',endpoint:'https://push.example/dead',p256dh:'p',auth:'a'}],rowCount:1};
    return {rows:[],rowCount:1};
  }};
  const gone=async()=>{const error=Error('gone');error.statusCode=410;throw error;};
  const deadResult=await deliverChatPush(deadPool,{authorUid:'admin',authorName:'Админ',body:'текст'},{send:gone});
  assert.equal(deadResult.removed,1);
  assert.ok(deadQueries.some(item=>/dead_at=now\(\)/.test(item.sql)),'подписка помечается мёртвой');
  assert.ok(!deadQueries.some(item=>/^DELETE FROM chat_push_subscriptions/.test(item.sql)),'строку не удаляем');

  // Клиент узнаёт о мёртвой подписке отдельным признаком.
  const alivePool={async query(sql){
    return {rows:[],rowCount:sql.includes('dead_at IS NOT NULL')?1:0};
  }};
  assert.equal(await pushDeadFor(alivePool,'admin'),true);
  assert.equal(await pushDeadFor({query:async()=>({rows:[],rowCount:0})},'admin'),false);

  // Успешная доставка снимает признак «мертва» только по last_ok_at/failures.
  const okQueries=[];
  const okPool={async query(sql){okQueries.push(sql);
    if(sql.startsWith('SELECT subscription_id'))return {rows:[{subscription_id:'sub_ok',endpoint:'https://push.example/ok',p256dh:'p',auth:'a'}],rowCount:1};
    return {rows:[],rowCount:1};
  }};
  const okResult=await deliverChatPush(okPool,{authorUid:'admin',authorName:'Админ',body:'текст'},{send:async()=>{}});
  assert.equal(okResult.sent,1);
  assert.ok(okQueries.some(sql=>/SET last_ok_at=now\(\),failures=0/.test(sql)));

  // Проверочное уведомление отвечает теми же числами, что и рассылка:
  // клиент по removed понимает, что подписка умерла, и включает её заново.
  const testPool={async query(sql){
    if(sql.startsWith('SELECT subscription_id'))return {rows:[{subscription_id:'sub_2',endpoint:'http://127.0.0.1:1/push',p256dh:'p',auth:'a'}],rowCount:1};
    return {rows:[],rowCount:0};
  }};
  const testResult=await sendTestPush(testPool,'admin');
  assert.equal(testResult.sent,0);
  assert.equal(testResult.failed,1);
  assert.equal(testResult.removed,0);

  // Ключи из файла: env пуст, файл задан — push снова настроен.
  clearKeys();
  const file=join(dir,'vapid.json');
  await writeFile(file,JSON.stringify({publicKey:keys.publicKey,privateKey:keys.privateKey}));
  process.env.CHAT_VAPID_KEYS_FILE=file;
  assert.equal(pushConfigured(),true);
  assert.equal(pushPublicKey(),keys.publicKey);
 }finally{
  restore(saved);
  await rm(dir,{recursive:true,force:true});
 }
});

// Жалоба владельца 1.17.30: «включил один раз — уведомления сами отключились».
// Повторная регистрация подписки — заявление «она жива». Прежний признак
// dead_at (остался от прошлой поломки или от другого человека на том же
// устройстве) обязан сниматься, иначе клиент видит pushDead и бесконечно
// пересоздаёт подписку, а уведомления не приходят.
test('chat-push: повторная регистрация подписки снимает признак dead_at',async()=>{
  const queries=[];
  const pool={async query(sql,params){
    queries.push({sql,params});
    if(sql.startsWith('SELECT uid,role'))return {rows:[{uid:'admin',role:'admin',status:'active',profile:{}}],rowCount:1};
    return {rows:[],rowCount:1};
  }};
  await subscribePush(pool,'admin',{endpoint:'https://push.example/alive',keys:{p256dh:'p256',auth:'auth'}});
  const upsert=queries.find(item=>/^INSERT INTO chat_push_subscriptions/.test(item.sql));
  assert.ok(upsert,'подписка сохраняется');
  assert.match(upsert.sql,/dead_at=NULL/,'повторная регистрация снимает признак «мертва»');
});
