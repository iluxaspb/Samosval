import {fail,map} from './tabel-access.mjs';
// Чистые правила общего чата (спецификация 2026-12-02, план — задача 1).
// Здесь нет базы: одинаковая проверка входа не должна разъезжаться между
// маршрутом загрузки файла, отправкой сообщения и хранилищем.
export const CHAT_MAX_TEXT=4000;
export const CHAT_MAX_ATTACHMENTS=5;
// Ровно 50 МБ: 50 * 1024 * 1024. Файл на байт больше — отказ 413.
export const CHAT_MAX_FILE_BYTES=52428800;
export const CHAT_MAX_NAME=200;
export const CHAT_MAX_MIME=120;
// Идентификаторы сообщений и вложений приходят с клиента (идемпотентная
// отправка при двойном нажатии), поэтому форма фиксированная и короткая.
const CHAT_ID=/^[A-Za-z0-9_-]{1,160}$/;
const SHA256=/^[a-f0-9]{64}$/;
// mime в нижнем регистре и без параметров: `image/png; charset=...` не нужен,
// а разные записи одного типа мешали бы отдавать файл одним Content-Type.
const MIME=/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/;
// SVG — единственная «картинка», внутри которой исполняется скрипт. Клиент
// показывает превью картинки и открывает его отдельной вкладкой через blob:
// URL, а такой документ наследует origin приложения: чужой скрипт получил бы
// доступ к его данным. Поэтому SVG храним как обычный файл — скачать можно,
// показать картинкой нельзя.
const UNSAFE_IMAGE_MIME=new Set(['image/svg','image/svg+xml']);

export function normalizeChatFile(input){
  if(!map(input))throw fail('invalid-chat-file');
  if(typeof input.id!=='string'||!CHAT_ID.test(input.id))throw fail('invalid-chat-file');
  if(typeof input.name!=='string')throw fail('invalid-chat-file');
  // Имя может быть кириллицей; лишние пробелы по краям не считаем частью имени.
  const name=input.name.trim();
  if(!name||name.length>CHAT_MAX_NAME)throw fail('invalid-chat-file');
  if(typeof input.mime!=='string')throw fail('invalid-chat-file');
  const declared=input.mime.trim().toLowerCase();
  if(!declared||declared.length>CHAT_MAX_MIME||!MIME.test(declared))throw fail('invalid-chat-file');
  const mime=UNSAFE_IMAGE_MIME.has(declared)?'application/octet-stream':declared;
  const bytes=input.bytes;
  if(!Number.isSafeInteger(bytes)||bytes<0)throw fail('invalid-chat-file');
  if(bytes>CHAT_MAX_FILE_BYTES)throw fail('invalid-chat-file',413);
  return {id:input.id,name,mime,bytes};
}

// Вложение в сообщении — уже загруженный файл: к имени, типу и размеру
// добавляется sha256 содержимого, по которому файл и лежит на диске.
export function normalizeChatAttachment(input){
  const file=normalizeChatFile(input);
  if(typeof input.sha256!=='string'||!SHA256.test(input.sha256))throw fail('invalid-chat-file');
  return {...file,sha256:input.sha256};
}

export function normalizeChatMessage(input){
  if(!map(input))throw fail('invalid-chat-message');
  if(typeof input.id!=='string'||!CHAT_ID.test(input.id))throw fail('invalid-chat-message');
  // Длину проверяем до обрезки: слишком длинный текст — отказ, а не молчаливая
  // потеря половины сообщения.
  if(input.text!==undefined&&input.text!==null&&typeof input.text!=='string')throw fail('invalid-chat-text');
  const text=(input.text||'').trim();
  if(text.length>CHAT_MAX_TEXT)throw fail('invalid-chat-text');
  const raw=input.attachments===undefined||input.attachments===null?[]:input.attachments;
  if(!Array.isArray(raw)||raw.length>CHAT_MAX_ATTACHMENTS)throw fail('invalid-chat-attachments');
  const attachments=raw.map(normalizeChatAttachment);
  // Один и тот же файл дважды в одном сообщении — ошибка клиента: в ленте он
  // показался бы двумя строками, а удаление считало бы ссылки дважды.
  if(new Set(attachments.map(item=>item.id)).size!==attachments.length)throw fail('invalid-chat-attachments');
  if(!text&&!attachments.length)throw fail('invalid-chat-empty');
  return {id:input.id,text,attachments};
}

// Удалить сообщение может автор или администратор (решение владельца).
export function chatCanDelete(actor,message){
  if(!map(actor)||!map(message))return false;
  if(actor.role==='admin')return true;
  return typeof actor.uid==='string'&&actor.uid.length>0&&actor.uid===message.authorUid;
}

// Отметка прочтения — время последнего видимого сообщения. Принимаем любую
// разбираемую дату, наружу отдаём ISO UTC: клиент и база говорят одним языком.
export function normalizeChatReadAt(value){
  if(typeof value!=='string'||!value||value.length>40)throw fail('invalid-chat-read');
  const time=Date.parse(value);
  if(!Number.isFinite(time))throw fail('invalid-chat-read');
  return new Date(time).toISOString();
}

export function chatMessageId(value){
  return typeof value==='string'&&CHAT_ID.test(value);
}
