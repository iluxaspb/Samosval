import {fail,map} from './tabel-access.mjs';
// Чистые правила жалоб об ошибке (кнопка 🐞, договор docs/bug-report-20261201.md,
// разделы 2, 3, 5). Здесь нет базы: только проверка и обрезка входных данных,
// чтобы одинаковая ошибка не разъезжалась между маршрутом и хранилищем.
// `server` — экран автоловли серверных ошибок (задача 2026-12-02, часть 2):
// жалобу создаёт сам сервер, живого автора-человека у неё нет.
export const SCREENS=Object.freeze(['line','report','archive','trucks','analytics','backup','admin','tabel','server','other']);
// Вид сообщения. `plan` — не жалоба, а пожелание на будущее (договор
// docs/bug-report-20261201.md, раздел 9): сообщение с галочкой ложится в ту же
// таблицу, но живёт в отдельном растущем списке пунктов, а не в потоке жалоб.
export const KINDS=Object.freeze(['complaint','error','plan']);
// Путь жалобы (решение владельца 02.12.2026): проверка → разбор → работа в
// OpenCode → решение владельца → выпуск. Архив — отдельная ветка с любого шага.
export const STATUSES=Object.freeze(['new','mulling','checking','checked','analysis','working','ready','released','archived',
  // Старые значения с выпусков до 1.17.13: остаются в базе и в счётчиках,
  // чтобы сумма сходилась с числом строк. Новых записей с ними не бывает.
  'fixed','rejected','duplicate']);
