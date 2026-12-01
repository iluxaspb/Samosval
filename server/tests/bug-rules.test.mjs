import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SCREENS,STATUSES,CATEGORIES,CATEGORY_COINS,CATEGORY_LABELS,checkBugBody,
  normalizeBugReport,normalizeBugOperation,bugReward,bugRateLimit,isBugReporterAllowed
} from '../src/bug-rules.mjs';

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
// когда его зачли (начисление идёт при статусе «исправлена»).
test('coins depend on category: critical 50, bug 2…20, suggestion up to 10',()=>{
  assert.deepEqual([...CATEGORIES],['bug','suggestion','critical']);
  assert.equal(CATEGORY_LABELS.critical,'критическая ошибка');
  for(const score of [0,1,2,3,4,5])assert.equal(bugReward(score,'critical'),50);
  for(const [score,coins] of [[0,0],[1,2],[2,5],[3,10],[4,15],[5,20]])assert.equal(bugReward(score,'bug'),coins);
  for(const [score,coins] of [[0,0],[1,2],[2,4],[3,6],[4,8],[5,10]])assert.equal(bugReward(score,'suggestion'),coins);
  // Жалобы без категории (до миграции 040) считаются багами.
  for(const [score,coins] of [[1,2],[5,20]])assert.equal(bugReward(score),coins);
  assert.equal(bugReward(5,'unknown'),20,'неизвестная категория — как баг');
  for(const bad of [-1,6,1.5,'3',null,undefined])assert.equal(bugReward(bad,'bug'),0);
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
  assert.deepEqual(normalizeBugOperation({id:'op1',type:'bug.fix',reportId:ID,valueScore:3,fixVersion:' 1.17.9 '}),
    {id:'op1',type:'bug.fix',reportId:ID,valueScore:3,fixVersion:'1.17.9'});
  assert.deepEqual(normalizeBugOperation({id:'op2',type:'bug.reject',reportId:ID,reason:'  не баг  '}),
    {id:'op2',type:'bug.reject',reportId:ID,reason:'не баг'});
  const other='bug_'+'b2'.repeat(16);
  assert.deepEqual(normalizeBugOperation({id:'op3',type:'bug.duplicate',reportId:ID,duplicateOf:other}),
    {id:'op3',type:'bug.duplicate',reportId:ID,duplicateOf:other});
  // Админка показывает номер жалобы, а не reportId: ссылку принимаем и числом.
  for(const [raw,expected] of [['12','12'],[' №12 ','12'],['#7','7']])
    assert.equal(normalizeBugOperation({id:'op3',type:'bug.duplicate',reportId:ID,duplicateOf:raw}).duplicateOf,expected);
  assert.deepEqual(normalizeBugOperation({id:'op4',type:'bug.rescore',reportId:ID,valueScore:5}),
    {id:'op4',type:'bug.rescore',reportId:ID,valueScore:5});
  for(const patch of [
    {type:'bug.close'},{id:'a/b'},{id:'a'.repeat(129)},{reportId:'bug_'+'c'.repeat(31)},
    {valueScore:6},{valueScore:-1},{valueScore:1.5},{valueScore:'3'},
    {fixVersion:'x'.repeat(41)}
  ])assert.throws(()=>normalizeBugOperation({id:'ok',type:'bug.fix',reportId:ID,valueScore:1,...patch}),{code:'invalid-bug-operation'});
  // Причина отказа ограничена 1000 знаками — столько же вводит админка.
  assert.equal(normalizeBugOperation({id:'rej',type:'bug.reject',reportId:ID,reason:'x'.repeat(1000)}).reason.length,1000);
  assert.throws(()=>normalizeBugOperation({id:'rej',type:'bug.reject',reportId:ID,reason:'x'.repeat(1001)}),{code:'invalid-bug-operation'});
  assert.throws(()=>normalizeBugOperation({id:'rej',type:'bug.reject',reportId:ID,reason:42}),{code:'invalid-bug-operation'});
  for(const duplicateOf of [ID,'нет','0','12x',undefined])
    assert.throws(()=>normalizeBugOperation({id:'dup',type:'bug.duplicate',reportId:ID,duplicateOf}),{code:'invalid-bug-operation'});
  assert.throws(()=>normalizeBugOperation(null),{code:'invalid-bug-operation'});
  assert.deepEqual(STATUSES,['new','checking','checked','fixed','rejected','duplicate']);
});
