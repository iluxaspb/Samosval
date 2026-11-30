// Пары «материал + направление» с Линии (design §2, plan Task 2).
// Только чистые функции: без DOM и без store.mjs — считается и проверяется
// в Node, а запись в смену Табеля живёт в workspace.mjs (Task 3).

const MATERIAL_MAX=40;

// Как normalizeMaterial в direction-ui.js: trim, схлопывание пробелов, 40 символов.
export function normalizeMaterialName(value) {
  const text=String(value==null?'':value).replace(/\s+/g,' ').trim();
  return text.length>MATERIAL_MAX ? text.slice(0,MATERIAL_MAX) : text;
}

function normalizeDestination(value) {
  if(!value || typeof value!=='object') return {mode:'default',label:''};
  const mode=value.mode==='local' ? 'local' : value.mode==='object' ? 'object' : 'default';
  if(mode==='object') return {mode,label:String(value.label==null?'':value.label).trim()};
  return {mode,label:''};
}

// {material,direction} — стабильный ключ пары. Материал рейса — свой; пустой
// материал означает материал по умолчанию из labels. Пустые labels дают пустые
// строки: подстановка «имени объекта вместо пустого» — дело вызывающего (Task 4).
export function lineMaterialKey(trip,labels) {
  const source=labels && typeof labels==='object' ? labels : {};
  const material=normalizeMaterialName(trip && trip.material) || normalizeMaterialName(source.material);
  const destination=normalizeDestination(trip && trip.destination);
  if(destination.mode==='local') return {material,direction:String(source.local==null?'По месту':source.local).trim() || 'По месту'};
  if(destination.mode==='object') return {material,direction:destination.label};
  return {material,direction:String(source.direction==null?'':source.direction).trim()};
}

// [{material,direction,volume}] — полный итог смены: ГАИ и отменённые рейсы
// пропускаются, объём округляется до 0,001, порядок — материал, затем направление.
export function aggregateLineMaterials(trips,labels) {
  const groups=new Map();
  (trips || []).forEach(trip=>{
    if(!trip || trip.isGAI || trip.cancelled) return;
    const {material,direction}=lineMaterialKey(trip,labels);
    const key=material+'\u0000'+direction;
    const group=groups.get(key) || {material,direction,volume:0};
    group.volume+=(Number(trip.volume) || 0);
    groups.set(key,group);
  });
  const out=Array.from(groups.values());
  out.forEach(group=>{group.volume=Math.round(group.volume*1000)/1000;});
  out.sort((a,b)=>a.material.localeCompare(b.material,'ru') || a.direction.localeCompare(b.direction,'ru'));
  return out;
}
