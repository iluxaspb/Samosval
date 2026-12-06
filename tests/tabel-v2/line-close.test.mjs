import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {transferClosedLine} from '../../working-test/tabel-v2/material-transfer.mjs';
import * as D from '../../working-test/tabel-v2/table-domain.mjs';
const {fixture}=createRequire(import.meta.url)('../full-audit/shift-harness.cjs');
test('actual close archives first, imports before cleanup; failed import keeps trips and retry completes once',async()=>{
 let calls=0,env;
 env=fixture({count:5,shiftSource:'test-app/source/core/15-shifts.js',materialLoader:async()=>({transferClosedLine:async(host,shift,archive)=>{
   calls++;assert.equal(archive.totalVolume,60);assert(env.read('archive','closed_s1'));assert.equal(env.selected('logs','s1').length,5);
   if(calls===1)throw Error('cancel material dialog');
 }})});
 await env.close();assert(env.read('shift','current').closing);assert.equal(env.selected('logs','s1').length,5);assert.equal(env.stats().cleanupCount,0);
 await env.close();assert.equal(env.read('shift','current'),undefined);assert.equal(env.selected('logs','s1').length,0);assert.equal(env.stats().archiveSets,1);assert.equal(calls,2);
});

// Живой синк Линии пишет объёмы в смену Табеля и ставит маркер
// lineImports[shiftId]={mode:'live'}. Закрытие смены не должно их задваивать.
// Store работает на IndexedDB, поэтому для Node даём минимальную память-заглушку.
const later=fn=>queueMicrotask(fn);
function memoryIndexedDB() {
  const dbs=new Map();
  return {
    open(name) {
      const req={result:null,error:null,onsuccess:null,onerror:null,onupgradeneeded:null};
      later(()=>{
        let db=dbs.get(name);
        if(!db) {
          const store=new Map();
          db={
            createObjectStore() {},
            close() {},
            transaction() {
              let pending=0,done=false;
              const tx={oncomplete:null,onerror:null,onabort:null};
              const finish=()=>later(()=>{if(!done && pending===0){done=true;tx.oncomplete?.();}});
              const os={
                get(key) {
                  pending++;
                  const r={result:undefined,error:null,onsuccess:null,onerror:null};
                  later(()=>{pending--;r.result=store.get(key);r.onsuccess?.();finish();});
                  return r;
                },
                put(value,key) {
                  pending++;
                  later(()=>{pending--;store.set(key,structuredClone(value));finish();});
                },
              };
              tx.objectStore=()=>os;
              finish();
              return tx;
            },
          };
          dbs.set(name,db);
          req.result=db;
          req.onupgradeneeded?.();
        } else req.result=db;
        req.onsuccess?.();
      });
      return req;
    },
  };
}
if(!globalThis.indexedDB) globalThis.indexedDB=memoryIndexedDB();

const SHIFT={id:'line-1',objectId:'site',startDate:'2026-10-27',workShift:'day'};
const ARCHIVE={totalTrips:5,totalVolume:60};
function config() {
  const c=D.config({id:'site',name:'Объект',startDate:'2026-10-01'});
  c.materials=[
    {id:'m1',name:'Песок',direction:'По месту',unit:'м³',section:'granulate'},
    {id:'m2',name:'Щебень',direction:'По месту',unit:'м³',section:'granulate'},
  ];
  c.currentMaterial='Песок';
  c.lineDestination='По месту';
  c.destinations=['По месту'];
  return c;
}
function table(day) {
  const records=new Map([
    ['site/config',{revision:1,data:config()}],
    ['site/day:2026-10-27:day',{revision:1,data:day}],
  ]);
  const commits=[];
  const remote={
    provider:'ubuntu',
    read:async key=>records.get(key) || {revision:0,data:null},
    list:async objectId=>[...records].filter(([key])=>key.startsWith(objectId+'/')),
    commit:async job=>{
      commits.push(job.key);
      const row={revision:(records.get(job.key)?.revision || 0)+1,data:structuredClone(job.data)};
      records.set(job.key,row);
      return row;
    },
    watch:()=>()=>{},
  };
  const ws='ws-'+Math.random().toString(36).slice(2);
  const scope=JSON.stringify(['ubuntu','https://nas.example',ws,'uid-qa']);
  const session={provider:'ubuntu',providerScope:scope,projectId:'proj',workspaceId:ws,uid:'uid-qa',runtimeId:'rt',active:true,edit:true,name:'QA'};
  const host={
    objects:[{id:'site',name:'Объект'}],
    workspace:{},
    session:()=>({...session}),
    remoteFactory:async()=>remote,
  };
  return {host,records,commits};
}

