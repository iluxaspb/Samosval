import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {mkdtemp,readdir,rm,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname,basename} from 'node:path';
import {createHash} from 'node:crypto';
import {chatFilesRoot,writeChatFile,openChatFile,removeChatFile,chatFileId} from '../src/chat-files.mjs';
import {CHAT_MAX_FILE_BYTES} from '../src/chat-rules.mjs';

// Хранилище файлов на временном каталоге: дедупликация по sha256, обрыв
// загрузки не оставляет файла, лимит 50 МБ проверяется и по заголовку, и по
// факту.
const streamOf=total=>Readable.from((async function*(){let left=total;while(left>0){const size=Math.min(1024*1024,left);left-=size;yield Buffer.alloc(size,7);}})());
const collect=async stream=>{const chunks=[];for await(const chunk of stream)chunks.push(chunk);return Buffer.concat(chunks);};

test('chat-files: запись, дедупликация, чтение и удаление',async()=>{
 const root=await mkdtemp(join(tmpdir(),'samosval-chat-files-')),previous=process.env.CHAT_FILES_DIR;
 process.env.CHAT_FILES_DIR=root;
 try{
  assert.equal(chatFilesRoot(),root);
  const data=Buffer.alloc(1024,5),sha=createHash('sha256').update(data).digest('hex');
  const saved=await writeChatFile(Readable.from([data]),{bytes:data.length});
  assert.equal(saved.sha256,sha);
  assert.equal(saved.size,1024);
  // Файл лежит в <root>/<первые 2 hex>/<sha256>.
  assert.equal(dirname(saved.path),join(root,sha.slice(0,2)));
  assert.equal(basename(saved.path),sha);
  // Повторная запись того же содержимого не создаёт второй файл.
  await writeChatFile(Readable.from([data]),{bytes:data.length});
  assert.equal((await readdir(join(root,sha.slice(0,2)))).length,1);
  // Чтение отдаёт те же байты, удаление убирает файл.
  const opened=await openChatFile(sha);
  assert.equal(opened.size,1024);
  assert.deepEqual(await collect(opened.stream),data);
  await removeChatFile(sha);
  assert.equal(await openChatFile(sha),null);
  assert.equal(chatFileId(sha),'cf_'+sha.slice(0,32));

  // Обрыв загрузки: поток короче заявленного размера — incomplete-upload и
  // ни файла, ни временного мусора.
  await assert.rejects(()=>writeChatFile(Readable.from([Buffer.alloc(10)]),{bytes:1024}),error=>error.code==='incomplete-upload');
  assert.deepEqual(await readdir(join(root,'.tmp')),[]);
  assert.equal(await openChatFile(createHash('sha256').update(Buffer.alloc(10)).digest('hex')),null);

  // Заголовок больше лимита — отказ 413 сразу, тело не читаем.
  await assert.rejects(()=>writeChatFile(Readable.from([]),{bytes:CHAT_MAX_FILE_BYTES+1}),error=>error.status===413);
  // Ровно 50 МБ принимается, на байт больше — 413 и файла не остаётся.
  const exact=await writeChatFile(streamOf(CHAT_MAX_FILE_BYTES),{bytes:CHAT_MAX_FILE_BYTES});
  assert.equal(exact.size,CHAT_MAX_FILE_BYTES);
  await removeChatFile(exact.sha256);
  await assert.rejects(()=>writeChatFile(streamOf(CHAT_MAX_FILE_BYTES+1),{bytes:CHAT_MAX_FILE_BYTES}),error=>error.status===413);
  assert.deepEqual(await readdir(join(root,'.tmp')),[]);
 }finally{
  if(previous===undefined)delete process.env.CHAT_FILES_DIR;
  else process.env.CHAT_FILES_DIR=previous;
  await rm(root,{recursive:true,force:true});
 }
});

// Жалоба №98 (07.12.2026): том Docker смонтирован root:root, процесс node
// (uid 1000) не может создать .tmp и получал EACCES, а человек — безликий
// server-error. Теперь это код chat-files-unavailable и 503, временный
// каталог не создаётся.
test('chat-files: каталог недоступен на запись — chat-files-unavailable и 503',async t=>{
 if(typeof process.getuid==='function'&&process.getuid()===0)return t.skip('root обходит права каталога');
 const parent=await mkdtemp(join(tmpdir(),'samosval-chat-ro-')),root=join(parent,'files'),previous=process.env.CHAT_FILES_DIR;
 process.env.CHAT_FILES_DIR=root;
 try{
  await chmod(parent,0o555);
  await assert.rejects(()=>writeChatFile(Readable.from([Buffer.alloc(4)]),{bytes:4}),error=>error.code==='chat-files-unavailable'&&error.status===503);
  assert.deepEqual(await readdir(parent),[],'ни .tmp, ни файлов не появилось');
 }finally{
  await chmod(parent,0o755).catch(()=>{});
  if(previous===undefined)delete process.env.CHAT_FILES_DIR;
  else process.env.CHAT_FILES_DIR=previous;
  await rm(parent,{recursive:true,force:true});
 }
});
