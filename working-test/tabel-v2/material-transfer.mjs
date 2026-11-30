import * as D from './table-domain.mjs';
import {lineCalendarDate} from './domain.mjs';
import {Store,firestoreRemote} from './store.mjs';
import {storageScope,tableRemote,sameTableSession,isNasProvider} from './backend.mjs';
import {migrate,normalizedObject} from './migration.mjs';
import {dialog,field,input} from './messages.mjs';

// Доказанный тип смены: только явный workShift/kind. Час открытия не
// доказательство типа — сервер (linePeriod) так же не выводит день/ночь из
// startedAt и отвечает unknown-shift-period (D4 в 025).
export function shiftHasProvenKind(shift) {
  return ['day','night'].includes(shift?.workShift || shift?.kind);
}
export function sourcePeriod(shift) {
  const date=lineCalendarDate(shift.startDate);
  const kind=shift.workShift || shift.kind;
  if(!shiftHasProvenKind(shift)) throw Error('Не определён тип смены Линии (дневная или ночная): тип не был указан при открытии смены');
  return {date,shift:kind};
}
export function materialRecord(c,name,direction) {
  const found=c.materials.find(m=>m.name===name && m.direction===direction);
  return found || {id:D.uid(),name,direction,unit:'м³',section:'granulate'};
}
// Импорты ДРУГИХ смен за ту же дату: ключи lineImports, не принадлежащие shiftId.
// На одну дату Табеля может закрыться не одна смена Линии (повторный архив).
export function foreignLineImports(day,shiftId) {
  return Object.entries(day?.lineImports || {})
    .filter(([key])=>key!==shiftId && !key.startsWith(shiftId+':'));
}
// Ручная ячейка материала: её цифру не трогаем. Признак ручной — manual:true,
// либо число без origin:'line', не совпадающее с суммой импортов дня по этому
// материалу. Второе условие нужно для записей прежних версий: applyVolume писал
// ячейку без origin, и без этой сверки весь импорт выглядел бы «ручным», а
// снятие дубля не сработало бы.
const manualCell=(cell,lineVolume)=>cell?.manual===true
  || (cell?.quantity!=null && cell.origin!=='line' && Math.abs(Number(cell.quantity)-lineVolume)>0.0005);
