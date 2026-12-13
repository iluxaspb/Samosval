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
  // Пара ищется по нормализованному ключу (регистр, ё/е, пробелы): иначе
  // «Гранулят/По месту» и «Гранулят/по месту» плодили две строки справочника.
  const key=D.materialPairKey(name,direction);
  const found=c.materials.find(m=>D.materialPairKey(m.name,m.direction||'')===key);
  return found || {id:D.uid(),name,direction,unit:'м³',section:'granulate'};
}
export const LOCAL_DIRECTION_LABEL='по месту';
// A trip carries its destination as {mode:'default'|'local'|'object',label?}.
// Missing destination keeps the old single-direction behaviour.
export function directionKey(trip) {
  const destination=trip?.destination;
  if(destination?.mode==='local') return 'local';
  if(destination?.mode==='object') {
    const label=String(destination.label || '').trim();
    if(label) return 'object:'+label;
  }
  return 'default';
}
export function directionLabel(trip,{objectLabel='',defaultLabel=''}={}) {
  const fallback=String(defaultLabel || objectLabel || '').trim();
  const destination=trip?.destination;
  if(destination?.mode==='local') return LOCAL_DIRECTION_LABEL;
  if(destination?.mode==='object') return String(destination.label || '').trim() || fallback;
  return fallback;
}
// Group archive trips by destination. GAI trips stay in the archive but never
// carry material volume, so they are excluded exactly like archive.totalVolume.
export function directionGroups(logs,{objectLabel='',defaultLabel=''}={}) {
  const groups=new Map();
  for(const log of logs || []) {
    if(!log || log.isGAI) continue;
    const key=directionKey(log);
    if(!groups.has(key))
      groups.set(key,{key,mode:key==='default'?'default':key==='local'?'local':'object',label:directionLabel(log,{objectLabel,defaultLabel}),volume:0,trips:[]});
    const group=groups.get(key),volume=Number(log.volume ?? 0);
    if(!Number.isFinite(volume) || volume<0) throw Error('Некорректный объём рейса в архиве смены');
    group.volume=Math.round((group.volume+volume)*1000)/1000;
    group.trips.push(log);
  }
  const order=group=>group.mode==='default'?0:group.mode==='local'?1:2;
  return [...groups.values()].sort((a,b)=>order(a)-order(b));
}
// The default direction keeps the historical shift.id key, so retries and
// archives imported by the previous version stay valid.
export function directionImportKey(shiftId,group) {
  return group?.mode==='default' ? shiftId : shiftId+':'+group.key;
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
  // Живой маркер {mode:'live'} без объёма — не перенос: его заменяем настоящим.
  if(previous && previous.mode!=='live') {
    if(previous.materialId!==material.id || previous.volume!==volume) throw Error('Эта смена уже перенесена с другими значениями. Проверьте историю табеля.');
    return next;
  }
  const old=next.values[material.id] || {};
  // Ручная ячейка (manual:true) — ввод прораба, а не объём с Линии: её нельзя ни
  // складывать с архивом (7 м³ + 60 м³ = 67 м³), ни подменять направление — оно
  // рабочее поле, которое прораб правит в карточке смены. Ячейка остаётся как
  // есть целиком; маркер переноса всё равно пишем, серверу нужно подтверждение.
  next.values[material.id]=old.manual===true
    ? {...old}
    : {...old,quantity:Math.round(((old.quantity || 0)+volume)*1000)/1000,direction:material.direction};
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
// Ячейки живой записи этой смены и их суммарный объём (ручную цифру прораба
// manual:true не считаем — это его правка, а не объём с Линии).
export function liveLineCells(day,shiftId) {
  return Object.entries(day?.values || {})
    .filter(([,v])=>v?.origin==='line'&&v?.sourceId===shiftId&&v?.manual!==true&&Number.isFinite(Number(v.quantity)))
    .map(([materialId,v])=>({materialId,volume:Number(v.quantity)}));
}
export function liveLineVolume(day,shiftId) {
  return liveLineCells(day,shiftId).reduce((sum,cell)=>sum+cell.volume,0);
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
    const storedRaw=store.get(dayKey).data;
    const total=Number(archive.totalVolume||0);
    let stored=storedRaw;
    const liveNow=storedRaw && (storedRaw.lineImports?.[shift.id]?.mode==='live' || hasLiveLineImport(storedRaw,shift.id));
    if(liveNow) {
      const liveCells=liveLineCells(storedRaw,shift.id);
      const vol=liveCells.reduce((sum,cell)=>sum+cell.volume,0);
      if(vol>0 && Math.abs(vol-total)<=0.0005) {
        // Живой синк уже записал ровно объём архива — не задваиваем. Пишем
        // подтверждение переноса и снимаем live-метку, чтобы сервер принял
        // закрытие.
        let next=D.copy(storedRaw);next.lineImports ||= {};
        for(const [k,v] of Object.entries(next.lineImports))
          if((k===shift.id||k.startsWith(shift.id+':'))&&v?.mode==='live') delete next.lineImports[k];
        // Вклад прежней смены на ту же дату снимаем и здесь, до подтверждения:
        // иначе день равен работе двух смен, сервер отвечает material-over-import
        // и закрытие повторяется вечно (случай «Сетевая ул.»).
        const released=releaseForeignImports(next,shift.id);
        const replacedManual=released.replaced?released.manual:[];
        if(released.replaced) next=released.day;
        // Снятие чужого вклада вычитает объём из общей ячейки, поэтому объём
        // живой записи этой смены возвращаем на место: день = работа одной смены.
        // Ручную цифру не переписываем ни при каких условиях: liveLineCells
        // отбрасывает manual:true, а проверка ниже держит это правило явно.
        for(const cell of liveCells) {
          const own=storedRaw.values?.[cell.materialId] || {};
          next.values ||= {};
          next.values[cell.materialId]=own.manual===true ? {...own} : {...own,quantity:cell.volume};
          next.lineImports[shift.id+':'+cell.materialId]={materialId:cell.materialId,volume:cell.volume};
        }
        const beforeNow=store.get(dayKey);
        if(!await store.save(dayKey,next,beforeNow,'Материал с Линии: подтверждение живого переноса')) throw Error('Конфликт подтверждения материала; обе версии сохранены');
        await confirm();
        const manual=[...new Set([...replacedManual.map(id=>c.materials?.find(m=>m.id===id)?.name || id),...manualLineMaterials(c,next)])];
        return {confirmed:'live',replaced:released.replaced,manual};
      }
      // Живой объём не совпал с архивом (рейсы изменились после prepare или
      // остались ячейки прошлого состояния) либо метка есть, а ячеек нет.
      // Раньше такой случай возвращал skipped и смена навсегда упиралась в
      // 409 material-not-confirmed. Снимаем устаревшие live-ячейки и
      // переносим архив заново — закрытие сверяется с замороженным архивом.
      const cleaned=D.copy(storedRaw);cleaned.lineImports ||= {};
      for(const [k,v] of Object.entries(cleaned.lineImports))
        if((k===shift.id||k.startsWith(shift.id+':'))&&v?.mode==='live') delete cleaned.lineImports[k];
      for(const [id,cell] of Object.entries(cleaned.values||{}))
        if(cell?.origin==='line'&&cell?.sourceId===shift.id&&cell?.manual!==true) {
          delete cleaned.values[id];
          if(Array.isArray(cleaned.materialIds)) cleaned.materialIds=cleaned.materialIds.filter(x=>x!==id);
        }
      stored=cleaned;
    }
    let material=String(c.currentMaterial || '').trim();
    let direction=String(c.lineDestination || (c.destinations?.length===1 ? c.destinations[0] : '')).trim();
    const groupsFor=label=>Array.isArray(archive.logs) && archive.logs.length
      ? directionGroups(archive.logs,{objectLabel:object.name,defaultLabel:label})
      : [{key:'default',mode:'default',label:label || String(object.name || '').trim(),volume:D.numeric(archive.totalVolume) ?? 0,trips:[]}];
    const expected=groupsFor(direction),sum=expected.reduce((n,g)=>n+g.volume,0);
    if(Math.abs(sum-Number(archive.totalVolume || 0))>0.0005) throw Error('Направления рейсов не сходятся с объёмом архива');
    const imports=expected.map(group=>({group,key:directionImportKey(shift.id,group)}));
    const previous=stored?.lineImports || {},done=imports.filter(x=>previous[x.key]);
    if(done.length) {
      const matches=done.length===imports.length && imports.every(x=>previous[x.key].volume===x.group.volume);
      // Архив, перенесённый прежней версией, держит одну запись shift.id со всем объёмом.
      const legacy=imports.length>1 && done.length===1 && previous[shift.id]?.volume===Number(archive.totalVolume);
      if(!matches && !legacy) throw Error('Перенесённый объём отличается от архива');
      await confirm();
      return;
    }
    if(!material || !direction) ({material,direction}=await askMaterial(material,direction,period));
    guard();
    c.currentMaterial=material;c.lineDestination=direction;
    c.materials ||= [];
    const destinations=[...(c.destinations || [])];
    const plan=groupsFor(direction).map(group=>({group,key:directionImportKey(shift.id,group),material:materialRecord(c,material,group.label)}));
    for(const item of plan) {
      if(!c.materials.some(m=>m.id===item.material.id)) c.materials.push(item.material);
      const label=String(item.material.direction || item.group.label || '').trim();
      if(label && !destinations.includes(label)) destinations.push(label);
    }
    c.destinations=destinations;
    if(c.start>period.date)c.start=period.date;
    if(c.end && c.end<period.date)c.end=period.date;
    if(!await store.save(configKey,c,base,'Материал и направление с Линии')) throw Error('Конфликт настроек объекта; повторите закрытие');
    const before=store.get(dayKey),day=stored || before.data || D.createDay(c,period.date,period.shift);
    let next=day,replaced=0,replacedManual=[];
    // Вторая смена на ту же дату: снимаем вклад прежней, чтобы день показывал
    // работу одной смены, а не сумму дублей.
    const released=releaseForeignImports(day,shift.id);
    if(released.replaced) {
      next=released.day;replaced=released.replaced;replacedManual=released.manual;
    }
    for(const item of plan) next=applyVolume(next,item.key,item.material,item.group.volume);
    const manual=[...new Set([...replacedManual.map(id=>c.materials?.find(m=>m.id===id)?.name || id),...manualLineMaterials(c,next)])];
    guard();
    if(!await store.save(dayKey,next,before,'Материал с Линии: '+material+' → '+plan.map(x=>x.group.label).join(', '))) throw Error('Конфликт переноса материала; обе версии сохранены');
    await confirm();
    return {replaced,manual};
  } finally {await store.close();}
}
