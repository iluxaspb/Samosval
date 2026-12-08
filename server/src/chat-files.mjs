import {createHash,randomUUID} from 'node:crypto';
import {createReadStream,createWriteStream} from 'node:fs';
import {mkdir,rename,rm,stat} from 'node:fs/promises';
import {once} from 'node:events';
import {join} from 'node:path';
import {fail} from './tabel-access.mjs';
import {CHAT_MAX_FILE_BYTES} from './chat-rules.mjs';

// Файлы чата лежат на диске, а не в БД: 50 МБ в base64 раздуваются до 67 МБ и
// проходят через память процесса. Имя файла — sha256 содержимого, поэтому
// одинаковые фото и документы не дублируются.
export function chatFilesRoot(){
  return process.env.CHAT_FILES_DIR||'/data/chat-files';
}

// Права на каталог задаёт том Docker, а не код: если том смонтирован root:root,
// процесс node (uid 1000) не может создать .tmp. 07.12.2026 это дало EACCES и
// безликий server-error (жалоба №98). Явный код и 503 говорят человеку
// «хранилище недоступно», а журнал — что чинить права тома.
const STORAGE_ERRORS=new Set(['EACCES','EPERM','EROFS','ENOSPC']);
function storageFailure(error){
  if(error&&STORAGE_ERRORS.has(error.code))return fail('chat-files-unavailable',503);
  return error;
}

// Временный файл пишется в <root>/.tmp: пока загрузка не завершена и sha256 не
// посчитан, в каталоге файлов ничего не появляется. Обрыв соединения оставляет
// только временный файл, и его убирает finally.
export async function writeChatFile(stream,{bytes}={}){
  if(!Number.isSafeInteger(bytes)||bytes<0)throw fail('invalid-chat-file');
  if(bytes>CHAT_MAX_FILE_BYTES)throw fail('invalid-chat-file',413);
  const root=chatFilesRoot(),tmpDir=join(root,'.tmp'),tmp=join(tmpDir,randomUUID());
  const hash=createHash('sha256');
  let size=0;
  try{
    await mkdir(tmpDir,{recursive:true});
    const out=createWriteStream(tmp);
    try{
      for await(const chunk of stream){
        size+=chunk.length;
        // Лимит проверяется и по заголовку, и по факту: заголовок мог соврать.
        if(size>CHAT_MAX_FILE_BYTES)throw fail('invalid-chat-file',413);
        hash.update(chunk);
        if(!out.write(chunk))await once(out,'drain');
      }
      out.end();
      await once(out,'finish');
    }catch(error){out.destroy();throw error;}
    if(size!==bytes)throw fail('incomplete-upload');
    const sha256=hash.digest('hex'),dir=join(root,sha256.slice(0,2)),path=join(dir,sha256);
    await mkdir(dir,{recursive:true});
    // Тот же файл уже лежит — второй раз не пишем. Иначе переименование
    // атомарно: читатель либо не видит файла, либо видит целый.
    if(await exists(path))await rm(tmp,{force:true});
    else await rename(tmp,path);
    return {sha256,size,path};
  }catch(error){await rm(tmp,{force:true}).catch(()=>{});throw storageFailure(error);}
}

export async function openChatFile(sha256){
  if(typeof sha256!=='string'||!/^[a-f0-9]{64}$/.test(sha256))return null;
  const path=join(chatFilesRoot(),sha256.slice(0,2),sha256);
  try{
    const info=await stat(path);
    if(!info.isFile())return null;
    return {stream:createReadStream(path),size:info.size};
  }catch{return null;}
}

export async function removeChatFile(sha256){
  if(typeof sha256!=='string'||!/^[a-f0-9]{64}$/.test(sha256))return;
  await rm(join(chatFilesRoot(),sha256.slice(0,2),sha256),{force:true});
}

// Идентификатор файла для API: короткий и узнаваемый, без полного sha256.
export function chatFileId(sha256){
  return 'cf_'+sha256.slice(0,32);
}

async function exists(path){
  try{await stat(path);return true;}catch{return false;}
}
