import {fail} from './tabel-access.mjs';
import {destinationKey,normalizeDestination,normalizeMaterial} from './line-rules.mjs';
export function linePeriod(shift) {
  let date=String(shift.startDate||'').trim();
  const ru=/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(date);
  if(ru)date=`${ru[3]}-${ru[2].padStart(2,'0')}-${ru[1].padStart(2,'0')}`;
  const parsed=new Date(date+'T12:00:00Z');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(parsed.getTime())||parsed.toISOString().slice(0,10)!==date)throw fail('invalid-shift-date',409);
  let kind=shift.workShift||shift.kind;
  if(!['day','night'].includes(kind)){
    if(!Number.isFinite(Number(shift.startedAt))||!Number(shift.startedAt))throw fail('unknown-shift-period',409);
    const hour=Number(new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Moscow',hour:'2-digit',hourCycle:'h23'}).format(new Date(Number(shift.startedAt))));
    kind=hour>=8&&hour<20?'day':'night';
  }
  return {date,kind};
}
export function buildShiftArchive(shift,logs,statuses,now=Date.now()) {
  if(!shift?.id||logs.some(log=>log.shiftId!==shift.id)||Object.values(statuses).some(st=>st.shiftId!==shift.id))throw fail('foreign-shift-data',409);
  if(!logs.length)return null;
  const byTruck=new Map();
  for(const log of logs){
    if(!log.id||!log.truckId||!Number.isFinite(Number(log.timestamp))||!Number.isFinite(Number(log.volume??0))||Number(log.volume??0)<0)throw fail('invalid-trip-data',409);
    if(!byTruck.has(log.truckId))byTruck.set(log.truckId,[]);
    byTruck.get(log.truckId).push(log);
  }
  for(const rows of byTruck.values())rows.sort((a,b)=>Number(a.timestamp)-Number(b.timestamp)||a.id.localeCompare(b.id));
  const returnedAt=log=>{
    const start=Number(log.timestamp),next=byTruck.get(log.truckId).find(row=>Number(row.timestamp)>start),st=statuses[log.truckId];
    const end=Number(log.returnedAt)||(next?Number(next.arrivalTimestamp):st?Number(st.arriveTimestamp):0);
    return start>0&&end>start&&end<=now&&(!next||end<=Number(next.timestamp))?end:null;
  };
  const activeLineIds=[],ttnStatus={};
  for(const [id,st] of Object.entries(statuses)){
    if(st.onLine)activeLineIds.push(id);
    if(st.ttnStatus!==undefined&&st.ttnStatus!==null)ttnStatus[id]=st.ttnStatus;
  }
  const ordinary=logs.filter(l=>!l.isGAI);
  return {sourceShiftId:shift.id,objectName:shift.objectName||'',objectId:shift.objectId||'',date:shift.startDate||'',closedAt:shift.closingStartedAt,closedBy:shift.closingBy,
    logs:logs.map(l=>({id:l.id,truckId:l.truckId,truckName:l.truckName||'',volume:l.volume??0,timeStr:l.timeStr||'',timestamp:l.timestamp,arrivalTimestamp:Number(l.arrivalTimestamp)||null,returnedAt:returnedAt(l),createdBy:l.createdBy||'',createdByEmail:l.createdByEmail||'',isGAI:!!l.isGAI,comment:l.comment||'',destination:normalizeDestination(l.destination),material:normalizeMaterial(l.material||'')||''})),
    activeLineIds,ttnStatus,totalVolume:ordinary.reduce((sum,l)=>sum+Number(l.volume||0),0),totalTrips:ordinary.length};
}
// Ключ переноса материала: смена целиком (default) либо смена+направление.
// Старый единственный ключ shift.id остаётся допустимым и читается как default.
export function materialImportKey(shiftId,destination) {
  const key=destinationKey(destination);
  return key==='default'?shiftId:shiftId+':'+key;
}
// Ручные позиции дня: их цифра введена руками, а не перенесена с Линии.
function manualVolume(values) {
  if(!values||typeof values!=='object')return 0;
  let sum=0;
  for(const cell of Object.values(values)) {
    if(!cell||typeof cell!=='object')continue;
    const manual=cell.manual===true||(cell.quantity!=null&&cell.origin!=='line');
    const quantity=Number(cell.quantity);
    if(manual&&Number.isFinite(quantity)&&quantity>0)sum+=quantity;
  }
  return sum;
}
// Переносов у смены может быть несколько (по направлениям), но их сумма обязана
// покрывать объём архива: недобор — незакрытый материал, а не мелкая опечатка.
// Кроме того, импорт всей ДАТЫ (включая импорты других смен) не может превышать
// работу этой смены плюс ручные позиции: иначе вторая смена на ту же дату молча
// раздувает день (повтор архива даёт 414 м³ вместо 207).
// Объём живой записи этой смены в ячейках Табеля: живой синк Линии пишет
// материал в ячейки (origin:'line' + sourceId смены), а в lineImports оставляет
// только маркер {mode:'live'} без объёма.
function liveLineVolume(data,shiftId) {
  const values=data?.values;
  if(!values||typeof values!=='object')return null;
  let found=false,sum=0;
  for(const cell of Object.values(values)) {
    if(!cell||typeof cell!=='object'||cell.origin!=='line'||cell.sourceId!==shiftId||cell.manual===true)continue;
    const quantity=Number(cell.quantity);
    if(!Number.isFinite(quantity))continue;
    found=true;sum+=quantity;
  }
  return found?Math.round(sum*1000)/1000:null;
}
export function requireMaterialImport(shift,archive,row) {
  if(!archive?.totalTrips)return;
  const data=row?.data,imports=data?.lineImports;
  const entries=imports&&typeof imports==='object'&&!Array.isArray(imports)
    ?Object.entries(imports):[];
  const own=entries.filter(([key])=>key===shift.id||key.startsWith(shift.id+':'));
  const total=own.reduce((sum,[,value])=>sum+Number(value?.volume),0);
  const confirmed=own.length>0
    &&own.every(([,value])=>typeof value?.materialId==='string'&&value.materialId)
    &&total===Number(archive.totalVolume);
  // Живой синк: маркера live без объёма достаточно, если ячейки этой смены
  // покрывают ровно объём архива (иначе материал в Табель не попал).
  const liveVolume=liveLineVolume(data,shift.id);
  const live=liveVolume!==null&&Math.abs(liveVolume-Number(archive.totalVolume))<=0.0005;
  if(!confirmed&&!live)throw fail('material-not-confirmed',409);
  const imported=entries.reduce((sum,[,value])=>{const volume=Number(value?.volume);return Number.isFinite(volume)?sum+volume:sum;},0);
  // При подтверждённых импортах их объём уже учтён в imported: ячейки live
  // повторно не прибавляем, иначе день выглядит задвоенным.
  const extra=confirmed?0:live?liveVolume:0;
  if(imported+extra>Number(archive.totalVolume)+manualVolume(data?.values)+0.0005)throw fail('material-over-import',409);
}
