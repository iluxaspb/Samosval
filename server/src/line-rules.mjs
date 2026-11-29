export function timeStr(ts) {
  return new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(ts));
}

// Единственный список типов операции линии: по нему валидируется тело команды,
// строятся права и проверяется клиентский белый список (line-operation-types).
export const LINE_OPERATION_TYPES = Object.freeze(['arrive','load','ttn','reset','no-return','direction']);
// Направление материала рейса: по умолчанию (default), по месту (local) или
// другой объект (object). Отсутствие поля читается как default.
export const DESTINATION_MODES = Object.freeze(['default','local','object']);
// Область действия команды direction: разовый рейс, последующие погрузки, весь день.
export const DIRECTION_SCOPES = Object.freeze(['trip','following','today']);
export const DIRECTION_LABEL_MAX = 80;
// Название материала короче, чем название объекта: это подпись в листке и табеле.
export const MATERIAL_NAME_MAX = 40;

// null — невалидное направление, иначе нормализованная форма без лишних полей.
export function normalizeDestination(input) {
  if (input == null) return {mode:'default'};
  if (typeof input !== 'object' || Array.isArray(input)) return null;
  if (!DESTINATION_MODES.includes(input.mode)) return null;
  if (input.mode !== 'object') return {mode:input.mode};
  if (typeof input.label !== 'string') return null;
  const label = input.label.trim();
  return label && label.length <= DIRECTION_LABEL_MAX ? {mode:'object',label} : null;
}

// Ключ направления для ключей переносов материала: default/local/object:<метка>.
export function destinationKey(destination) {
  const value = normalizeDestination(destination);
  return value.mode === 'object' ? 'object:' + value.label : value.mode;
}

// Материал рейса — свободная подпись, не справочник: пустая строка означает
// материал по умолчанию из настроек смены. null — слишком длинное название.
export function normalizeMaterial(input) {
  if (input == null) return '';
  if (typeof input !== 'string') return null;
  const name = input.trim().replace(/\s+/g, ' ');
  return name.length <= MATERIAL_NAME_MAX ? name : null;
}

export function validateLineOperation(input, now=Date.now()) {
  if (!input || typeof input!=='object' || Array.isArray(input)) return 'invalid-operation';
  for (const key of ['id','shiftId','truckId']) {
    if (typeof input[key]!=='string' || input[key].length<1 || input[key].length>128 || !/^[\w-]+$/.test(input[key])) return 'invalid-'+key;
  }
  if (!LINE_OPERATION_TYPES.includes(input.type)) return 'invalid-type';
  if (!Number.isSafeInteger(input.createdAt) || input.createdAt<=0 || input.createdAt>now+300000) return 'invalid-createdAt';
  for(const key of ['expectedRevision','expectedTtnRevision','arrivalTimestamp','lastLoadTimestamp']){
    if (!Number.isSafeInteger(input[key]) || input[key]<0) return 'invalid-'+key;
  }
  if (typeof input.wantArrived!=='boolean' || typeof input.collect!=='boolean') return 'invalid-intent';
  if (!Number.isFinite(input.cycleMinutes) || input.cycleMinutes<15 || input.cycleMinutes>10080) return 'invalid-cycleMinutes';
  if (input.logId!=null && (typeof input.logId!=='string' || input.logId.length>512)) return 'invalid-logId';
  // Направление обязательно для своей команды и никогда не угадывается:
  // отсутствие поля — это не «по месту», а неполная команда. Материал
  // необязателен: пусто = материал по умолчанию из настроек смены.
  if (input.type === 'direction') {
    if (input.direction == null || !normalizeDestination(input.direction)) return 'invalid-direction';
    if (!DIRECTION_SCOPES.includes(input.scope)) return 'invalid-scope';
    if (input.material !== undefined && normalizeMaterial(input.material) === null) return 'invalid-material';
  }
  return null;
}

