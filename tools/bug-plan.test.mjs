import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

import {
  ingestReport, mergeDecision, planReport, planListText, parsePlanCli, planStatusChanges,
} from './bug-plan.mjs';
import {planItemTitle} from '../server/src/bug-plan.mjs';

// Служба плана на будущее (договор docs/bug-report-20261201.md, раздел 9):
// сообщение с галочкой «это не жалоба, а план на будущее» либо дополняет
// записанный пункт, либо заводит новый. Базы и сети в тестах нет: база
// подменяется записывающим клиентом, модель — функцией ask.
const report=(over={})=>({reportId:'bug_'+'a'.repeat(32),number:7,uid:'u_1',authorName:'Илья',
  message:'Хочу липкую шапку в табеле',screen:'tabel',screenTitle:'Таблица',at:'2026-12-02T10:00:00.000Z',...over});

// Клиент базы, который ничего не хранит, но помнит запросы: служба обязана
// сделать UPDATE пункта и UPDATE сообщения — по ним и видно решение.
const fakeClient=()=>{
  const queries=[];
  return {queries,query:async(sql,params)=>{queries.push({sql,params});return {rows:[],rowCount:1};}};
};
const asks=()=>{
  const calls=[];
  const ask=async(items,current)=>{calls.push({items,message:current.message});return '{"action":"new","title":"Липкая шапка","detail":"Чтобы шапка не уезжала","screen":"tabel"}';};
  return {ask,calls};
};

test('почти дословный повтор вливается без вопроса модели',async()=>{
  const items=[{number:1,item_id:'plan_'+'a'.repeat(32),title:'Липкая шапка',status:'planned',screen:'tabel',sources:[{text:'Хочу липкую шапку в табеле'}]}];
  const client=fakeClient();
  const {ask,calls}=asks();
  const result=await ingestReport(client,report({message:'хочу липкую шапку в табеле!'}),{items,ask});
  assert.equal(result.decision.action,'merge');
  assert.equal(result.decision.item,1);
  assert.equal(calls.length,0,'модель спрашивать не нужно');
  // Сообщение дописано в sources пункта и помечено обработанным: повторный
  // проход таймера не вольёт его второй раз.
  const sourceUpdate=client.queries.find(q=>/UPDATE bug_plan_items/.test(q.sql));
  assert.ok(sourceUpdate,'нет записи источника в пункт');
  assert.ok(/sources=sources\|\|/.test(sourceUpdate.sql));
  const markUpdate=client.queries.find(q=>/UPDATE bug_reports SET plan_state/.test(q.sql));
  assert.ok(markUpdate,'сообщение не помечено обработанным');
  assert.ok(markUpdate.params.includes('merged'),'состояние сообщения не merged');
});

test('модель молчит — сообщение становится пунктом с текстом автора',async()=>{
  const client=fakeClient();
  const result=await ingestReport(client,report({message:'Своя иконка для iPhone\nи тёмная тема'}),{
    items:[],ask:async()=>{throw new Error('шлюз ответил 502');}});
  assert.equal(result.decision.action,'new');
  assert.equal(result.decision.title,'Своя иконка для iPhone');
  assert.equal(result.decision.title,planItemTitle('Своя иконка для iPhone\nи тёмная тема'));
  // Пункт создан: item_id формата plan_<32 hex> и текст автора целиком.
  const insert=client.queries.find(q=>/INSERT INTO bug_plan_items/.test(q.sql));
  assert.ok(insert,'пункт не создан');
  assert.match(insert.params[1],/^plan_[a-f0-9]{32}$/);
  assert.ok(insert.params.some(value=>String(value).includes('и тёмная тема')),'текст автора потерялся');
});

test('пункт в работе не переписывается',async()=>{
  const items=[{number:2,item_id:'plan_'+'b'.repeat(32),title:'Липкая шапка',status:'working',screen:'tabel',sources:[{text:'Хочу липкую шапку'}]}];
  const client=fakeClient();
  const result=await ingestReport(client,report({message:'И ещё чтобы шапка была липкой в табеле'}),{
    items,ask:async()=>'{"action":"merge","item":2,"title":"Липкая шапка"}'});
  assert.equal(result.decision.action,'new');
  assert.equal(result.decision.near,2);
  // Идущая задача не меняется: ни источников, ни заголовка у пункта 2.
  const touched=client.queries.filter(q=>/UPDATE bug_plan_items/.test(q.sql)&&/WHERE .*item_id=\$2/.test(q.sql)&&q.params.includes('plan_2'));
  assert.equal(touched.length,0,'пункт в работе переписан');
});