// Статусы итерации пачечной обработки: срез → работа агентов → вливание
// веток → конец; cancelled — владелец остановил итерацию в окне отмены.
export const BATCH_STATUSES=Object.freeze(['cut','running','integrating','done','cancelled']);
// Что считается архивом: явно закрытые и всё, что закрыто по-старому.
export const ARCHIVE_STATUSES=Object.freeze(['archived','fixed','rejected','duplicate']);
// Что видно в обычном списке админки.
export const ACTIVE_STATUSES=Object.freeze(['new','mulling','checking','checked','analysis','working','ready','released']);
// Категории жалоб (решение владельца 02.12.2026): баг, предложение,
// критическая ошибка. Ставит только служба проверки, человек не выбирает.
export const CATEGORIES=Object.freeze(['bug','suggestion','critical']);
export const CATEGORY_LABELS=Object.freeze({bug:'баг',suggestion:'предложение',critical:'критическая ошибка'});
// Монет за жалобы больше нет (решение владельца 02.12.2026): жалоба — это
// работа, а не игра. Ценность остаётся только оценкой важности в статистике.
// Действия администратора над жалобой. Каждое — отдельная операция с квитанцией
// по id, чтобы двойное нажатие не запустило две сессии и не закрыло дважды.
export const OPERATIONS=Object.freeze([
  'bug.analyze',   // разбор без правки кода (глубокая проверка)
  'bug.launch',    // полная работа в OpenCode: причина → правка → тесты → сборка
  'bug.rework',    // вернуть на доработку с замечанием владельца
  'bug.release',   // владелец разрешил публикацию
  'bug.done',      // закрыть: вопрос решён, жалоба в архив
  'bug.comment',   // комментарий владельца: служба перечитывает жалобу заново
  'bug.reject',    // не баг / не будем делать — в архив
  'bug.cancel',    // владелец отменил жалобу: в архив, работа останавливается
  'bug.duplicate', // дубль другой жалобы — в архив
  'bug.split',     // разделить группу: каждая жалоба снова сама по себе
  'bug.restore',   // вернуть из архива (7 дней)
  'bug.rescore',   // только оценка важности, без смены статуса
  // Итерация пачечной обработки (план 2026-12-02, задача 5). Это действия над
  // пачкой, а не над одной жалобой: «остановить» адресуется итерацией, у неё
  // жалобы может и не быть в запросе; «добавить срочную» — итерацией и жалобой.
  'bug.batchCancel', // остановить итерацию в окне отмены: жалобы — в очередь
  'bug.batchAdd',    // добавить готовую жалобу в открытую итерацию
  // Пункт плана на будущее (договор §9). «Приступить» создаёт из пункта
  // жалобу-задачу, «убрать» закрывает пункт с причиной. Обе адресуются пунктом,
  // а не жалобой: у пожелания ещё нет своей жалобы, пока работу не начали.
  'plan.start',
  'plan.drop',
]);
const REPORT_ID=/^bug_[a-f0-9]{32}$/;
// Итерация пачки: тот же вид идентификатора, что у жалобы (миграция 048).
const BATCH_ID=/^bat_[a-f0-9]{32}$/;
// Ссылка на жалобу-дубль: внутренний reportId или номер для человека («12»).
const DUPLICATE_REF=/^(bug_[a-f0-9]{32}|[1-9]\d{0,8})$/;
// Пункт плана на будущее: тот же вид идентификатора, что у жалобы и итерации
// (миграция 052), с приставкой plan_. По нему операция находит пункт.
export const PLAN_ITEM_ID=/^plan_[a-f0-9]{32}$/;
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
  if(!OPERATIONS.includes(input.type))throw fail('invalid-bug-operation');
  // Операции итерации адресуются пачкой, а не одной жалобой. «Остановить» —
  // только пачкой: reportId у неё необязателен (админка может прислать любую
  // жалобу итерации как ориентир). «Добавить срочную» без жалобы бессмысленна,
  // поэтому у неё обязательны оба идентификатора.
  const batchOp=input.type==='bug.batchCancel'||input.type==='bug.batchAdd';
  // Операции пункта плана адресуются пунктом: у пожелания своей жалобы ещё нет,
  // её создаёт «Приступить».
  const planOp=input.type==='plan.start'||input.type==='plan.drop';
  const hasReportId=typeof input.reportId==='string'&&REPORT_ID.test(input.reportId);
  if(planOp){
    if(typeof input.itemId!=='string'||!PLAN_ITEM_ID.test(input.itemId))throw fail('invalid-bug-operation');
  }else if(batchOp){
    if(typeof input.batchId!=='string'||!BATCH_ID.test(input.batchId))throw fail('invalid-bug-operation');
    if(input.type==='bug.batchAdd'&&!hasReportId)throw fail('invalid-bug-operation');
  }else if(!hasReportId)throw fail('invalid-bug-operation');
  const op={id:input.id,type:input.type};
  if(hasReportId)op.reportId=input.reportId;
  if(batchOp)op.batchId=input.batchId;
  if(planOp)op.itemId=input.itemId;
  if(input.type==='bug.rescore'){
    if(!Number.isInteger(input.valueScore)||input.valueScore<0||input.valueScore>5)throw fail('invalid-bug-operation');
    op.valueScore=input.valueScore;
  }
  // Замечание владельца: одна причина на все действия. У «не баг» она
  // обязательна (без причины отказ ничего не объясняет), у остальных — по
  // желанию. Старое имя поля `reason` принимаем: телефоны могли закэшировать
  // админку прошлой версии.
  if(input.type!=='bug.restore'&&input.type!=='bug.rescore'){
    const raw=input.note!==undefined?input.note:input.reason;
    if(raw!==undefined&&raw!==null&&typeof raw!=='string')throw fail('invalid-bug-operation');
    const note=(raw||'').trim();
    // Предел совпадает с полем ввода в админке (maxlength=1000).
    if(note.length>1000)throw fail('invalid-bug-operation');
    // «Не баг» без причины ничего не объясняет, а комментарий владельца без
    // текста нечего разбирать: у обоих действий note обязателен. Убранный пункт
    // плана тоже обязан объяснить причину: строка остаётся в свёрнутом списке
    // навсегда, и без причины она выглядела бы забытой.
    if((input.type==='bug.reject'||input.type==='bug.comment'||input.type==='plan.drop')&&!note)throw fail('invalid-bug-operation');
    op.note=note;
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
// Частота отправки: администратору 20 жалоб в час, остальным 5 — чтобы кнопка
// не стала способом завалить разборщик.
export function bugRateLimit(role){
  return {limit:role==='admin'?20:5,windowMs:HOUR};
}
// Право выдаётся лично (договор §2), в матрицу прав ролей не входит.
export function isBugReporterAllowed(profileRow){
  return profileRow?.role==='admin'||profileRow?.profile?.bugReport===true;
}