// Повторная смена на уже импортированную дату: сначала снимаем вклад чужих смен,
// чтобы день снова равнялся работе одной смены, а не сумме дублей. Ручные ячейки
// не трогаем — их цифра введена руками, и вычитать из неё нельзя.
export function releaseForeignImports(day,shiftId) {
  const foreign=foreignLineImports(day,shiftId);
  if(!foreign.length) return {day,replaced:0,manual:[]};
  const next=D.copy(day),manual=[],imported=new Map();
  for(const [,imp] of Object.entries(next.lineImports)) {
    const volume=Number(imp?.volume);
    if(!imp?.materialId || !Number.isFinite(volume)) continue;
    imported.set(imp.materialId,Math.round(((imported.get(imp.materialId) || 0)+volume)*1000)/1000);
  }
  for(const [key,imp] of foreign) {
    delete next.lineImports[key];
    const id=imp?.materialId;
    if(!id) continue;
    const cell=next.values?.[id];
    if(!cell) continue;
    if(manualCell(cell,imported.get(id) || 0)) {manual.push(id);continue;}
    const volume=Number(imp.volume),delta=Number.isFinite(volume)?volume:0;
    const rest=Math.round(((Number(cell.quantity) || 0)-delta)*1000)/1000;
    if(rest>0) next.values[id]={...cell,quantity:rest};
    else delete next.values[id];
  }
  return {day:next,replaced:foreign.length,manual};
}
export function applyVolume(day,source,material,volume) {
  volume=D.numeric(volume);
  if(volume==null || volume<0) throw Error('Некорректный объём материала');
  const next=D.copy(day);
  next.lineImports ||= {};
  const previous=next.lineImports[source];
  if(previous) {
    if(previous.materialId!==material.id || previous.volume!==volume) throw Error('Эта смена уже перенесена с другими значениями. Проверьте историю табеля.');
    return next;
  }
  const old=next.values[material.id] || {};
  next.values[material.id]={...old,quantity:Math.round(((old.quantity || 0)+volume)*1000)/1000,direction:material.direction};
  next.lineImports[source]={materialId:material.id,volume};
  return next;
}
async function askMaterial(name,direction,period) {
  if(!document.querySelector('[data-tabel-v2-css]')) {
    const link=document.createElement('link');link.rel='stylesheet';link.href=new URL('./workspace.css',import.meta.url);link.dataset.tabelV2Css='';document.head.append(link);
  }
  return new Promise((resolve,reject)=>{
    let saved=false;
    const el=dialog('Материал с Линии',`<p>${D.display(period.date)} · ${period.shift==='night'?'Ночная':'Дневная'} смена</p>`+field('Материал',input('material',name,'required maxlength="180"'))+field('Куда направляем',input('direction',direction,'required maxlength="180"')),async f=>{
      const material=String(f.get('material')).trim(),direction=String(f.get('direction')).trim();
      if(!material || !direction) throw Error('Укажите материал и направление');
      saved=true;resolve({material,direction});
    });
    el.addEventListener('close',()=>{if(!saved)reject(Error('Перенос материала отменён. Закрытие смены можно повторить.'));},{once:true});
  });
}
// Живой синк Линии уже записал объёмы в смену Табеля. Список ручных позиций
// нужен для предупреждения при закрытии: их цифры с линией не сверяются.
export function manualLineMaterials(config,day) {
  return Object.entries(day?.values || {})
    .filter(([,v])=>v?.manual===true)
    .map(([id,v])=>config?.materials?.find(m=>m.id===id)?.name || v?.materialName || id);
}
// Смена уже получает материалы с Линии: маркер живого переноса или (если маркер
// потерялся) ячейки с origin:'line'. Повторный перенос задвоил бы объём.
export function hasLiveLineImport(day,shiftId) {
  if(day?.lineImports?.[shiftId]?.mode==='live') return true;
  // Другая смена уже импортировала эту дату: её маркер и ячейки origin:'line' —
  // не наши, поэтому эвристика «маркер потерялся» по чужим данным не работает.
  if(foreignLineImports(day,shiftId).length) return false;
  return !day?.lineImports?.[shiftId] && Object.values(day?.values || {}).some(v=>v?.origin==='line');
}
// Called after durable Line archive creation and before deleting the source trips.
// The source shift ID is the import key, so retrying a partial close never doubles volume.
export async function transferClosedLine(host,shift,archive) {
  if(!archive || !archive.totalTrips) return;
  const initial=host.session();
  const guard=()=>{
    const a=host.session();
    if(!a.projectId || !a.uid || !sameTableSession(a,initial) || !a.active || !a.edit) throw Error('Нет права переносить материалы в Табель 2');
    return a;
  };
  guard();
  const object=(host.objects || []).find(o=>o.id===shift.objectId);
  if(!object) throw Error('Не найден объект смены для переноса материала');
  const period=sourcePeriod(shift);
  let remote=null;
  if(isNasProvider(initial.provider))remote=await tableRemote(host,guard);
  else if(host.transaction) {
    const policy=await host.workspace.collection('tabelNextMeta').doc('config').get();
    if(policy.exists && policy.data().enabled===true && policy.data().schema===1)
      remote=firestoreRemote(host,guard);
  }
  const store=await new Store(storageScope(initial),remote,()=>({uid:guard().uid,name:guard().name})).open();
  const confirm=async()=>{
    if(!remote)return;
    await store.flush();
    if(store.error || store.state.jobs.length)throw Error('Материал пока не подтверждён сервером: '+(store.error || 'есть очередь или конфликт')+'. Исходные рейсы сохранены.');
  };
  try {
    await store.prepareSync();
    await store.pullObject(object.id);
    if(!isNasProvider(initial.provider))await migrate(host,store,normalizedObject(object),{equipment:[],people:[]});
    await store.prepareSync();
    const configKey=object.id+'/config',base=store.get(configKey),c=base.data || D.config(normalizedObject(object));
    const dayKey=object.id+'/'+D.dayKey(period.date,period.shift);
    const stored=store.get(dayKey).data;
    const existing=stored?.lineImports?.[shift.id];
    if(existing?.mode==='live') return {skipped:'live',manual:manualLineMaterials(c,stored)};
    if(hasLiveLineImport(stored,shift.id)) return {skipped:'live'};
    if(existing) {
      if(existing.volume!==Number(archive.totalVolume)) throw Error('Перенесённый объём отличается от архива');
      await confirm();
      return;
    }
    let material=String(c.currentMaterial || '').trim();
    let direction=String(c.lineDestination || (c.destinations?.length===1 ? c.destinations[0] : '')).trim();
    if(!material || !direction) ({material,direction}=await askMaterial(material,direction,period));
    guard();
    c.currentMaterial=material;c.lineDestination=direction;
    if(!c.destinations?.includes(direction)) c.destinations=[...(c.destinations || []),direction];
    const row=materialRecord(c,material,direction);
    if(!c.materials.some(m=>m.id===row.id)) c.materials.push(row);
    if(c.start>period.date)c.start=period.date;
    if(c.end && c.end<period.date)c.end=period.date;
    if(!await store.save(configKey,c,base,'Материал и направление с Линии')) throw Error('Конфликт настроек объекта; повторите закрытие');
    const before=store.get(dayKey),day=before.data || D.createDay(c,period.date,period.shift);
    let next=day,replaced=0,replacedManual=[];
    // Вторая смена на ту же дату: снимаем вклад прежней, чтобы день показывал
    // работу одной смены, а не сумму дублей.
    const released=releaseForeignImports(day,shift.id);
    if(released.replaced) {
      next=released.day;replaced=released.replaced;replacedManual=released.manual;
    }
    next=applyVolume(next,shift.id,row,archive.totalVolume);
    const manual=[...new Set([...replacedManual.map(id=>c.materials?.find(m=>m.id===id)?.name || id),...manualLineMaterials(c,next)])];
    guard();
    if(!await store.save(dayKey,next,before,'Материал с Линии: '+material+' → '+direction)) throw Error('Конфликт переноса материала; обе версии сохранены');
    await confirm();
    return {replaced,manual};
  } finally {await store.close();}
}
