import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {transferClosedLine} from '../../working-test/tabel-v2/material-transfer.mjs';
import * as D from '../../working-test/tabel-v2/table-domain.mjs';

// Минимальный контекст действующего 15-shifts.js без старого Firebase-фикстура:
// закрытию нужны только состояние смены, подтверждение, права и серверный вызов.
function closeContext(closeShiftOnServer) {
  const errors = [], toasts = [], confirms = [], calls = [];
  const ctx = {
    state: {shift: {id: 's1', isActive: true, objectId: 'o1', objectName: 'Object', startDate: '25.10.2026'}},
    settings: {},
    refs: {},
    window: {},
    document: {getElementById: () => ({textContent: '', disabled: false})},
    appConfirm: async text => { confirms.push(text); return true; },
    appNotice: message => errors.push(message),
    showError: message => errors.push(message),
    showToastEl: message => toasts.push(message),
    hasPermission: () => true,
    offlinePendingCount: () => 0,
    getUserName: () => 'Operator',
    nowDateStr: () => '25.10.2026',
    isNasRuntime: () => true,
    nasCloseCurrentShift: async id => { calls.push(id); return closeShiftOnServer(calls.length); },
    // Модуль сам считает очередь офлайн-журнала; даём ему пустое хранилище.
    currentUid: 'operator',
    WORKSPACE_ID: 'test',
    firebaseConfig: {projectId: 'samosval-offline'},
    nasStorageScope: () => 'test',
    localStorage: {getItem: () => null, setItem() {}, removeItem() {}, key: () => null, length: 0},
    navigator: {onLine: true},
    console: {error() {}, warn() {}},
    Date, Math, Map, Set, JSON, setTimeout, clearTimeout,
  };
  vm.createContext(ctx);
  // Путь от самого файла проверки, а не от текущего каталога: иначе запуск не
  // из корня репозитория падал бы с ENOENT и выглядел как поломка продукта.
  vm.runInContext(readFileSync(new URL('../../working-test/source/core/15-shifts.js', import.meta.url), 'utf8'), ctx);
  return {ctx, errors, toasts, confirms, calls};
}

// Firebase-путь закрытия смены удалён из действующей линии (очистка 23.11.2026):
// closeShift() больше не пишет архив и не чистит строки сам, а поручает закрытие
// серверу (nasCloseCurrentShift) и переводит серверные коды в понятный текст.
// Прежняя проверка (архив → перенос материала → очистка → повтор) относилась к
// удалённому пути; её серверный эквивалент — server/tests/shift-close.test.mjs.
// Здесь закреплён фактический договор действующего модуля: один вызов сервера,
// смена не меняется при отказе, понятный текст ошибки, повтор закрывает.
test('actual close delegates to the server close, keeps the shift on failure and retries once', async () => {
  const run = closeContext(attempt => {
    if (attempt === 1) throw Object.assign(Error('api-http-409'), {serverCode: 'material-not-confirmed'});
  });
  await run.ctx.closeShift();
  assert.deepEqual(run.calls, ['s1'], 'закрытие обязано идти на сервер с id действующей смены');
  assert.equal(run.errors.at(-1), 'Материал смены ещё не перенесён в табель. Нажмите «Закрыть смену» ещё раз — приложение перенесёт объёмы и завершит закрытие.');
  assert.equal(run.ctx.state.shift.isActive, true, 'неудачное закрытие не трогает смену');
  assert.equal(run.ctx.state.shift.closing, undefined, 'клиент не выставляет закрытие сам');
  await run.ctx.closeShift();
  assert.deepEqual(run.calls, ['s1', 's1'], 'повтор после отказа делает ровно один новый вызов');
  assert.equal(run.toasts.at(-1), 'Смена закрыта');
  assert.deepEqual(run.confirms, ['Закрыть смену?', 'Закрыть смену?']);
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
