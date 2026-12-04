import test from 'node:test';
import assert from 'node:assert/strict';
import * as rules from '../src/bug-rules.mjs';
import {
  SCREENS,STATUSES,ARCHIVE_STATUSES,ACTIVE_STATUSES,CATEGORIES,CATEGORY_LABELS,checkBugBody,
  normalizeBugReport,normalizeBugOperation,bugRateLimit,isBugReporterAllowed
} from '../src/bug-rules.mjs';
// Отменённые имена проверяем через пространство модуля: именованный импорт
// несуществующего экспорта — ошибка загрузки, а не проверка.
const {bugReward,CATEGORY_COINS}=rules;

// 32 шестнадцатеричных знака — формат reportId из договора §5.
const ID='bug_'+'a1'.repeat(16);
const report=(patch={})=>({reportId:ID,screen:'line',message:'  Кнопка не работает  ',...patch});
const consoleEntry=i=>({t:'t'+i,s:'error',x:'текст '+i});

test('valid report is trimmed, keeps only known tech fields and starts with empty lists',()=>{
  const bug=normalizeBugReport(report({expected:'  Должно грузиться  ',screenTitle:' Линия ',tech:{version:'1.17.9',build:'de3f3c40',channel:'working-test',token:'секрет',online:true}}));
  assert.equal(bug.reportId,ID);
  assert.equal(bug.screen,'line');
  assert.equal(bug.message,'Кнопка не работает');
  assert.equal(bug.expected,'Должно грузиться');
  assert.equal(bug.screenTitle,'Линия');
  assert.deepEqual(bug.tech,{version:'1.17.9',build:'de3f3c40',channel:'working-test',online:true,console:[],net:[]});
  assert.equal(JSON.stringify(bug).includes('секрет'),false);
  assert.deepEqual(normalizeBugReport(report()).tech,{console:[],net:[]});
  // Вид жалобы по умолчанию — обычная; сбой приложения помечается отдельно.
  assert.equal(bug.kind,'complaint');
  assert.equal(normalizeBugReport(report({kind:'error'})).kind,'error');
  assert.throws(()=>normalizeBugReport(report({kind:'crash'})),{code:'invalid-bug-report'});
});

test('reportId, screen and message are checked against the contract bounds',()=>{
  for(const reportId of ['bug_'+'A'.repeat(32),'bug_'+'g'.repeat(32),'bug_'+'a'.repeat(31),'a1'.repeat(16),'',null])assert.throws(()=>normalizeBugReport(report({reportId})),{code:'invalid-bug-report'});
  assert.throws(()=>normalizeBugReport(report({screen:'unknown'})),{code:'invalid-bug-report'});
  for(const screen of SCREENS)assert.equal(normalizeBugReport(report({screen})).screen,screen);
  for(const message of ['абвг','   x   ',null,42,'x'.repeat(4001)])assert.throws(()=>normalizeBugReport(report({message})),{code:'invalid-bug-report'});
  assert.equal(normalizeBugReport(report({message:'12345'})).message,'12345');
  assert.equal(normalizeBugReport(report({message:'x'.repeat(4000)})).message.length,4000);
  assert.throws(()=>normalizeBugReport(report({expected:'x'.repeat(2001)})),{code:'invalid-bug-report'});
  assert.equal(normalizeBugReport(report({expected:'x'.repeat(2000)})).expected.length,2000);
  assert.throws(()=>normalizeBugReport(report({screenTitle:'x'.repeat(201)})),{code:'invalid-bug-report'});
  assert.throws(()=>normalizeBugReport(null),{code:'invalid-bug-report'});
  assert.throws(()=>normalizeBugReport([]),{code:'invalid-bug-report'});
  assert.throws(()=>normalizeBugReport(report({tech:[]})),{code:'invalid-bug-report'});
});