// Жалоба №91 (06.12.2026): живой синк записал 23 м³, а замороженный архив
// смены — 60 м³. Раньше такой случай возвращал skipped:'live', сервер ждал
// подтверждения переноса и закрытие навсегда упиралось в 409
// material-not-confirmed. Теперь архив — единственный источник правды при
// закрытии: устаревшие живые ячейки снимаем и переносим объём архива.
test('живой перенос расходится с архивом: объём архива переносится, закрытие проходит',async()=>{
  const day={date:'2026-10-27',shift:'day',materialIds:['m1'],
    values:{m1:{quantity:23,direction:'По месту',origin:'line',sourceId:'line-1'}},
    lineImports:{'line-1':{mode:'live'}}};
  const {host,records,commits}=table(day);
  const result=await transferClosedLine(host,SHIFT,ARCHIVE);
  assert.deepEqual(result,{replaced:0,manual:[]});
  const saved=records.get('site/day:2026-10-27:day').data;
  assert.equal(saved.values.m1.quantity,60,'объём взят из архива, а не из устаревшего живого синка');
  assert.deepEqual(saved.lineImports['line-1'],{materialId:'m1',volume:60},'перенос подтверждён');
  assert.ok(commits.includes('site/day:2026-10-27:day'));
});
test('живой перенос расходится с архивом: ручные позиции смены возвращаются списком',async()=>{
  const day={date:'2026-10-27',shift:'day',materialIds:['m1','m2'],
    values:{
      m1:{quantity:23,direction:'По месту',origin:'line',sourceId:'line-1'},
      m2:{quantity:7,direction:'По месту',origin:'line',manual:true},
    },
    lineImports:{'line-1':{mode:'live'}}};
  const {host,records}=table(day);
  const result=await transferClosedLine(host,SHIFT,ARCHIVE);
  assert.deepEqual(result,{replaced:0,manual:['Щебень']});
  const saved=records.get('site/day:2026-10-27:day').data;
  assert.equal(saved.values.m1.quantity,60,'объём взят из архива');
  assert.equal(saved.values.m2.quantity,7,'ручная цифра прораба не тронута');
});
test('маркер потерялся, но ячейки с origin line уже есть — сверяем с архивом',async()=>{
  const day={date:'2026-10-27',shift:'day',materialIds:['m1'],
    values:{m1:{quantity:23,direction:'По месту',origin:'line',sourceId:'line-1'}}};
  const {host,records,commits}=table(day);
  const result=await transferClosedLine(host,SHIFT,ARCHIVE);
  assert.deepEqual(result,{replaced:0,manual:[]});
  const saved=records.get('site/day:2026-10-27:day').data;
  assert.equal(saved.values.m1.quantity,60,'объём взят из архива');
  assert.deepEqual(saved.lineImports['line-1'],{materialId:'m1',volume:60},'перенос подтверждён');
  assert.ok(commits.includes('site/day:2026-10-27:day'));
});
// Реальный случай «Сетевая ул.»: живой синк оставил только маркер {mode:'live'},
// а ячейки потом стёрлись. Раньше закрытие упиралось в material-not-confirmed.
// Теперь метку без ячеек снимаем и переносим архив заново — смена закроется.
test('маркер без ячеек: перенос восстанавливается из архива, смена закрывается',async()=>{
  const day={date:'2026-10-27',shift:'day',materialIds:[],values:{},lineImports:{'line-1':{mode:'live'}}};
  const {host,records,commits}=table(day);
  const result=await transferClosedLine(host,SHIFT,ARCHIVE);
  assert.deepEqual(result,{replaced:0,manual:[]});
  const saved=records.get('site/day:2026-10-27:day').data;
  assert.equal(saved.values.m1.quantity,60,'объём восстановлен из архива');
  assert.deepEqual(saved.lineImports['line-1'],{materialId:'m1',volume:60});
  assert.ok(commits.includes('site/day:2026-10-27:day'));
});
test('без живого синка закрытие по-прежнему переносит объём один раз',async()=>{
  const day={date:'2026-10-27',shift:'day',materialIds:[],values:{},lineImports:{}};
  const {host,records,commits}=table(day);
  const result=await transferClosedLine(host,SHIFT,ARCHIVE);
  assert.deepEqual(result,{replaced:0,manual:[]});
  const saved=records.get('site/day:2026-10-27:day').data;
  assert.equal(saved.values.m1.quantity,60);
  assert.deepEqual(saved.lineImports['line-1'],{materialId:'m1',volume:60});
  assert.ok(commits.includes('site/day:2026-10-27:day'));
});
test('вторая смена на ту же дату заменяет день, а не складывает объёмы',async()=>{
  const day={date:'2026-10-27',shift:'day',materialIds:[],values:{},lineImports:{}};
  const {host,records}=table(day);
  const first=await transferClosedLine(host,SHIFT,ARCHIVE);
  assert.deepEqual(first,{replaced:0,manual:[]});
  const second=await transferClosedLine(host,{...SHIFT,id:'line-2'},ARCHIVE);
  assert.equal(second.replaced,1);
  assert.deepEqual(second.manual,[]);
  const saved=records.get('site/day:2026-10-27:day').data;
  assert.equal(saved.values.m1.quantity,60,'день равен работе одной смены');
  assert.deepEqual(Object.keys(saved.lineImports),['line-2'],'ключи остались только у второй смены');
});
