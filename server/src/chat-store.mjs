import {fail} from './tabel-access.mjs';
import {serviceActor} from './service-command.mjs';
import {normalizeChatMessage,normalizeChatFile,normalizeChatReadAt,chatCanDelete,chatMessageId} from './chat-rules.mjs';
const WS=process.env.WORKSPACE_ID||'main_workspace';
const SHA256=/^[a-f0-9]{64}$/;

// Проверка входа в чат: активный пользователь и право в матрице ролей.
// Администратор проходит всегда — как у остальных вкладок (`identity-rules`).
async function chatActor(client,uid,permission){
  const actor=(await client.query('SELECT uid,display_name,role,status,profile FROM app_users WHERE uid=$1',[uid])).rows[0];
  if(!actor||actor.status!=='active'||actor.profile?.deleted)throw fail('forbidden',403);
  if(actor.role!=='admin'&&!(await client.query('SELECT 1 FROM role_permissions WHERE role=$1 AND action=$2 AND allowed=true',[actor.role,permission])).rowCount)throw fail('forbidden',403);
  return actor;
}

const iso=value=>value instanceof Date?value.toISOString():new Date(value).toISOString();
const messageView=(row,attachments)=>({
  id:row.message_id,
  authorUid:row.author_uid,
  authorName:row.author_name,
  body:row.body,
  createdAt:iso(row.created_at),
  attachments:attachments.map(item=>({id:item.attachment_id,name:item.name,mime:item.mime,bytes:Number(item.bytes)})),
});

async function attachmentsOf(client,ids){
  if(!ids.length)return new Map();
  const rows=(await client.query(
    `SELECT attachment_id,message_id,name,mime,bytes FROM chat_attachments
      WHERE workspace_id=$1 AND message_id=ANY($2::text[]) ORDER BY created_at,attachment_id`,
    [WS,ids])).rows;
  const grouped=new Map(ids.map(id=>[id,[]]));
  for(const row of rows)grouped.get(row.message_id)?.push(row);
  return grouped;
}

// Чтение ленты. `after` — id последнего уже показанного сообщения: отдаём
// только то, что новее. Без `after` — последние `limit` сообщений.
export async function readChat(pool,uid,{after=null,limit=50}={}){
  await chatActor(pool,uid,'tab_chat');
  const size=Number.isInteger(limit)?Math.min(Math.max(limit,1),100):50;
  let rows;
  if(typeof after==='string'&&chatMessageId(after)){
    // Время якоря берём текстом: драйвер `pg` отдаёт timestamptz как JS Date,
    // а он хранит только миллисекунды. Микросекунды терялись, и якорь
    // оказывался «новее самого себя» — `after=<последнее>` снова возвращал это
    // же сообщение. Веб-клиент отбрасывал дубль по id, а служба уведомлений
    // APK каждые 20 секунд считала его новым (жалоба №81, 06.12.2026).
    const anchor=(await pool.query(
      'SELECT created_at::text AS created_at,message_id FROM chat_messages WHERE workspace_id=$1 AND message_id=$2',
      [WS,after])).rows[0];
    if(anchor){
      rows=(await pool.query(
        `SELECT message_id,author_uid,author_name,body,created_at FROM chat_messages
          WHERE workspace_id=$1 AND (created_at,message_id)>($2::timestamptz,$3)
          ORDER BY created_at,message_id LIMIT $4`,
        [WS,anchor.created_at,anchor.message_id,size])).rows;
    }else{
      // Неизвестный `after` (сообщение удалили) не должен отдавать пустоту
      // навсегда: показываем последние сообщения, клиент догонит по latest.
      rows=(await pool.query(
        `SELECT message_id,author_uid,author_name,body,created_at FROM chat_messages
          WHERE workspace_id=$1 ORDER BY created_at DESC,message_id DESC LIMIT $2`,
        [WS,size])).rows.reverse();
    }
  }else{
    rows=(await pool.query(
      `SELECT message_id,author_uid,author_name,body,created_at FROM chat_messages
        WHERE workspace_id=$1 ORDER BY created_at DESC,message_id DESC LIMIT $2`,
      [WS,size])).rows.reverse();
  }
  const grouped=await attachmentsOf(pool,rows.map(row=>row.message_id));
  const readRow=(await pool.query('SELECT last_read_at FROM chat_reads WHERE workspace_id=$1 AND uid=$2',[WS,uid])).rows[0];
  // Непрочитанные — чужие сообщения после отметки прочтения: своё сообщение
  // человек прочитал уже тем, что написал его.
  //
  // Сравниваем с точностью до миллисекунды: в базе created_at хранится с
  // микросекундами, а клиент видит и присылает обратно время из ISO-строки, где
  // точность — миллисекунды. Без выравнивания последнее прочитанное сообщение
  // навсегда оставалось бы непрочитанным (0.123456 > 0.123000).
  const unread=Number((await pool.query(
    `SELECT count(*)::int AS n FROM chat_messages
      WHERE workspace_id=$1 AND author_uid<>$2
        AND date_trunc('milliseconds',created_at)>date_trunc('milliseconds',COALESCE((SELECT last_read_at FROM chat_reads WHERE workspace_id=$1 AND uid=$2),'epoch'::timestamptz))`,
    [WS,uid])).rows[0].n);
  const latest=(await pool.query(
    'SELECT message_id FROM chat_messages WHERE workspace_id=$1 ORDER BY created_at DESC,message_id DESC LIMIT 1',
    [WS])).rows[0]?.message_id??null;
  return {
    format:'samosval-chat',version:1,source:'ubuntu',workspaceId:WS,
    messages:rows.map(row=>messageView(row,grouped.get(row.message_id)||[])),
    readAt:readRow?iso(readRow.last_read_at):null,
    unread,latest,
  };
}

