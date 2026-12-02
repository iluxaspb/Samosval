import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeChatMessage,normalizeChatFile,chatCanDelete,normalizeChatReadAt,
  CHAT_MAX_TEXT,CHAT_MAX_FILE_BYTES} from '../src/chat-rules.mjs';

// Правила чата без базы: границы размеров и права на удаление. Ошибки — коды
// `fail` из tabel-access, поэтому проверяем и код, и HTTP-статус.
const code=fn=>{try{fn();}catch(error){return {code:error.code,status:error.status};}return null;};
const file=(over={})=>({id:'cf_test1',name:'ТТН.pdf',mime:'application/pdf',bytes:1024,sha256:'a'.repeat(64),...over});

test('normalizeChatMessage: границы текста и вложений',()=>{
  assert.equal(code(()=>normalizeChatMessage({id:'msg_1',text:'я'.repeat(CHAT_MAX_TEXT+1)})).code,'invalid-chat-text');
  assert.equal(code(()=>normalizeChatMessage({id:'msg_1',text:'я'.repeat(CHAT_MAX_TEXT)})),null);
  // Ровно 4000 символов принимаются, 4001 — отказ.
  assert.equal(normalizeChatMessage({id:'msg_1',text:'я'.repeat(CHAT_MAX_TEXT)}).text.length,CHAT_MAX_TEXT);
  const five=Array.from({length:5},(_,i)=>file({id:'cf_'+i}));
  assert.equal(code(()=>normalizeChatMessage({id:'msg_1',text:'ок',attachments:[...five,file({id:'cf_5'})]})).code,'invalid-chat-attachments');
  assert.equal(normalizeChatMessage({id:'msg_1',text:'ок',attachments:five}).attachments.length,5);
  // Пустое сообщение без вложений отправлять нечего.
  assert.equal(code(()=>normalizeChatMessage({id:'msg_1',text:'   '})).code,'invalid-chat-empty');
  assert.equal(code(()=>normalizeChatMessage({id:'msg_1',attachments:[]})).code,'invalid-chat-empty');
  // Один файл дважды в одном сообщении — ошибка клиента.
  assert.equal(code(()=>normalizeChatMessage({id:'msg_1',text:'ок',attachments:[file(),file()]})).code,'invalid-chat-attachments');
});

test('normalizeChatFile: ровно 50 МБ принимается, 50 МБ + 1 байт — 413',()=>{
  assert.equal(normalizeChatFile({...file(),bytes:CHAT_MAX_FILE_BYTES}).bytes,CHAT_MAX_FILE_BYTES);
  const over=code(()=>normalizeChatFile({...file(),bytes:CHAT_MAX_FILE_BYTES+1}));
  assert.equal(over.code,'invalid-chat-file');
  assert.equal(over.status,413);
  // mime приводится к нижнему регистру и без параметров; неверный тип — отказ.
  assert.equal(normalizeChatFile(file({mime:'IMAGE/PNG'})).mime,'image/png');
  assert.equal(code(()=>normalizeChatFile(file({mime:'image/png; charset=utf-8'}))).code,'invalid-chat-file');
  assert.equal(code(()=>normalizeChatFile(file({name:'   '}))).code,'invalid-chat-file');
  assert.equal(code(()=>normalizeChatFile(file({bytes:-1}))).code,'invalid-chat-file');
  // SVG — это картинка только по имени: внутри неё исполняется скрипт, а
  // клиент открывает превью картинки отдельной вкладкой (blob: URL с origin
  // приложения). Такой файл храним как обычный: скачать можно, показать
  // картинкой — нет.
  assert.equal(normalizeChatFile(file({name:'схема.svg',mime:'image/svg+xml'})).mime,'application/octet-stream');
  assert.equal(normalizeChatFile(file({name:'схема.svg',mime:'image/svg'})).mime,'application/octet-stream');
  // Обычные растровые картинки и документы не меняются.
  assert.equal(normalizeChatFile(file({name:'фото.jpg',mime:'image/jpeg'})).mime,'image/jpeg');
  assert.equal(normalizeChatFile(file()).mime,'application/pdf');
});

test('chatCanDelete: админ — любое, автор — своё, чужое — нет',()=>{
  assert.equal(chatCanDelete({role:'admin',uid:'a'},{authorUid:'b'}),true);
  assert.equal(chatCanDelete({role:'foreman',uid:'a'},{authorUid:'a'}),true);
  assert.equal(chatCanDelete({role:'foreman',uid:'a'},{authorUid:'b'}),false);
  assert.equal(chatCanDelete({role:'viewer',uid:'a'},{authorUid:'b'}),false);
});

test('normalizeChatReadAt: ISO UTC и отказ на мусор',()=>{
  assert.equal(normalizeChatReadAt('2026-12-02T10:00:00+03:00'),'2026-12-02T07:00:00.000Z');
  assert.equal(code(()=>normalizeChatReadAt('вчера')).code,'invalid-chat-read');
  assert.equal(code(()=>normalizeChatReadAt('')).code,'invalid-chat-read');
});
