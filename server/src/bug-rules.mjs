import {fail,map} from './tabel-access.mjs';
// Чистые правила жалоб об ошибке (кнопка 🐞, договор docs/bug-report-20261201.md,
// разделы 2, 3, 5). Здесь нет базы: только проверка и обрезка входных данных,
// чтобы одинаковая ошибка не разъезжалась между маршрутом и хранилищем.
export const SCREENS=Object.freeze(['line','report','archive','trucks','analytics','backup','admin','tabel','other']);
export const KINDS=Object.freeze(['complaint','error']);
export const STATUSES=Object.freeze(['new','checking','checked','fixed','rejected','duplicate']);
// Категории жалоб (решение владельца 02.12.2026): баг, предложение,
// критическая ошибка. Ставит только служба проверки, человек не выбирает.
export const CATEGORIES=Object.freeze(['bug','suggestion','critical']);
export const CATEGORY_LABELS=Object.freeze({bug:'баг',suggestion:'предложение',critical:'критическая ошибка'});
// Монеты за жалобу (договор §5, решение владельца 02.12.2026): ставка зависит
// от категории и ценности. Критическая ошибка — всегда 50: она мешает работе
// целиком, торговаться не о чем. Баг — 2…20 по ценности, предложение — до 10 и
// только когда его зачли (монеты начисляются при статусе «исправлена»).
export const CATEGORY_COINS=Object.freeze({
  critical:{0:50,1:50,2:50,3:50,4:50,5:50},
  bug:{0:0,1:2,2:5,3:10,4:15,5:20},
  suggestion:{0:0,1:2,2:4,3:6,4:8,5:10},
});
const REPORT_ID=/^bug_[a-f0-9]{32}$/;
// Ссылка на жалобу-дубль: внутренний reportId или номер для человека («12»).
const DUPLICATE_REF=/^(bug_[a-f0-9]{32}|[1-9]\d{0,8})$/;
// В журнал приложения попадают только эти виды записей (договор §3): отладка и
// информационные строки жалобе не нужны и только раздувают тело.
const CONSOLE_LEVELS=Object.freeze(['error','warn','net']);
// Общий предел тела жалобы (договор §3): 32 КБ на весь запрос, включая поля,
// которые сервер потом отбросит. Один предел и для маршрута, и для правил.
export const BUG_BODY_LIMIT=32*1024;
const HOUR=60*60*1000;
const text=(value,max)=>typeof value==='string'?value.trim().slice(0,max):'';
// Проверка размера тела до разбора: лишние поля тоже считаются, иначе телефон
// мог бы прислать мегабайт мусора, который сервер молча выбросит.
export function checkBugBody(value){
  if(Buffer.byteLength(JSON.stringify(value))>BUG_BODY_LIMIT)throw fail('invalid-bug-report',413);
  return value;
}
// Журнал приложения: до 40 последних записей, по три коротких поля. Чужие поля
// записи не переносятся — иначе клиент мог бы протащить в жалобу что угодно.
function normalizeConsole(value){
  if(!Array.isArray(value))return [];
  return value.slice(-40).flatMap(entry=>{
    if(!map(entry))return [];
    const level=text(entry.s,16).toLowerCase();
    if(!CONSOLE_LEVELS.includes(level))return [];
    return [{t:text(entry.t,500),s:level,x:text(entry.x,500)}];
  });
}
// Последние запросы к серверу: до 20 штук, путь без query — в строке запроса
// могут оказаться токен и личные данные.
function normalizeNet(value){
  if(!Array.isArray(value))return [];
  return value.slice(-20).flatMap(entry=>{
    if(!map(entry))return [];
    const status=Number.isInteger(entry.s)&&entry.s>=0&&entry.s<=599?entry.s:null;
    const ms=Number.isInteger(entry.ms)&&entry.ms>=0&&entry.ms<=600000?entry.ms:null;
    return [{m:text(entry.m,16).toUpperCase(),p:text(entry.p,500).split('?')[0],s:status,ms}];
  });
}
function normalizeTech(value){
  // Пустой tech отдаётся той же формы, что и заполненный: клиенту и базе не
  // нужно проверять наличие списков.
  if(value===undefined||value===null)return {console:[],net:[]};
  if(!map(value))throw fail('invalid-bug-report');
  const out={};
  for(const key of ['version','build','channel','screen','route','role','ua','viewport']){
    const item=text(value[key],500);
    if(item)out[key]=item;
  }
  if(typeof value.online==='boolean')out.online=value.online;
  out.console=normalizeConsole(value.console);
  out.net=normalizeNet(value.net);
  if(map(value.context))out.context=value.context;
  return out;
}
export function normalizeBugReport(input){
  if(!map(input))throw fail('invalid-bug-report');
  const reportId=typeof input.reportId==='string'?input.reportId.trim():'';
  if(!REPORT_ID.test(reportId))throw fail('invalid-bug-report');
  const screen=text(input.screen,32);
  if(!SCREENS.includes(screen))throw fail('invalid-bug-report');
  // Вид жалобы: обычная (кнопка 🐞) или сбой приложения (кнопка «Отправить
  // разработчику» в окне ошибки). Неизвестный вид — отказ, а не «пусть будет
  // обычная»: иначе сбой молча потеряет пометку ⚠️ в админке.
  const kind=input.kind===undefined||input.kind===null?'complaint':text(input.kind,16);
  if(!KINDS.includes(kind))throw fail('invalid-bug-report');
  // Длину проверяем ДО обрезки: слишком длинный текст — отказ, а не молчаливое
  // урезание, иначе человек не узнает, что половина жалобы потерялась.
  if(typeof input.message!=='string')throw fail('invalid-bug-report');
  const message=input.message.trim();
  if(message.length<5||message.length>4000)throw fail('invalid-bug-report');
  let expected='';
  if(input.expected!==undefined&&input.expected!==null){
    if(typeof input.expected!=='string')throw fail('invalid-bug-report');
    expected=input.expected.trim();
    if(expected.length>2000)throw fail('invalid-bug-report');
  }
  let screenTitle='';
  if(input.screenTitle!==undefined&&input.screenTitle!==null){
    if(typeof input.screenTitle!=='string')throw fail('invalid-bug-report');
    screenTitle=input.screenTitle.trim();
    if(screenTitle.length>200)throw fail('invalid-bug-report');
  }
  const bug={reportId,kind,screen,screenTitle,message,expected,tech:normalizeTech(input.tech)};
  // Повторная проверка уже на очищенных данных: важна и она, потому что tech
  // может раздуться за счёт сохранённого context.
  return checkBugBody(bug);
}
export function normalizeBugOperation(input){
  if(!map(input)||typeof input.id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(input.id))throw fail('invalid-bug-operation');
  const types=['bug.fix','bug.reject','bug.duplicate','bug.rescore'];
  if(!types.includes(input.type))throw fail('invalid-bug-operation');
  if(typeof input.reportId!=='string'||!REPORT_ID.test(input.reportId))throw fail('invalid-bug-operation');
  const op={id:input.id,type:input.type,reportId:input.reportId};
  if(input.type==='bug.fix'||input.type==='bug.rescore'){
    if(!Number.isInteger(input.valueScore)||input.valueScore<0||input.valueScore>5)throw fail('invalid-bug-operation');
    op.valueScore=input.valueScore;
  }
  if(input.type==='bug.fix'){
    if(input.fixVersion!==undefined&&input.fixVersion!==null&&typeof input.fixVersion!=='string')throw fail('invalid-bug-operation');
    const version=(input.fixVersion||'').trim();
    if(version.length>40)throw fail('invalid-bug-operation');
    op.fixVersion=version;
  }
  if(input.type==='bug.reject'){
    if(input.reason!==undefined&&input.reason!==null&&typeof input.reason!=='string')throw fail('invalid-bug-operation');
    const reason=(input.reason||'').trim();
    // Предел совпадает с полем ввода в админке (maxlength=1000).
    if(reason.length>1000)throw fail('invalid-bug-operation');
    op.reason=reason;
  }
  if(input.type==='bug.duplicate'){
    // Жалоба не может быть дублем самой себя: это всегда ошибка клиента.
    // Дубль указывают либо номером для человека («№12», «12», «#12»), либо
    // внутренним reportId — админка показывает номер, а не длинный идентификатор.
    const ref=typeof input.duplicateOf==='string'?input.duplicateOf.trim().replace(/^[№#]\s*/,''):'';
    if(!DUPLICATE_REF.test(ref)||ref===input.reportId)throw fail('invalid-bug-operation');
    op.duplicateOf=ref;
  }
  return op;
}
// Жалобы, пришедшие до появления категорий, считаются багами: другого разумного
// прочтения у них нет, а монеты по ним ещё не начислялись.
export function bugReward(valueScore, category='bug'){
  if(!Number.isInteger(valueScore))return 0;
  const table=CATEGORY_COINS[CATEGORIES.includes(category)?category:'bug'];
  return table[valueScore]??0;
}
// Частота отправки: администратору 20 жалоб в час, остальным 5 — чтобы кнопка
// не стала способом завалить разборщик.
export function bugRateLimit(role){
  return {limit:role==='admin'?20:5,windowMs:HOUR};
}
// Право выдаётся лично (договор §2), в матрицу прав ролей не входит.
export function isBugReporterAllowed(profileRow){
  return profileRow?.role==='admin'||profileRow?.profile?.bugReport===true;
}