// Отправка сообщения. Одна транзакция: повтор с тем же id возвращает уже
// созданное сообщение (двойное нажатие не плодит дубль), а вложения
// привязываются к сообщению только если они загружены этим же пользователем и
// ещё ни к чему не привязаны.
export async function postChat(pool,uid,input){
  const message=normalizeChatMessage(input);
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const actor=await serviceActor(client,uid,'chat_write');
    const inserted=(await client.query(
      `INSERT INTO chat_messages(workspace_id,message_id,author_uid,author_name,body)
       VALUES($1,$2,$3,$4,$5) ON CONFLICT (workspace_id,message_id) DO NOTHING
       RETURNING message_id,author_uid,author_name,body,created_at`,
      [WS,message.id,actor.uid,actor.display_name,message.text])).rows[0];
    if(inserted){
      for(const file of message.attachments){
        const linked=await client.query(
          `UPDATE chat_attachments SET message_id=$2
            WHERE workspace_id=$1 AND attachment_id=$3 AND message_id IS NULL AND sha256=$4 AND bytes=$5
            RETURNING attachment_id`,
          [WS,message.id,file.id,file.sha256,file.bytes]);
        if(!linked.rowCount)throw fail('invalid-chat-attachment');
      }
    }
    const row=inserted??(await client.query(
      'SELECT message_id,author_uid,author_name,body,created_at FROM chat_messages WHERE workspace_id=$1 AND message_id=$2',
      [WS,message.id])).rows[0];
    // Чужой id — не «повтор»: возвращать чужое сообщение как своё нельзя.
    if(row.author_uid!==uid)throw fail('chat-id-conflict',409);
    const grouped=await attachmentsOf(client,[row.message_id]);
    await client.query('COMMIT');
    return messageView(row,grouped.get(row.message_id)||[]);
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
}

// Право на загрузку проверяется до чтения тела: иначе отказ приходит уже
// после того, как байты легли на диск, и читатель без chat_write мог бы
// забивать диск файлами, на которые никто не ссылается.
export async function assertChatWrite(pool,uid){
  await serviceActor(pool,uid,'chat_write',{lock:false});
  return true;
}

// Нужен ли файл после неудачной регистрации: если на его sha256 не ссылается
// ни одна строка вложений, маршрут убирает файл с диска. Без этого отказ
// (конфликт id, отказ прав) оставлял бы на диске файл, который никто не
// найдёт и не удалит.
export async function chatFileUnused(pool,sha256){
  if(!SHA256.test(String(sha256||'')))return false;
  return (await pool.query('SELECT 1 FROM chat_attachments WHERE workspace_id=$1 AND sha256=$2 LIMIT 1',[WS,sha256])).rowCount===0;
}

// Уборка «зависших» вложений: человек выбрал файл, приложение закрылось, и
// строка осталась без сообщения. Файл такой никому не показать, но он занимает
// до 50 МБ. Убираем только то, что не отправлено и лежит дольше срока —
// историю чата уборка не касается (решение владельца 02.12.2026: историю
// чистит он сам).
export async function staleChatAttachments(pool,{olderThanHours=168,limit=200}={}){
  const hours=Number.isInteger(olderThanHours)&&olderThanHours>0?olderThanHours:168;
  return (await pool.query(
    `SELECT attachment_id,sha256 FROM chat_attachments
      WHERE workspace_id=$1 AND message_id IS NULL
        AND created_at < now() - ($2::int * interval '1 hour')
      LIMIT $3`,
    [WS,hours,limit])).rows;
}