test('tech keeps only the documented fields and drops secrets',()=>{
  const tech=normalizeBugReport(report({tech:{version:'1.17.9',build:'de3f3c40',channel:'working-test',screen:'line',
    route:'/Samosval/wtest/',role:'master',ua:'Mozilla/5.0',viewport:'393x852',online:true,
    context:{shift:'объект «Асфальт», дневная',trucks:12,online:3},token:'секрет',password:'секрет',auth:'секрет'}})).tech;
  assert.deepEqual(Object.keys(tech).sort(),['build','channel','console','context','net','online','role','route','screen','ua','version','viewport']);
  assert.equal(JSON.stringify(tech).includes('секрет'),false);
  assert.equal(tech.online,true);
  assert.equal(normalizeBugReport(report({tech:{online:'да'}})).tech.online,undefined);
});

test('console keeps the last 40 entries with 500-char fields and known levels only',()=>{
  const many=Array.from({length:50},(_,i)=>consoleEntry(i));
  const {console:log}=normalizeBugReport(report({tech:{console:many}})).tech;
  assert.equal(log.length,40);
  assert.equal(log[0].t,'t10');
  const mixed=[{t:'a',s:'info',x:'не журнал'},{t:'b',s:'debug',x:'не журнал'},{t:'c',s:'error',x:'z'.repeat(900)},{notAnEntry:true},null,'строка'];
  const {console:kept}=normalizeBugReport(report({tech:{console:mixed}})).tech;
  assert.deepEqual(kept,[{t:'c',s:'error',x:'z'.repeat(500)}]);
  assert.deepEqual(normalizeBugReport(report({tech:{console:'нет'}})).tech.console,[]);
});

test('net keeps the last 20 requests, strips the query and normalizes the method',()=>{
  const many=Array.from({length:30},(_,i)=>({m:'post',p:'/api/v1/line/operations?token=secret',s:200+i,ms:10*i}));
  many.push({m:'GET',p:'/api/v1/bugs',s:999,ms:-1},{m:'GET',p:'/api/v1/bugs',s:'200',ms:1.5});
  const {net}=normalizeBugReport(report({tech:{net:many}})).tech;
  assert.equal(net.length,20);
  assert.equal(net[0].p,'/api/v1/line/operations');
  assert.equal(net[0].m,'POST');
  assert.equal(JSON.stringify(net).includes('secret'),false);
  assert.deepEqual(net.at(-1),{m:'GET',p:'/api/v1/bugs',s:null,ms:null});
});

test('a report over 32 KB is refused with 413',()=>{
  assert.throws(()=>normalizeBugReport(report({tech:{context:{blob:'x'.repeat(33000)}}})),{code:'invalid-bug-report',status:413});
  // Тело проверяется целиком: лишние поля, которые сервер отбросит, тоже в счёт.
  const body={...report(),junk:'x'.repeat(33000)};
  assert.throws(()=>checkBugBody(body),{code:'invalid-bug-report',status:413});
  assert.equal(checkBugBody({reportId:ID,screen:'line',message:'текст жалобы'}).reportId,ID);
});

// Решение владельца 02.12.2026: ставка монет зависит от категории жалобы.
// Критическая ошибка — всегда 50, баг — 2…20, предложение — до 10 и только
// Монет за жалобы больше нет (решение владельца 02.12.2026): жалоба — работа,
// а не игра. Проверяем, что отмена полная и обратно не просочилась.
test('coins are gone: no reward function, no coin table, category stays',()=>{
  assert.deepEqual([...CATEGORIES],['bug','suggestion','critical']);
  assert.equal(CATEGORY_LABELS.critical,'критическая ошибка');
  assert.equal(bugReward,undefined,'начисления монет быть не должно');
  assert.equal(CATEGORY_COINS,undefined,'таблицы монет быть не должно');
});

