import {createHash} from 'node:crypto';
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
  // Вернуть жалобу из карантина шума (Task 5): та же строка снова попадает в
  // обычный поток. Отдельное действие, а не `bug.restore`: у карантина другая
  // причина и своя CAS-проверка состояния, а архивная жалоба ещё и ограничена
  // семью днями.
  'bug.recover',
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

// ───────────────── точный отпечаток жалобы (Task 5) ─────────────────
//
// Отпечаток отвечает на один вопрос: «это тот же самый текст на том же
// экране?». Это не семантическая близость и не повод выбросить жалобу: по
// отпечатку повтор только увеличивает счётчик у исходной карточки, а сам
// повтор сохраняется отдельным минимальным payload (см. bug-store.mjs).
//
// Правила нормализации зафиксированы и версионированы. Меняется правило —
// меняется FINGERPRINT_VERSION: старые отпечатки в базе остаются валидными
// для своей версии, а сравнивать их с новыми нельзя (поэтому версия хранится
// рядом с отпечатком и участвует в запросе повтора).
//
// В отпечаток входят ТОЛЬКО экран и нормализованный текст. Ни reportId, ни
// автор, ни время, ни tech/console/net сюда не попадают: они меняются от
// отправки к отправке и склеили бы разные жалобы. Функция ничего не пишет в
// журнал: исходный текст может содержать токен, и он не должен утечь в лог.
export const FINGERPRINT_VERSION=2;
const FINGERPRINT_DOMAIN='samosval-bug-fingerprint';
// Изменчивые идентификаторы и секреты заменяются метками ДО сравнения. Так
// две жалобы про одну ошибку с разными UUID/токенами/адресами остаются одной
// карточкой, а сам токен не попадает ни в отпечаток, ни в нормализованный
// текст (его видят только в исходной строке жалобы).
//
// Порядок важен: адрес вырезается раньше параметров (в нём тоже бывает
// `token=`), секреты в заголовке — раньше общего правила токена. Правила
// применяются к тексту с сохранённым регистром: общее правило токена
// отличает машинное значение (есть строчные буквы) от кода ошибки
// (`ERR_SAVE_FAILED_4091` — только заглавные, цифры и подчёркивания).
const VOLATILE_PATTERNS=Object.freeze([
  // Адрес целиком: в query могут быть токены и личные данные.
  [/\bhttps?:\/\/\S+/giu,' <url> '],
  // Внутренний идентификатор жалобы (reportId) — он уникален у каждого повтора.
  [/\bbug_[0-9a-f]{32}\b/giu,' <report> '],
  // UUID, в том числе build id в виде 8-4-4-4-12.
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu,' <id> '],
  // JWT: три сегмента через точку.
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/giu,' <token> '],
  // Секрет в заголовке: `authorization: Bearer <...>` и одиночный `Bearer <...>`.
  // Значение вырезается целиком, чтобы оно не осталось даже куском текста.
  [/\bauthorization\s*[:=]?\s*bearer\s+[^\s,;]+/giu,' authorization=<redacted> '],
  [/\bbearer\s+[^\s,;]+/giu,' bearer=<redacted> '],
  // Секрет в параметре запроса: имя оставляем, значение вырезаем.
  [/\b(token|key|auth|password|secret|sig|signature)=[^\s&]+/giu,' $1=<redacted> '],
  // Длинный токен/хэш: не короче 24 знаков, обязательно с цифрой и хотя бы
  // одной строчной буквой. Код ошибки из заглавных букв/цифр/подчёркиваний
  // (`ERR_SAVE_FAILED_4091`) остаётся значимым текстом и не склеивает разные
  // ошибки в один повтор.
  [/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[a-z])[A-Za-z0-9_-]{24,}\b/gu,' <token> '],
  // IPv4.
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b/gu,' <ip> '],
  // Дата-время и время: они меняются в каждой отправке.
  [/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?z?\b/giu,' <time> '],
  [/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/gu,' <time> '],
]);
// Пунктуация обрабатывается явно. Точка внутри слова/кода (`app.js`,
// `v1.2.3`) значима и остаётся; точка-разделитель предложений становится
// пробелом. Остальные знаки препинания и кавычки — тоже пробел. Дефис, слэш,
// подчёркивание, решётка и плюс остаются: они часть кодов и путей
// (`ERR_42`, `/api/v1`, `C++`).
const WORD_DOT=/\u0001/gu;
const DOT_INSIDE_WORD=/(?<=[\p{L}\p{N}])\.(?=[\p{L}\p{N}])/gu;
const PUNCTUATION=/[.,;:!?"'«»“”„…()\[\]{}<>|—–]/gu;
// Служебные слова, которые сами по себе ничего не сообщают. Список короткий и
// явный: «уверенно мусорное» — это только то, что перечислено здесь, пустой
// текст или один повторяющийся символ/слово. Всё остальное, включая короткий
// стек и диагностический код, остаётся обычной жалобой.
const NOISE_WORDS=Object.freeze(new Set([
  'тест','тесты','тестирую','тестирование','проверка','проверяю',
  'test','tests','testing','qwerty','йцукен','asdf','asdfasdf','zxcv',
  'лол','lol','xxx','ххх','ааа','ффф','ыыы','123','1234','12345','123456','000',
]));
// Причины карантина — машинные коды. Админка переводит их в русский текст,
// поэтому в базе не остаётся формулировки, которую нельзя перевести.
export const NOISE_REASONS=Object.freeze({empty:'empty',repeated:'repeated',junk:'junk'});

// Нормализация текста без хэша: нужна и отпечатку, и классификатору шума.
// Порядок важен: NFKC приводит совместимые формы (полная ширина, лигатуры) к
// одной, затем регистр, затем изменчивые метки, затем пунктуация, затем
// пробелы. Результат — детерминированная строка для сравнения.
export function normalizeBugMessage(message){
  let value=typeof message==='string'?message:'';
  value=value.normalize('NFKC');
  // Изменчивые метки и секреты вырезаются ДО приведения регистра: правило
  // токена отличает машинное значение от кода ошибки по наличию строчных букв.
  for(const [pattern,replacement] of VOLATILE_PATTERNS)value=value.replace(pattern,replacement);
  value=value.toLowerCase();
  // Точку внутри слова защищаем меткой, чтобы общий проход по пунктуации её не
  // съел. Метка \u0001 не встречается в пользовательском тексте после NFKC.
  value=value.replace(DOT_INSIDE_WORD,'\u0001');
  value=value.replace(PUNCTUATION,' ');
  value=value.replace(WORD_DOT,'.');
  return value.replace(/\s+/gu,' ').trim();
}

// Точный отпечаток: sha256 от версии, экрана и нормализованного текста.
// Доменный префикс не даёт спутать этот хэш с request_hash квитанции или
// отпечатком серверной ошибки: даже одинаковые байты текста дадут разный хэш.
export function normalizeBugFingerprint({message,screen}={}){
  const normalizedMessage=normalizeBugMessage(message);
  const normalizedScreen=(typeof screen==='string'?screen:'').normalize('NFKC').trim().toLowerCase();
  const canonical=`${FINGERPRINT_DOMAIN}:v${FINGERPRINT_VERSION}\n${normalizedScreen}\n${normalizedMessage}`;
  const fingerprint=createHash('sha256').update(canonical,'utf8').digest('hex');
  return {fingerprint,normalizedMessage};
}

// Классификатор шума. Возвращает {noise, reason}: reason — машинный код из
// NOISE_REASONS или null. Ошибаться можно только в сторону «обычная жалоба»:
// неуверенный текст остаётся в потоке, а не исчезает в карантине.
// kind='plan' сюда не попадает вовсе: пожелание — не жалоба и не шум.
export function classifyBugNoise({message,kind='complaint'}={}){
  if(kind==='plan')return {noise:false,reason:null};
  const normalized=normalizeBugMessage(message);
  if(!normalized)return {noise:true,reason:NOISE_REASONS.empty};
  const tokens=normalized.split(' ');
  // Один символ/слово, повторённый много раз: «аааааа», «лол лол лол».
  if(tokens.length===1&&/^(.)\1+$/u.test(tokens[0]))return {noise:true,reason:NOISE_REASONS.repeated};
  if(tokens.length>=3&&tokens.every(token=>token===tokens[0]))return {noise:true,reason:NOISE_REASONS.repeated};
  // Только служебные слова («тест», «проверка», «asdf»): смысла в тексте нет.
  if(tokens.every(token=>NOISE_WORDS.has(token)))return {noise:true,reason:NOISE_REASONS.junk};
  return {noise:false,reason:null};
}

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
  // Скриншот жалобы (жалоба №47, 04.12.2026): только картинка data URL и не
  // больше 20 КБ — тело всей жалобы ограничено 32 КБ. Строку проверяем целиком,
  // чтобы в src на стороне админки не попал javascript: или чужой адрес.
  if(value.shot!==undefined&&value.shot!==null&&value.shot!==''){
    if(typeof value.shot!=='string'||value.shot.length>20*1024||
      !/^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(value.shot))throw fail('invalid-bug-report');
    out.shot=value.shot;
    const note=text(value.shotNote,60);
    if(note)out.shotNote=note;
  }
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
// Массовая операция (Task 7): одно решение владельца над набором жалоб.
// Список проверяется целиком до базы: пустой, длиннее 100 и с повторами — это
// ошибка клиента, а не частичный результат. Сам формат reportId проверяется
// построчно в хранилище: один битый ID не должен отменять остальные.
export function normalizeBugBulkOperation(input){
  if(!map(input))throw fail('invalid-bug-operation');
  if(typeof input.id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(input.id))throw fail('invalid-bug-operation');
  if(!OPERATIONS.includes(input.type))throw fail('invalid-bug-operation');
  const list=input.reportIds;
  if(!Array.isArray(list)||list.length<1||list.length>100)throw fail('invalid-bug-operation');
  const reportIds=[],seen=new Set();
  for(const value of list){
    if(typeof value!=='string')throw fail('invalid-bug-operation');
    if(seen.has(value))throw fail('invalid-bug-operation');
    seen.add(value);
    reportIds.push(value);
  }
  const raw=input.note!==undefined?input.note:input.reason;
  if(raw!==undefined&&raw!==null&&typeof raw!=='string')throw fail('invalid-bug-operation');
  const note=(raw||'').trim();
  if(note.length>1000)throw fail('invalid-bug-operation');
  // Причина отказа обязательна и в пачке: без неё владелец не поймёт, почему
  // весь набор ушёл в архив.
  if(input.type==='bug.reject'&&!note)throw fail('invalid-bug-operation');
  return {id:input.id,type:input.type,reportIds,note};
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
