import * as D from './table-domain.mjs';
import {lineCalendarDate} from './domain.mjs';
import {Store,firestoreRemote} from './store.mjs';
import {storageScope,tableRemote,sameTableSession,isNasProvider} from './backend.mjs';
import {migrate,normalizedObject} from './migration.mjs';
import {dialog,field,input} from './messages.mjs';

export function sourcePeriod(shift) {
  const date=lineCalendarDate(shift.startDate);
  let kind=shift.workShift || shift.kind;
  if(!['day','night'].includes(kind)) {
    if(!Number.isFinite(Number(shift.startedAt)) || !Number(shift.startedAt)) throw Error('Не определена дневная/ночная смена Линии');
    const hour=Number(new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Moscow',hour:'2-digit',hourCycle:'h23'}).format(new Date(Number(shift.startedAt))));
    kind=hour>=8 && hour<20 ? 'day' : 'night';
  }
  return {date,shift:kind};
}
export function materialRecord(c,name,direction) {
  const found=c.materials.find(m=>m.name===name && m.direction===direction);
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
export function materialDirectionGroups(logs,{shiftMaterial='',fallbackMaterial='',objectLabel='',defaultLabel=''}={}) {
  const groups=new Map();
  for(const log of logs || []) {
    if(!log || log.isGAI) continue;
    const material=String(log.material || shiftMaterial || fallbackMaterial || '').trim();
    if(!material) continue;
    const key=directionKey(log),compound=JSON.stringify([material,key]);
    if(!groups.has(compound)) {
      const group=directionGroups([log],{objectLabel,defaultLabel})[0];
      groups.set(compound,{...group,material,volume:0,trips:[]});
    }
    const group=groups.get(compound),volume=Number(log.volume ?? 0);
    if(!Number.isFinite(volume) || volume<0) throw Error('Некорректный объём рейса в архиве смены');
    group.volume=Math.round((group.volume+volume)*1000)/1000;
    group.trips.push(log);
  }
  return [...groups.values()];
}
export function materialImportKey(shiftId,material,direction) {
  return shiftId+':material:'+encodeURIComponent(String(material).trim())+':'+direction;
}
export function resolveMaterialImports(shiftId,groups,lineImports={}) {
  const defaultGroup=groups.find(group=>group.mode==='default');
  const defaultMaterial=defaultGroup?.material;
  const entries=groups.map(group=>({group,key:defaultGroup && group.material===defaultMaterial
    ? directionImportKey(shiftId,group):materialImportKey(shiftId,group.material,group.key)}));
  const legacyGroup=defaultGroup;
  const legacyVolume=lineImports[shiftId]?.volume;
  const aggregateLegacy=legacyVolume!==undefined && groups.length>1 && legacyVolume===groups.reduce((sum,group)=>sum+group.volume,0);
  const legacyEntry=!aggregateLegacy && legacyGroup && legacyVolume===legacyGroup.volume
    ? entries.find(item=>item.group===legacyGroup):null;
  if(legacyVolume!==undefined && !aggregateLegacy && !legacyEntry) throw Error('Перенесённый объём отличается от архива');
  const alreadyImported=aggregateLegacy ? [] : entries.filter(item=>item!==legacyEntry && lineImports[item.key]);
  for(const item of alreadyImported) {
    const old=lineImports[item.key];
    if(old.volume!==item.group.volume) throw Error('Перенесённый объём отличается от архива');
  }
  if(legacyEntry) alreadyImported.push(legacyEntry);
  return {alreadyImported,pending:aggregateLegacy ? entries : entries.filter(item=>!alreadyImported.includes(item))};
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
    const before=store.get(dayKey),day=before.data || D.createDay(c,period.date,period.shift);
    let material=String(c.currentMaterial || '').trim();
    let direction=String(c.lineDestination || (c.destinations?.length===1 ? c.destinations[0] : '')).trim();
    const groupsFor=label=>Array.isArray(archive.logs) && archive.logs.length
      ? materialDirectionGroups(archive.logs,{shiftMaterial:material,fallbackMaterial:material || 'Материал с Линии',objectLabel:object.name,defaultLabel:label})
      : [{key:'default',mode:'default',label:label || String(object.name || '').trim(),material,volume:D.numeric(archive.totalVolume) ?? 0,trips:[]}];
    const expected=groupsFor(direction),sum=expected.reduce((n,g)=>n+g.volume,0);
    if(Math.abs(sum-Number(archive.totalVolume || 0))>0.0005) throw Error('Направления рейсов не сходятся с объёмом архива');
    const previous=day.lineImports || {},resolved=resolveMaterialImports(shift.id,expected,previous);
    if(!resolved.pending.length) {
      await confirm();
      return;
    }
    if(!material || !direction) ({material,direction}=await askMaterial(material,direction,period));
    guard();
    c.currentMaterial=material;c.lineDestination=direction;
    c.materials ||= [];
    const destinations=[...(c.destinations || [])];
    const pending=resolveMaterialImports(shift.id,groupsFor(direction),day.lineImports || {}).pending;
    const plan=pending.map(({group,key})=>({group,key,material:materialRecord(c,group.material,group.label)}));
    for(const item of plan) {
      if(!c.materials.some(m=>m.id===item.material.id)) c.materials.push(item.material);
      const label=String(item.material.direction || item.group.label || '').trim();
      if(label && !destinations.includes(label)) destinations.push(label);
    }
    c.destinations=destinations;
    if(c.start>period.date)c.start=period.date;
    if(c.end && c.end<period.date)c.end=period.date;
    if(!await store.save(configKey,c,base,'Материал и направление с Линии')) throw Error('Конфликт настроек объекта; повторите закрытие');
    let next=day;
    for(const item of plan) next=applyVolume(next,item.key,item.material,item.group.volume);
    guard();
    if(!await store.save(dayKey,next,before,'Материал с Линии: '+material+' → '+plan.map(x=>x.group.label).join(', '))) throw Error('Конфликт переноса материала; обе версии сохранены');
    await confirm();
  } finally {await store.close();}
}