// Путь жалобы: проверка → разбор → работа → решение владельца → выпуск,
// плюс архив отдельной веткой. Старые статусы остаются ради истории.
test('statuses cover the work path and keep old ones for the archive',()=>{
  for(const name of ['new','mulling','checking','checked','analysis','working','ready','released','archived'])
    assert.ok(STATUSES.includes(name),`нет статуса ${name}`);
  // Буфер обдумывания (решение владельца 02.12.2026): пока модель не поняла
  // жалобу, она в 'mulling' и не видна в обычных действиях, но в счётчиках и
  // фильтре админки учитывается.
  assert.ok(ACTIVE_STATUSES.includes('mulling'),'mulling — активный статус, а не архив');
  for(const name of ['fixed','rejected','duplicate'])
    assert.ok(ARCHIVE_STATUSES.includes(name),`старый статус ${name} должен считаться архивом`);
  assert.ok(ARCHIVE_STATUSES.includes('archived'));
  for(const name of ACTIVE_STATUSES)assert.ok(!ARCHIVE_STATUSES.includes(name),`${name} не может быть в архиве`);
});

test('rate limit is 20 per hour for the admin and 5 for everyone else',()=>{
  assert.deepEqual(bugRateLimit('admin'),{limit:20,windowMs:3600000});
  for(const role of ['master','foreman','viewer',undefined])assert.deepEqual(bugRateLimit(role),{limit:5,windowMs:3600000});
});

test('the reporter right is personal: admin or profile.bugReport',()=>{
  assert.equal(isBugReporterAllowed({role:'admin',profile:{}}),true);
  assert.equal(isBugReporterAllowed({role:'master',profile:{bugReport:true}}),true);
  assert.equal(isBugReporterAllowed({role:'master',profile:{bugReport:'true'}}),false);
  assert.equal(isBugReporterAllowed({role:'foreman',profile:{}}),false);
  assert.equal(isBugReporterAllowed(null),false);
});

