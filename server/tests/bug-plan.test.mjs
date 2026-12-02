import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAN_STATUSES, PLAN_TITLE_MAX, PLAN_DETAIL_MAX, planItemTitle, planSourcesEntry,
  parsePlanAnswer, planPrompt, planItemStatusFromTask,
} from '../src/bug-plan.mjs';

// Чистые правила плана на будущее (договор docs/bug-report-20261201.md,
// раздел 9): базы и сети здесь нет. Проверяем то, на что опираются служба
// плана (tools/bug-plan.mjs) и карточка админки: заголовок пункта, запись
// источника, разбор ответа модели и перевод статуса задачи в статус пункта.
const MESSAGE='Хочу липкую шапку в табеле';

test('пункт: заголовок — одна строка, обрезка по слову, без хвостовых знаков',()=>{
  assert.equal(planItemTitle('  Хочу липкую шапку\nи чтобы не сворачивалась '),'Хочу липкую шапку');
  assert.equal(planItemTitle('Своя иконка!'),'Своя иконка');
  assert.equal(planItemTitle('\n\n'),'');
  assert.equal(planItemTitle(null),'');
  const long=planItemTitle('слово '.repeat(40));
  assert.ok(long.length<=PLAN_TITLE_MAX,`длина ${long.length}`);
  assert.ok(long.endsWith('слово')||long.endsWith('слово…'),long);
  // Ровно по пределу — обрезки нет: «…» появляется только когда текст не влез.
  const exact='я'.repeat(PLAN_TITLE_MAX);
  assert.equal(planItemTitle(exact),exact);
});

test('пункт: источник сообщения записывается по договору',()=>{
  const reportId='bug_'+'a'.repeat(32);
  assert.deepEqual(
    planSourcesEntry({reportId,number:7,uid:'u_1',authorName:'Илья',message:'  Хочу липкую шапку  ',at:'2026-12-02T10:00:00.000Z'}),
    {report_id:reportId,number:7,uid:'u_1',author_name:'Илья',text:'Хочу липкую шапку',at:'2026-12-02T10:00:00.000Z'});
  // Пустые поля не превращаются в undefined: jsonb-массив читает карточка,
  // и ей не нужны проверки на каждое поле.
  const empty=planSourcesEntry({reportId,number:1});
  assert.equal(empty.uid,'');
  assert.equal(empty.author_name,'');
  assert.equal(empty.text,'');
});

test('ответ модели: merge только на существующий пункт',()=>{
  assert.deepEqual(parsePlanAnswer('{"action":"merge","item":3,"title":"Липкая шапка"}',{itemCount:3}),
    {action:'merge',item:3,title:'Липкая шапка',why:''});
  assert.deepEqual(parsePlanAnswer('{"action":"merge","item":1,"why":"та же шапка"}',{itemCount:3}),
    {action:'merge',item:1,title:null,why:'та же шапка'});
  // Номер вне списка — не повод вливать в чужой пункт: ответ считается мусором.
  assert.equal(parsePlanAnswer('{"action":"merge","item":9}',{itemCount:3}),null);
  assert.equal(parsePlanAnswer('{"action":"merge","item":0}',{itemCount:3}),null);
  assert.equal(parsePlanAnswer('{"action":"merge"}',{itemCount:3}),null);
  assert.equal(parsePlanAnswer('не json',{itemCount:3}),null);
  assert.equal(parsePlanAnswer('',{itemCount:3}),null);
  const fresh=parsePlanAnswer('```json\n{"action":"new","title":"Своя иконка","detail":"На iPhone","screen":"tabel"}\n```',{itemCount:0});
  assert.equal(fresh.action,'new');
  assert.equal(fresh.title,'Своя иконка');
  assert.equal(fresh.detail,'На iPhone');
  assert.equal(fresh.screen,'tabel');
  // Новый пункт без заголовка создать не из чего — это мусор, а не пункт «».
  assert.equal(parsePlanAnswer('{"action":"new","detail":"что-то"}',{itemCount:0}),null);
  assert.equal(parsePlanAnswer('{"action":"drop","item":1}',{itemCount:3}),null);
  const longDetail=parsePlanAnswer(JSON.stringify({action:'new',title:'Пункт',detail:'я'.repeat(PLAN_DETAIL_MAX+50)}),{itemCount:0});
  assert.equal(longDetail.detail.length,PLAN_DETAIL_MAX);
});

test('статус пункта из статуса задачи',()=>{
  assert.equal(planItemStatusFromTask('working'),'working');
  assert.equal(planItemStatusFromTask('released'),'done');
  assert.equal(planItemStatusFromTask('archived'),'planned');
  // Задача ещё идёт (разбор, проверка, ждёт решения) — пункт уже в работе:
  // второй раз «Приступить» нажимать нельзя.
  for(const status of ['new','mulling','checking','checked','analysis','ready'])assert.equal(planItemStatusFromTask(status),'working',status);
  assert.equal(planItemStatusFromTask(undefined),'working');
  assert.deepEqual(PLAN_STATUSES,['planned','working','done','dropped']);
});

test('подсказка модели: пункты, новый текст и требование строгого JSON',()=>{
  const prompt=planPrompt({items:[{number:1,title:'Липкая шапка',screen:'tabel'},{number:2,title:'Печать листка',screen:null}],
    message:MESSAGE,screenTitle:'Таблица',files:['working-test/tabel-v2/grid.mjs']});
  assert.match(prompt,/1\. Липкая шапка/);
  assert.match(prompt,/2\. Печать листка/);
  assert.ok(prompt.includes(MESSAGE));
  assert.match(prompt,/Таблица/);
  assert.match(prompt,/working-test\/tabel-v2\/grid\.mjs/);
  assert.match(prompt,/"action":"merge"/);
  assert.match(prompt,/"action":"new"/);
  // Пустой план — тоже законный вход: служба спрашивает модель про первый пункт.
  assert.match(planPrompt({items:[],message:MESSAGE}),/"action":"new"/);
});