// Регистрация загруженного файла. Строка живёт без сообщения, пока клиент не
// отправит его: GET /api/v1/chat/files/<id> уже может отдать файл.
export async function registerChatFile(pool,uid,input){
  const file=normalizeChatFile(input);
  const sha256=typeof input?.sha256==='string'?input.sha256:'';
  if(!SHA256.test(sha256))throw fail('invalid-chat-file');
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const actor=await serviceActor(client,uid,'chat_write');
    const inserted=await client.query(
      `INSERT INTO chat_attachments(workspace_id,attachment_id,name,mime,bytes,sha256)
       VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (workspace_id,attachment_id) DO NOTHING
       RETURNING attachment_id`,
      [WS,file.id,file.name,file.mime,file.bytes,sha256]);
    if(!inserted.rowCount){
      // Повторная загрузка того же id: тот же файл — успех, другой — конфликт.
      const existing=(await client.query(
        'SELECT name,mime,bytes,sha256 FROM chat_attachments WHERE workspace_id=$1 AND attachment_id=$2',
        [WS,file.id])).rows[0];
      if(!existing||existing.sha256!==sha256||Number(existing.bytes)!==file.bytes)throw fail('chat-file-conflict',409);
      await client.query('COMMIT');
      return {id:file.id,name:existing.name,mime:existing.mime,bytes:Number(existing.bytes),sha256};
    }
    await client.query('COMMIT');
    return {id:file.id,name:file.name,mime:file.mime,bytes:file.bytes,sha256};
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
}

// Метаданные файла для отдачи: имя, тип, размер и sha256 содержимого.
export async function readChatFile(pool,uid,attachmentId){
  await chatActor(pool,uid,'tab_chat');
  if(!chatMessageId(attachmentId))throw fail('invalid-chat-file');
  const row=(await pool.query(
    'SELECT name,mime,bytes,sha256 FROM chat_attachments WHERE workspace_id=$1 AND attachment_id=$2',
    [WS,attachmentId])).rows[0];
  if(!row)throw fail('chat-file-not-found',404);
  return {name:row.name,mime:row.mime,bytes:Number(row.bytes),sha256:row.sha256};
}

// Удаление сообщения: автор — своё, администратор — любое. Возвращаем sha256
// файлов, на которые после удаления больше никто не ссылается; сами файлы
// убирает маршрут (chat-files знает каталог, хранилище — нет).
export async function deleteChat(pool,uid,id){
  if(!chatMessageId(id))throw fail('invalid-chat-message');
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const actor=await chatActor(client,uid,'tab_chat');
    const message=(await client.query(
      'SELECT author_uid FROM chat_messages WHERE workspace_id=$1 AND message_id=$2 FOR UPDATE',
      [WS,id])).rows[0];
    if(!message)throw fail('chat-message-not-found',409);
    if(!chatCanDelete({role:actor.role,uid:actor.uid},{authorUid:message.author_uid}))throw fail('forbidden',403);
    const shas=(await client.query(
      'SELECT DISTINCT sha256 FROM chat_attachments WHERE workspace_id=$1 AND message_id=$2',
      [WS,id])).rows.map(row=>row.sha256);
    await client.query('DELETE FROM chat_messages WHERE workspace_id=$1 AND message_id=$2',[WS,id]);
    const files=[];
    for(const sha of shas){
      const used=(await client.query(
        'SELECT 1 FROM chat_attachments WHERE workspace_id=$1 AND sha256=$2 LIMIT 1',[WS,sha])).rowCount>0;
      if(!used)files.push(sha);
    }
    await client.query('COMMIT');
    return {deleted:true,files};
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
}

// Отметка прочтения не откатывается назад: GREATEST защищает от часов
// телефона, ушедших в прошлое.
export async function markChatRead(pool,uid,at){
  await chatActor(pool,uid,'tab_chat');
  const value=normalizeChatReadAt(at);
  const row=(await pool.query(
    `INSERT INTO chat_reads(workspace_id,uid,last_read_at) VALUES($1,$2,$3)
     ON CONFLICT (workspace_id,uid) DO UPDATE SET last_read_at=GREATEST(chat_reads.last_read_at,EXCLUDED.last_read_at)
     RETURNING last_read_at`,
    [WS,uid,value])).rows[0];
  return {readAt:iso(row.last_read_at)};
}