test('admin operations normalize by type and refuse out-of-range values',()=>{
  // Новые действия: без формы (на анализ, запуск, выпуск, сделано) и с
  // замечанием (доработка, отказ, дубль).
  assert.deepEqual(normalizeBugOperation({id:'op1',type:'bug.launch',reportId:ID}),
    {id:'op1',type:'bug.launch',reportId:ID,note:''});
  assert.deepEqual(normalizeBugOperation({id:'op1a',type:'bug.analyze',reportId:ID}),
    {id:'op1a',type:'bug.analyze',reportId:ID,note:''});
  assert.deepEqual(normalizeBugOperation({id:'op1b',type:'bug.release',reportId:ID}),
    {id:'op1b',type:'bug.release',reportId:ID,note:''});
  assert.deepEqual(normalizeBugOperation({id:'op1c',type:'bug.rework',reportId:ID,note:'  добавь тест  '}),
    {id:'op1c',type:'bug.rework',reportId:ID,note:'добавь тест'});
  assert.deepEqual(normalizeBugOperation({id:'op1d',type:'bug.done',reportId:ID,note:'сделано в 1.17.13'}),
    {id:'op1d',type:'bug.done',reportId:ID,note:'сделано в 1.17.13'});
  assert.deepEqual(normalizeBugOperation({id:'op2',type:'bug.reject',reportId:ID,note:'  не баг  '}),
    {id:'op2',type:'bug.reject',reportId:ID,note:'не баг'});
  // Старое имя поля `reason` принимаем: телефоны могли закэшировать прошлую админку.
  assert.equal(normalizeBugOperation({id:'op2b',type:'bug.reject',reportId:ID,reason:'не баг'}).note,'не баг');
  // «Отменить жалобу» (решение владельца 02.12.2026): причина необязательна —
  // жалоба просто уходит в архив, поэтому пустая заметка допустима.
  assert.deepEqual(normalizeBugOperation({id:'op2c',type:'bug.cancel',reportId:ID}),
    {id:'op2c',type:'bug.cancel',reportId:ID,note:''});
  assert.deepEqual(normalizeBugOperation({id:'op2d',type:'bug.cancel',reportId:ID,note:'  передумали  '}),
    {id:'op2d',type:'bug.cancel',reportId:ID,note:'передумали'});
  const other='bug_'+'b2'.repeat(16);
  assert.deepEqual(normalizeBugOperation({id:'op3',type:'bug.duplicate',reportId:ID,duplicateOf:other}),
    {id:'op3',type:'bug.duplicate',reportId:ID,note:'',duplicateOf:other});
  // Админка показывает номер жалобы, а не reportId: ссылку принимаем и числом.
  for(const [raw,expected] of [['12','12'],[' №12 ','12'],['#7','7']])
    assert.equal(normalizeBugOperation({id:'op3',type:'bug.duplicate',reportId:ID,duplicateOf:raw}).duplicateOf,expected);
  assert.deepEqual(normalizeBugOperation({id:'op4',type:'bug.rescore',reportId:ID,valueScore:5}),
    {id:'op4',type:'bug.rescore',reportId:ID,valueScore:5});
  // Возврат из архива без замечания: поля note у него нет вовсе.
  assert.deepEqual(normalizeBugOperation({id:'op5',type:'bug.restore',reportId:ID}),
    {id:'op5',type:'bug.restore',reportId:ID});
  for(const patch of [
    {type:'bug.close'},{type:'bug.fix'},{id:'a/b'},{id:'a'.repeat(129)},{reportId:'bug_'+'c'.repeat(31)},
    {valueScore:6},{valueScore:-1},{valueScore:1.5},{valueScore:'3'}
  ])assert.throws(()=>normalizeBugOperation({id:'ok',type:'bug.rescore',reportId:ID,valueScore:1,...patch}),{code:'invalid-bug-operation'});
  // Замечание — только строка: число или объект вместо текста не принимаем.
  for(const bad of [42,{},[]])
    assert.throws(()=>normalizeBugOperation({id:'ok',type:'bug.done',reportId:ID,note:bad}),{code:'invalid-bug-operation'});
  // Замечание ограничено 1000 знаками — столько же вводит админка.
  assert.equal(normalizeBugOperation({id:'rej',type:'bug.reject',reportId:ID,note:'x'.repeat(1000)}).note.length,1000);
  assert.throws(()=>normalizeBugOperation({id:'rej',type:'bug.reject',reportId:ID,note:'x'.repeat(1001)}),{code:'invalid-bug-operation'});
  // Отказ без причины не принимаем: «не баг» без объяснения ничего не сообщает.
  assert.throws(()=>normalizeBugOperation({id:'rej',type:'bug.reject',reportId:ID}),{code:'invalid-bug-operation'});
  assert.throws(()=>normalizeBugOperation({id:'rej',type:'bug.reject',reportId:ID,note:'   '}),{code:'invalid-bug-operation'});
  // Комментарий владельца (решение владельца 02.12.2026): служба перечитывает
  // жалобу с его учётом, поэтому пустой текст не принимаем, предел тот же — 1000.
  assert.deepEqual(normalizeBugOperation({id:'op6',type:'bug.comment',reportId:ID,note:'  добавь подпись  '}),
    {id:'op6',type:'bug.comment',reportId:ID,note:'добавь подпись'});
  assert.throws(()=>normalizeBugOperation({id:'op6',type:'bug.comment',reportId:ID}),{code:'invalid-bug-operation'});
  assert.throws(()=>normalizeBugOperation({id:'op6',type:'bug.comment',reportId:ID,note:'   '}),{code:'invalid-bug-operation'});
  assert.equal(normalizeBugOperation({id:'op6',type:'bug.comment',reportId:ID,note:'x'.repeat(1000)}).note.length,1000);
  assert.throws(()=>normalizeBugOperation({id:'op6',type:'bug.comment',reportId:ID,note:'x'.repeat(1001)}),{code:'invalid-bug-operation'});
  for(const duplicateOf of [ID,'нет','0','12x',undefined])
    assert.throws(()=>normalizeBugOperation({id:'dup',type:'bug.duplicate',reportId:ID,duplicateOf}),{code:'invalid-bug-operation'});
  assert.throws(()=>normalizeBugOperation(null),{code:'invalid-bug-operation'});
  assert.ok(STATUSES.includes('released'));
  assert.ok(!STATUSES.includes('fixed')===false,'старые статусы остаются ради истории');
});