export function applyLineOperation({op, before, truck, actor, cycleMinutes=15, now=Date.now(), trips=[]}) {
  const revision = Number(before.cycleRevision || 0);
  const ttnRevision = Number(before.ttnRevision || 0);
  const expectedRevision = Number(op.expectedRevision);
  const expectedTtnRevision = Number(op.expectedTtnRevision);
  const gap = Math.max(15, Number(cycleMinutes) || 15, Number(op.cycleMinutes) || 15) * 60000;
  const reject = reason => ({outcome:'rejected', reason, status:before});
  if (!before.onLine || before.shiftId !== op.shiftId) return reject('truck-not-on-line');
  if (!LINE_OPERATION_TYPES.includes(op.type)) return reject('unsupported');
  // Направление и материал — план для будущих рейсов и разовое назначение на
  // следующую погрузку. Это не факт работы: кроме CAS ничего не требуется.
  if (op.type === 'direction') {
    const destination = op.direction == null ? null : normalizeDestination(op.direction);
    const material = normalizeMaterial(op.material == null ? '' : op.material);
    if (!destination || material === null || !DIRECTION_SCOPES.includes(op.scope)) return reject('invalid-direction');
    if (revision !== expectedRevision) return reject('revision-changed');
    const stamp = {mode:destination.mode, label:destination.mode === 'object' ? destination.label : '', material, scope:op.scope, setAt:now, setBy:actor.name};
    const status = {...before, cycleRevision:revision + 1};
    let logs = [];
    if (op.scope === 'trip') status.pendingDirection = stamp;
    else {
      // План на день и на последующие погрузки отменяет разовое направление:
      // иначе следующая погрузка перебила бы только что установленный план.
      status.direction = stamp;
      status.pendingDirection = null;
      // Направление и материал дня переносятся на уже записанные рейсы смены.
      if (op.scope === 'today') logs = trips.map(trip => ({...trip, destination, material}));
    }
    return {outcome:'confirmed',status,logs,eventTime:now,changed:true};
  }
  if (op.type === 'reset') {
    if (!actor.isAdmin && !actor.canResetTimer) return reject('permission-denied');
    if (revision !== expectedRevision || Number(before.lastLoadTimestamp||0)!==Number(op.lastLoadTimestamp||0))
      return reject('arrival-changed');
    const changes={lastLoadTimestamp:null,lastLoadBy:null,arriveStatus:null,arriveTimestamp:null,arriveBy:null,loadedAfterArrive:false,cycleRevision:revision+1,lastResetOperationId:op.id};
    return {outcome:'confirmed',status:{...before,...changes},eventTime:now,changed:true};
  }
  if (op.type === 'arrive') {
    const want = op.wantArrived !== false;
    if (revision!==expectedRevision || Number(before.arriveTimestamp||0)!==Number(op.arrivalTimestamp||0) || !!before.arriveStatus===want)
      return reject('arrival-changed');
    if (want && before.noReturn !== true && before.lastLoadTimestamp && op.createdAt-before.lastLoadTimestamp<gap)
      return reject('cycle-time');
    const ts=Math.max(Number(op.createdAt),Number(before.lastLoadTimestamp||0)+1);
    const changes=want?{arriveStatus:timeStr(ts),arriveTimestamp:ts,arriveBy:actor.name,loadedAfterArrive:false,cycleRevision:revision+1,noReturn:false,noReturnAt:null,noReturnBy:null}:
      {arriveStatus:null,arriveTimestamp:null,arriveBy:null,loadedAfterArrive:false,cycleRevision:revision+1,noReturn:false,noReturnAt:null,noReturnBy:null};
    return {outcome:'confirmed',status:{...before,...changes},eventTime:ts,changed:true};
  }
  if (op.type === 'load') {
    if (before.noReturn === true) return reject('truck-absent');
    if (!before.arriveStatus || revision!==expectedRevision || Number(before.arriveTimestamp||0)!==Number(op.arrivalTimestamp||0))
      return reject('duplicate-or-arrival-changed');
    if (before.lastLoadTimestamp && op.createdAt-before.lastLoadTimestamp<gap)
      return reject('cycle-time');
    if (Number(op.createdAt) < Number(before.arriveTimestamp||0)) return reject('invalid-time-order');
    const ts=Math.max(Number(op.createdAt),Number(before.arriveTimestamp||0)+1,Number(before.lastLoadTimestamp||0)+1);
    const logId='load_'+op.truckId+'_'+op.shiftId+'_cycle_'+expectedRevision+'_'+Number(op.arrivalTimestamp||0);
    if (op.logId && op.logId!==logId) return reject('invalid-log-id');
    // Разовое назначение имеет приоритет и снимается этим рейсом; иначе рейс
    // повторяет план смены, а без плана едет «по умолчанию» без своего материала.
    const pending = before.pendingDirection && typeof before.pendingDirection==='object' ? before.pendingDirection : null;
    const source = pending || (before.direction && typeof before.direction==='object' ? before.direction : null);
    const destination = source ? (normalizeDestination(source) || {mode:'default'}) : {mode:'default'};
    const material = source ? (normalizeMaterial(source.material == null ? '' : source.material) || '') : '';
    const log={id:logId,shiftId:op.shiftId,truckId:op.truckId,truckName:(String(truck.brand||'')+' '+String(truck.number||'')).trim(),
      volume:truck.isGAI?0:Number(truck.defaultVol||0),timeStr:timeStr(ts),timestamp:ts,
      arrivalTimestamp:Number(before.arriveTimestamp)||null,createdBy:actor.name,createdByEmail:actor.email,
      isGAI:!!truck.isGAI,comment:'',clientOperationId:op.id,destination,...(material?{material}:{})};
    const changes={lastLoadTimestamp:ts,lastLoadBy:actor.name,lastLoadLogId:logId,cycleRevision:revision+1,
      arriveStatus:null,arriveTimestamp:null,arriveBy:null,loadedAfterArrive:true};
    if (before.pendingDirection) changes.pendingDirection=null;
    if (before.ttnStatus==='pending') {changes.ttnStatus=true;changes.ttnLogId=logId;}
    return {outcome:'confirmed',status:{...before,...changes},log,eventTime:ts,changed:true};
  }
  if (op.type === 'no-return') {
    if (before.noReturn === true) return reject('already-absent');
    if (revision !== expectedRevision) return reject('arrival-changed');
    const ts=Math.max(Number(op.createdAt)||0,Number(before.lastLoadTimestamp||0)+1);
    const changes={noReturn:true,noReturnAt:ts,noReturnBy:actor.name,noReturnOperationId:op.id,
      arriveStatus:null,arriveTimestamp:null,arriveBy:null,cycleRevision:revision+1};
    return {outcome:'confirmed',status:{...before,...changes},eventTime:ts,changed:true};
  }
  if (before.noReturn === true) return reject('truck-absent');
  if (ttnRevision!==expectedTtnRevision || !!before.ttnStatus===!!op.collect) return reject('ttn-changed');
  const logId=before.lastLoadLogId||null;
  const changes=op.collect?{ttnStatus:before.loadedAfterArrive&&logId?true:'pending',ttnBy:actor.name,
      ttnLogId:before.loadedAfterArrive?logId:null,ttnRevision:ttnRevision+1}:
    {ttnStatus:null,ttnBy:null,ttnLogId:null,ttnRevision:ttnRevision+1};
  return {outcome:'confirmed',status:{...before,...changes},eventTime:Number(op.createdAt),changed:true};
}
