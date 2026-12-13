const assert=require('node:assert/strict'),fs=require('fs'),{spawn}=require('child_process'),{createRequire}=require('module');
const qa=createRequire(process.env.TABEL_SYNC_QA+'/package.json'),{initializeTestEnvironment}=qa('@firebase/rules-unit-testing'),{doc,setDoc,getDoc}=qa('firebase/firestore');
const {chromium}=require(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES+'/playwright');
const {pathToFileURL}=require('node:url'),path=require('node:path');
const server=spawn('python3',['-m','http.server','8812','--bind','127.0.0.1'],{stdio:'ignore'});
(async()=>{let browser,env;try{
 env=await initializeTestEnvironment({projectId:'demo-tabel-next',firestore:{host:'127.0.0.1',port:8080,rules:fs.readFileSync('firestore-tabel-next-test.rules','utf8')}});await env.clearFirestore();
 // День берём по Москве, чтобы запись попадала в окно живого наблюдения табеля.
 // Настройки объекта берём тем же построителем, что и само приложение:
 // иначе запись на сервере не совпадёт с ожидаемым видом и табель не откроется.
 const D=await import(pathToFileURL(path.resolve(__dirname,'../../working-test/tabel-v2/table-domain.mjs')).href);
 const config=D.config({id:'site-a',name:'Объект А',startDate:'2026-10-10'});
 const day=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Moscow'}).format(new Date());
 const recordKey='site-a/day:'+day+':day';
 await env.withSecurityRulesDisabled(async c=>{const db=c.firestore();
   await setDoc(doc(db,'users/admin'),{role:'admin',status:'active'});
   await setDoc(doc(db,'workspaces/main_workspace/tabelNextMeta/config'),{enabled:true,schema:1});
   // Готовый объект на сервере: его чтение докажет направление «сервер → приложение».
   await setDoc(doc(db,'workspaces/main_workspace/tabelNextRecords/site-a~config'),{recordId:'site-a~config',key:'site-a/config',objectId:'site-a',revision:1,data:config,author:'admin',authorName:'QA',time:Date.now()});
 });
 browser=await chromium.launch({executablePath:'/tmp/tabel-chromium',args:['--no-sandbox']});const context=await browser.newContext(),p=await context.newPage();
 await p.goto('http://127.0.0.1:8812/tests/tabel-v2/harness.html');await p.waitForFunction(()=>ready);
 for(const name of ['app','firestore'])await p.addScriptTag({content:fs.readFileSync(process.env.TABEL_SYNC_QA+'/node_modules/firebase/firebase-'+name+'-compat.js','utf8')});
 await p.evaluate(async()=>{firebase.initializeApp({projectId:'demo-tabel-next',apiKey:'emulator',appId:'emulator'});const db=firebase.firestore();db.useEmulator('127.0.0.1',8080,{mockUserToken:{sub:'admin'}});session.uid='admin';session.workspaceId='main_workspace';host.workspace=db.collection('workspaces').doc('main_workspace');host.transaction=fn=>db.runTransaction(fn);host.documentId=()=>firebase.firestore.FieldPath.documentId();window.entry=await import('../../working-test/tabel-v2/entry.mjs');await entry.background(host);window.Queue=(await import('../../working-test/tabel-v2/store.mjs')).Store;window.queue=await new Queue('samosval-offline_main_workspace_admin',null,()=>({uid:'admin',name:'QA'})).open();});
 // Фоновая линия табель не показывает. Строки состояния при норме нет вовсе,
 // поэтому её отсутствие ничего не доказывает: проверяем данные в обе стороны.
 assert.equal(await p.locator('.tn-app').isVisible(),false);
 // «Сервер → приложение»: фон прочитал готовый объект в общее хранилище.
 await p.waitForFunction(()=>queue.get('site-a/config').revision===1,{timeout:15000});
 const saveDay=(hours,label)=>p.evaluate(({key,hours,label})=>{const base=queue.get(key);return queue.save(key,{date:key.split(':')[1],shift:'day',equipment:[{id:'mill',name:'Фреза W205',hours}],people:[],values:{}},base,label);},{key:recordKey,hours,label});
 // «Приложение → сервер»: запись, сделанная без сети, уходит после возврата связи.
 await context.setOffline(true);
 await saveDay(12,'Фоновая очередь');
 await context.setOffline(false);await p.evaluate(()=>dispatchEvent(new Event('online')));
 await p.waitForFunction(key=>queue.get(key).revision>0&&queue.state.jobs.length===0,recordKey,{timeout:15000});
 await env.withSecurityRulesDisabled(async c=>{const db=c.firestore();const d=await getDoc(doc(db,'workspaces/main_workspace/tabelNextRecords/site-a~day~'+day+'~day'));assert.equal(d.data().data.equipment[0].hours,12);});
 // «Сервер → приложение» на той же записи: правка на сервере доходит до фонового табеля.
 await env.withSecurityRulesDisabled(async c=>{const db=c.firestore();const ref=doc(db,'workspaces/main_workspace/tabelNextRecords/site-a~day~'+day+'~day');const cur=await getDoc(ref);await setDoc(ref,{...cur.data(),revision:cur.data().revision+1,data:{...cur.data().data,equipment:[{id:'mill',name:'Фреза W205',hours:16}]}});});
 await p.waitForFunction(key=>queue.get(key).data?.equipment?.[0]?.hours===16,recordKey,{timeout:15000});
 // Открываем табель и закрываем его тем же методом, что нижняя панель хоста.
 await p.evaluate(()=>entry.open(host));await p.locator('.tn-app').waitFor();
 assert.equal(await p.locator('.tn-app').isVisible(),true);
 await p.evaluate(()=>globalThis.__tabelV2Instance.hide());assert(await p.locator('.tn-app').isHidden());
 // После закрытия отправка с Линии продолжает работать.
 await context.setOffline(true);
 await saveDay(14,'После закрытия');
 await context.setOffline(false);await p.evaluate(()=>dispatchEvent(new Event('online')));
 await p.waitForFunction(key=>queue.get(key).revision>1&&queue.state.jobs.length===0,recordKey,{timeout:15000});
 await env.withSecurityRulesDisabled(async c=>{const db=c.firestore();const d=await getDoc(doc(db,'workspaces/main_workspace/tabelNextRecords/site-a~day~'+day+'~day'));assert.equal(d.data().data.equipment[0].hours,14);});
 // Повторное открытие: тот же экземпляр, данные на месте.
 await p.evaluate(()=>entry.open(host));await p.locator('.tn-app').waitFor();
 assert.equal(await p.locator('.tn-app').isVisible(),true);
 assert.equal(await p.evaluate(key=>queue.get(key).data.equipment[0].hours,recordKey),14);
 await p.evaluate(()=>globalThis.__tabelV2Instance.hide());assert(await p.locator('.tn-app').isHidden());
 await p.evaluate(()=>queue.close());
 console.log('PASS background Firebase: hidden startup reads server config, uploads offline queue after reconnect, applies server change, closing timesheet retains sending on Line; server values 12 then 16 then 14 confirmed.');
 }finally{await browser?.close();await env?.cleanup();server.kill()}})().catch(e=>{console.error(e.stack||e);process.exitCode=1});
