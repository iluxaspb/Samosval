import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import pg from 'pg';
import {readChat,postChat,deleteChat,markChatRead,staleChatAttachments} from '../src/chat-store.mjs';
import {applyMigrationsThrough,hasPrivilegedSetup} from './helpers/isolated-db.mjs';
// Хранилище общего чата на живой базе: отправка, идемпотентный повтор,
// непрочитанное, права и удаление вместе с вложениями.
const rid=prefix=>prefix+'_'+randomUUID().replaceAll('-','');
const ws=process.env.WORKSPACE_ID||'main_workspace';

test('chat-store: отправка, повтор без дубля, непрочитанное, права и удаление',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 // На изолированном стенде цель клонируется из шаблона S24, а таблицы чата
 // появляются только в 049: доводим схему привилегированным соединением,
 // которое выдаёт стенд (локально с готовой базой шаг пропускается).
 if(hasPrivilegedSetup())await applyMigrationsThrough(50);
 const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL});
 const adminUid=rid('chat_admin'),viewerUid=rid('chat_viewer');
 const adminName='Админ Чата',viewerName='Наблюдатель Чата';
 const messageId=rid('msg'),attachmentId=rid('cf'),sha='b'.repeat(64),microId=rid('msg_micro');
 // Строки уборки объявлены до try: их удаляет finally, а область видимости
 // const внутри try до finally не доходит.
 const orphanId=rid('cf_orphan'),freshId=rid('cf_fresh');
 const cursorA=rid('msg_cursor_a'),cursorB=rid('msg_cursor_b');
 try{
  await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,'admin','active')",[adminUid,adminUid+'@test.local',adminName]);
  await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,'viewer','active')",[viewerUid,viewerUid+'@test.local',viewerName]);
  // Права задаём явно: миграция 049 включает их по умолчанию, но тест не
  // должен зависеть от того, что админ успел выключить в живой базе.
  for(const [role,action,allowed] of [['admin','tab_chat',true],['admin','chat_write',true],['viewer','tab_chat',true],['viewer','chat_write',false]])
   await pool.query('INSERT INTO role_permissions(role,action,allowed) VALUES($1,$2,$3) ON CONFLICT(role,action) DO UPDATE SET allowed=EXCLUDED.allowed',[role,action,allowed]);

  // 1. Отправка: автор и снимок имени берутся из профиля, а не из тела запроса.
  const sent=await postChat(pool,adminUid,{id:messageId,text:'  привет бригаде  ',authorName:'подмена'});
  assert.equal(sent.id,messageId);
  assert.equal(sent.authorUid,adminUid);
  assert.equal(sent.authorName,adminName);
  assert.equal(sent.body,'привет бригаде');
  assert.equal(sent.attachments.length,0);

  // 2. Повтор того же id (двойное нажатие) возвращает то же сообщение и не
  // создаёт вторую строку.
  const again=await postChat(pool,adminUid,{id:messageId,text:'привет бригаде'});
  assert.equal(again.id,messageId);
  assert.equal(Number((await pool.query('SELECT count(*) AS n FROM chat_messages WHERE workspace_id=$1 AND message_id=$2',[ws,messageId])).rows[0].n),1);

  // 3. Вложение: строка файла приходит из загрузки (message_id NULL), отправка
  // сообщения привязывает её.
  await pool.query('INSERT INTO chat_attachments(workspace_id,attachment_id,name,mime,bytes,sha256) VALUES($1,$2,$3,$4,$5,$6)',
   [ws,attachmentId,'ТТН.pdf','application/pdf',1024,sha]);
  const withFile=await postChat(pool,adminUid,{id:rid('msg'),text:'документ',attachments:[{id:attachmentId,name:'ТТН.pdf',mime:'application/pdf',bytes:1024,sha256:sha}]});
  assert.deepEqual(withFile.attachments,[{id:attachmentId,name:'ТТН.pdf',mime:'application/pdf',bytes:1024}]);

  // 4. Наблюдатель читает ленту и видит непрочитанное.
  const viewerView=await readChat(pool,viewerUid);
  assert.equal(viewerView.format,'samosval-chat');
  assert.equal(viewerView.workspaceId,ws);
  assert.ok(viewerView.messages.some(item=>item.id===messageId));
  assert.ok(viewerView.unread>=1);
  assert.equal(viewerView.latest,withFile.id);

  // 5. Отметка прочтения обнуляет непрочитанное.
  const marked=await markChatRead(pool,viewerUid,new Date().toISOString());
  assert.match(marked.readAt,/^\d{4}-\d{2}-\d{2}T/);
  assert.equal((await readChat(pool,viewerUid)).unread,0);

  // 5.1. Последнее прочитанное сообщение не остаётся «непрочитанным».
  // created_at в базе хранится с микросекундами, а клиент присылает время
  // последнего сообщения из ISO-строки, где точность — миллисекунды. Без
  // запаса в миллисекунду это сообщение навсегда попадало бы в непрочитанные,
  // и после каждого запуска приложения на кнопке снова загоралась бы точка.
  await pool.query(`INSERT INTO chat_messages(workspace_id,message_id,author_uid,author_name,body,created_at)
    VALUES($1,$2,$3,$4,'микросекунды',now()+interval '1 hour 0.123456 seconds')`,[ws,microId,adminUid,adminName]);
  const microFeed=await readChat(pool,viewerUid);
  const micro=microFeed.messages.find(item=>item.id===microId);
  assert.ok(micro,'сообщение с микросекундами не попало в ленту');
  assert.match(micro.createdAt,/\.\d{3}Z$/,'клиент видит время с точностью до миллисекунды');
  assert.ok(microFeed.unread>=1,'новое сообщение должно быть непрочитанным');
  await markChatRead(pool,viewerUid,micro.createdAt);
  assert.equal((await readChat(pool,viewerUid)).unread,0,'прочитанное сообщение не должно остаться непрочитанным');

  // 5б. Курсор чата: `after` = последнее показанное сообщение не должен
  // возвращать его снова. Время якоря читалось как JS Date, микросекунды
  // терялись, и якорь оказывался «новее самого себя» — служба уведомлений APK
  // каждые 20 секунд видела «новое» сообщение (жалоба №81, 06.12.2026).
  await pool.query(`INSERT INTO chat_messages(workspace_id,message_id,author_uid,author_name,body,created_at)
    VALUES($1,$2,$3,$4,'первое',now()+interval '2 hours 0.123456 seconds'),
          ($1,$5,$3,$4,'второе',now()+interval '2 hours 0.223456 seconds')`,[ws,cursorA,adminUid,adminName,cursorB]);
  const pageOne=await readChat(pool,viewerUid,{after:cursorA});
  assert.deepEqual(pageOne.messages.map(item=>item.id),[cursorB],'сообщение-якорь не должно возвращаться снова');
  assert.deepEqual((await readChat(pool,viewerUid,{after:cursorB})).messages.map(item=>item.id),[],'после последнего сообщения новых нет');

  // 6. Наблюдатель не пишет (нет chat_write) и не удаляет чужое.
  await assert.rejects(()=>postChat(pool,viewerUid,{id:rid('msg'),text:'нельзя'}),error=>error.status===403);
  await assert.rejects(()=>deleteChat(pool,viewerUid,messageId),error=>error.status===403);

  // 7. Автор удаляет своё сообщение; файл, на который больше никто не
  // ссылается, возвращается маршруту для удаления с диска.
  const removed=await deleteChat(pool,adminUid,withFile.id);
  assert.equal(removed.deleted,true);
  assert.deepEqual(removed.files,[sha]);
  assert.equal((await pool.query('SELECT count(*) AS n FROM chat_attachments WHERE workspace_id=$1 AND attachment_id=$2',[ws,attachmentId])).rows[0].n,'0');

  // 8. Уборка «зависших» вложений: загруженный, но не отправленный файл старше
  // недели попадает в список, свежий и уже отправленный — нет. Историю чата
  // уборка не трогает.
  await pool.query(`INSERT INTO chat_attachments(workspace_id,attachment_id,name,mime,bytes,sha256,created_at)
    VALUES($1,$2,'old.bin','application/octet-stream',10,$3,now()-interval '8 days'),
          ($1,$4,'new.bin','application/octet-stream',10,$5,now())`,[ws,orphanId,'c'.repeat(64),freshId,'d'.repeat(64)]);
  const stale=await staleChatAttachments(pool,{olderThanHours:168});
  const staleIds=stale.map(row=>row.attachment_id);
  assert.ok(staleIds.includes(orphanId),'неотправленный файл старше недели должен убираться');
  assert.ok(!staleIds.includes(freshId),'свежий файл убирать нельзя');
  assert.ok(!staleIds.includes(attachmentId),'отправленный файл уборка не трогает');
 }finally{
  await pool.query('DELETE FROM chat_messages WHERE workspace_id=$1 AND message_id=ANY($2::text[])',[ws,[messageId,microId,cursorA,cursorB]]);
  await pool.query('DELETE FROM chat_attachments WHERE workspace_id=$1 AND attachment_id=ANY($2::text[])',[ws,[attachmentId,orphanId,freshId]]);
  await pool.query('DELETE FROM chat_reads WHERE workspace_id=$1 AND uid=ANY($2::text[])',[ws,[adminUid,viewerUid]]);
  await pool.query('DELETE FROM app_users WHERE uid=ANY($1::text[])',[[adminUid,viewerUid]]);
  await pool.end();
 }
});