test('ответ модели «new» даёт пункт с её формулировкой',async()=>{
  const decision=mergeDecision(report(),[],
    '```json\n{"action":"new","title":"Своя иконка","detail":"На iPhone","screen":"tabel"}\n```');
  assert.equal(decision.action,'new');
  assert.equal(decision.title,'Своя иконка');
  assert.equal(decision.detail,'На iPhone');
  assert.equal(decision.screen,'tabel');
  assert.equal(decision.near,null);
});

test('мусор вместо ответа — новый пункт, ничего не теряется',()=>{
  for(const answer of [null,'не json','{"action":"merge","item":9}','']){
    const decision=mergeDecision(report({message:'Печать листка сразу после смены'}),[{number:1,title:'Липкая шапка'}],answer);
    assert.equal(decision.action,'new',String(answer));
    assert.equal(decision.title,'Печать листка сразу после смены');
  }
});

test('журнал плана: пункты по порядку, у сделанных — дата',()=>{
  const text=planReport({items:[
    {number:1,title:'Липкая шапка',status:'planned',screen:'tabel',sources:[{author_name:'Илья',at:'2026-12-02T10:00:00.000Z'}]},
    {number:2,title:'Печать листка',status:'working',screen:'report',task_number:14,sources:[]},
    {number:3,title:'Своя иконка',status:'done',screen:'other',task_number:15,sources:[],updated_at:'2026-12-02T12:00:00.000Z'},
  ]});
  assert.match(text,/^# План на будущее/m);
  assert.match(text,/1\. Липкая шапка/);
  assert.match(text,/2\. Печать листка.*в работе.*№14/);
  assert.match(text,/3\. Своя иконка.*сделано/);
});

test('--list печатает номер, статус, задачу и число сообщений',()=>{
  const text=planListText({items:[
    {number:1,title:'Липкая шапка',status:'planned',sources:[{text:'а'},{text:'б'}]},
    {number:2,title:'Печать листка',status:'working',task_number:14,sources:[]},
  ]});
  assert.match(text,/1\. Липкая шапка — записан · 2 сообщения/);
  assert.match(text,/2\. Печать листка — в работе · №14 · 0 сообщений/);
});

test('команды службы разбираются без сюрпризов',()=>{
  assert.deepEqual(parsePlanCli([]),{mode:'once'});
  assert.deepEqual(parsePlanCli(['--once']),{mode:'once'});
  assert.deepEqual(parsePlanCli(['--list']),{mode:'list'});
  assert.deepEqual(parsePlanCli(['--report']),{mode:'report'});
  assert.deepEqual(parsePlanCli(['--start','3']),{mode:'start',number:3});
  assert.deepEqual(parsePlanCli(['--start','0']),{error:'номер пункта должен быть целым числом больше нуля'});
  assert.deepEqual(parsePlanCli(['--start']),{error:'после --start нужен номер пункта'});
  assert.deepEqual(parsePlanCli(['--что-то']),{error:'неизвестная команда: --что-то'});
});

test('статус пункта догоняет статус задачи',()=>{
  const items=[
    {item_id:'plan_a',number:1,status:'working',task_report_id:'bug_1',task_status:'released'},
    {item_id:'plan_b',number:2,status:'working',task_report_id:'bug_2',task_status:'archived'},
    {item_id:'plan_c',number:3,status:'working',task_report_id:'bug_3',task_status:'checking'},
    // Убранный пункт не воскресает: владелец уже решил, что этого не будет.
    {item_id:'plan_d',number:4,status:'dropped',task_report_id:'bug_4',task_status:'released'},
    // Пункт без задачи не трогаем: догонять нечего.
    {item_id:'plan_e',number:5,status:'planned'},
  ];
  assert.deepEqual(planStatusChanges(items),[
    {item_id:'plan_a',number:1,status:'done'},
    {item_id:'plan_b',number:2,status:'planned'},
  ]);
});

test('пожелание не берут ни разборщик, ни служба работы',()=>{
  // Пожелание — не жалоба (договор §9). Если бы эти выборки не исключали
  // kind='plan', разборщик искал бы причину поломки в «хочу вот так», а
  // служба работы поднимала бы сессию по пожеланию.
  const read=name=>readFileSync(new URL(`./${name}`,import.meta.url),'utf8');
  assert.match(read('bug-work.mjs'),/AND b\.kind<>'plan'/);
  assert.match(read('bug-diagnose.mjs'),/AND kind<>'plan'/);
});