// План на будущее (договор docs/bug-report-20261201.md, раздел 9): сообщение с
// галочкой «это не жалоба, а план на будущее» — третий вид, а не жалоба.
// Хранилище кладёт его в ту же таблицу (квитанции, право 🐞 и ограничение
// частоты достаются бесплатно), но в поток жалоб он не попадает.
test('вид plan принимается, неизвестный вид — нет',()=>{
  const bug=normalizeBugReport(report({kind:'plan',message:'Хочу липкую шапку'}));
  assert.equal(bug.kind,'plan');
  assert.throws(()=>normalizeBugReport(report({kind:'plan2'})),{code:'invalid-bug-report'});
});

// Операции плана адресуются пунктом плана, а не жалобой: «Приступить» создаёт
// из пункта задачу, «убрать» закрывает пункт с причиной. reportId у них нет —
// иначе админка могла бы прислать жалобу вместо пункта и операция ушла бы не
// туда.
test('операции плана адресуются пунктом, а не жалобой',()=>{
  const ITEM='plan_'+'b'.repeat(32);
  assert.deepEqual(normalizeBugOperation({id:'op_1',type:'plan.start',itemId:ITEM}),
    {id:'op_1',type:'plan.start',itemId:ITEM,note:''});
  assert.deepEqual(normalizeBugOperation({id:'op_2',type:'plan.drop',itemId:ITEM,note:'  решили не делать '}),
    {id:'op_2',type:'plan.drop',itemId:ITEM,note:'решили не делать'});
  // Без itemId или с чужим форматом операция бессмысленна.
  assert.throws(()=>normalizeBugOperation({id:'op_1',type:'plan.start',reportId:ID}),{code:'invalid-bug-operation'});
  assert.throws(()=>normalizeBugOperation({id:'op_1',type:'plan.start'}),{code:'invalid-bug-operation'});
  assert.throws(()=>normalizeBugOperation({id:'op_1',type:'plan.drop',itemId:'plan_zzz',note:'причина'}),{code:'invalid-bug-operation'});
  // Убрать пункт без причины нельзя: свёрнутый список должен объяснять, почему
  // пожелание не делают (план только копится, строка остаётся навсегда).
  assert.throws(()=>normalizeBugOperation({id:'op_1',type:'plan.drop',itemId:ITEM}),{code:'invalid-bug-operation'});
  assert.throws(()=>normalizeBugOperation({id:'op_1',type:'plan.drop',itemId:ITEM,note:'   '}),{code:'invalid-bug-operation'});
});

// Жалоба №47 (04.12.2026): к жалобе прикладывается скриншот — только картинка
// data URL и не больше 20 КБ. Всё остальное (javascript:, чужой адрес, гигантская
// строка) — отказ, а не «сохраним как есть»: админка ставит это в src картинки.
test('скриншот жалобы: картинка data URL принимается, скрипт и перебор — нет',()=>{
  const shot='data:image/jpeg;base64,'+'A'.repeat(2000);
  const bug=normalizeBugReport(report({tech:{version:'1.17.67',shot,shotNote:'обведено вручную'}}));
  assert.equal(bug.tech.shot,shot);
  assert.equal(bug.tech.shotNote,'обведено вручную');
  assert.equal(normalizeBugReport(report({tech:{shot:'data:image/png;base64,'+'A'.repeat(100)}})).tech.shot,
    'data:image/png;base64,'+'A'.repeat(100));
  assert.throws(()=>normalizeBugReport(report({tech:{shot:'javascript:alert(1)'}})),{code:'invalid-bug-report'});
  assert.throws(()=>normalizeBugReport(report({tech:{shot:'data:text/html;base64,PHNjcmlwdD4='}})),{code:'invalid-bug-report'});
  assert.throws(()=>normalizeBugReport(report({tech:{shot:'data:image/jpeg;base64,'+'A'.repeat(21000)}})),{code:'invalid-bug-report'});
  // Пустой снимок — это «без снимка», а не ошибка.
  assert.equal(normalizeBugReport(report({tech:{shot:''}})).tech.shot,undefined);
});
