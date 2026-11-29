import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../../working-test/tabel-v2/table-domain.mjs';
import {directionGroups,directionImportKey,materialRecord,applyVolume} from '../../working-test/tabel-v2/material-transfer.mjs';

const trip=(id,volume,destination)=>({id,truckId:'truck-'+id,volume,destination});
const logs=[
  trip('a',24,{mode:'default'}),
  trip('b',24), // no destination means the shift's default direction
  trip('c',16,{mode:'local'}),
  trip('d',8,{mode:'object',label:'Новгородский пр.'}),
  {...trip('gai',100,{mode:'local'}),isGAI:true},
];

function objectConfig(materials){
  return {...D.config({id:'site',name:'Объект'}),lineDestination:'Пушкин',
    destinations:['Пушкин','по месту','Новгородский пр.'],materials};
}
const base={id:'m-base',name:'гранулят',unit:'м³',section:'granulate',direction:'Пушкин'};
const local={id:'m-local',name:'гранулят',unit:'м³',section:'granulate',direction:'по месту'};
const object={id:'m-object',name:'гранулят',unit:'м³',section:'granulate',direction:'Новгородский пр.'};
const shift=(values)=>({date:'2026-10-27',shift:'day',equipment:[],people:[],values});

test('trips are grouped by destination; GAI trips are excluded and volumes sum to the archive total',()=>{
  const groups=directionGroups(logs,{objectLabel:'Пушкин',defaultLabel:'Пушкин'});
  assert.deepEqual(groups.map(g=>g.mode),['default','local','object']);
  assert.deepEqual(groups.map(g=>g.label),['Пушкин','по месту','Новгородский пр.']);
  assert.deepEqual(groups.map(g=>g.volume),[48,16,8]);
  assert.equal(groups.reduce((n,g)=>n+g.volume,0),72);
  assert.deepEqual(groups.map(g=>g.trips.map(t=>t.id)),[['a','b'],['c'],['d']]);
});
test('default direction falls back to the shift object when the tabel setting is empty',()=>{
  const [group]=directionGroups([trip('a',5)],{objectLabel:'Пушкин',defaultLabel:''});
  assert.equal(group.label,'Пушкин');
  assert.equal(group.mode,'default');
  assert.deepEqual(directionGroups([],{objectLabel:'Пушкин',defaultLabel:'Пушкин'}),[]);
});
test('default group keeps the old shift.id import key; directions use shift.id:<key>',()=>{
  const groups=directionGroups(logs,{objectLabel:'Пушкин',defaultLabel:'Пушкин'});
  assert.deepEqual(groups.map(g=>directionImportKey('shift-1',g)),[
    'shift-1',
    'shift-1:local',
    'shift-1:object:Новгородский пр.',
  ]);
  let day={values:{},lineImports:{}};
  const c=objectConfig([base,local,object]);
  day=applyVolume(day,'shift-1',materialRecord(c,'гранулят','Пушкин'),48);
  day=applyVolume(day,'shift-1:local',materialRecord(c,'гранулят','по месту'),16);
  day=applyVolume(day,'shift-1:object:Новгородский пр.',materialRecord(c,'гранулят','Новгородский пр.'),8);
  assert.deepEqual(Object.keys(day.lineImports).sort(),[
    'shift-1',
    'shift-1:local',
    'shift-1:object:Новгородский пр.',
  ]);
  assert.deepEqual(Object.values(day.values).map(v=>v.quantity).sort((a,b)=>a-b),[8,16,48]);
});
test('granulate section gets direction rows next to the base row and a daily material total',()=>{
  const c=objectConfig([base,local,object]);
  const day=shift({
    'm-base':{quantity:48,direction:'Пушкин'},
    'm-local':{quantity:16,direction:'по месту'},
    'm-object':{quantity:8,direction:'Новгородский пр.'},
  });
  const rr=D.rows(c,[day]);
  const names=rr.map(r=>r.name);
  const baseIndex=names.indexOf('гранулят · м³ · Пушкин');
  const localIndex=names.indexOf('гранулят · по месту');
  const objectIndex=names.indexOf('гранулят · Новгородский пр.');
  const totalIndex=names.indexOf('Всего материала за день');
  assert(baseIndex>=0&&localIndex>baseIndex&&objectIndex>localIndex&&totalIndex>objectIndex);
  const row=(id)=>rr.find(r=>r.id===id);
  assert.equal(D.value(row('m-base'),day),48);
  assert.equal(D.value(row('m-local'),day),16);
  assert.equal(D.value(row('m-object'),day),8);
  const total=row('total:granulate');
  assert.equal(total.kind,'total');
  assert.equal(D.value(total,day),72);
  assert.throws(()=>D.setValue(total,day,'70'));
  assert.equal(D.value(total,shift({'m-base':{quantity:48,direction:'Пушкин'}})),null,
    'a day without directions shows no total');
});
test('without directions the granulate section and totals stay exactly as before',()=>{
  const c=objectConfig([base]);
  const day=shift({'m-base':{quantity:72,direction:'Пушкин'}});
  const rr=D.rows(c,[day]);
  assert.deepEqual(rr.map(r=>r.name),[
    'Своя техника','Поступление','Гранулят','гранулят · м³ · Пушкин','Объём работ','ИТР','Рабочие',
  ]);
  assert.equal(rr.some(r=>r.kind==='total'),false);
  assert.equal(D.value(rr.find(r=>r.id==='m-base'),day),72);
});
test('legacy objects without a proven default direction keep the old ungrouped layout',()=>{
  const abz={id:'m-abz',name:'гранулят',unit:'м³',section:'granulate',direction:'АБЗ'};
  const c={...objectConfig([base,abz]),lineDestination:'',destinations:['Пушкин','АБЗ']};
  const day=shift({'m-base':{quantity:48,direction:'Пушкин'},'m-abz':{quantity:8,direction:'АБЗ'}});
  const rr=D.rows(c,[day]);
  assert.deepEqual(rr.map(r=>r.name),[
    'Своя техника','Поступление','Гранулят','гранулят · м³ · Пушкин','гранулят · м³ · АБЗ','Объём работ','ИТР','Рабочие',
  ]);
  assert.equal(rr.some(r=>r.kind==='total'),false);
  const single={...c,lineDestination:'',destinations:['Пушкин'],materials:[base]};
  assert.equal(D.rows(single,[shift({'m-base':{quantity:48,direction:'Пушкин'}})]).some(r=>r.kind==='total'),false);
});
test('existing total and work rows keep working with direction materials',()=>{
  const work={id:'w',name:'Фрезерование',unit:'м²'};
  const c={...objectConfig([base,local,object]),works:[work]};
  const day=shift({
    'm-base':{quantity:48,direction:'Пушкин'},
    'm-local':{quantity:16,direction:'по месту'},
    'm-object':{quantity:8,direction:'Новгородский пр.'},
    w:{quantity:900},
  });
  assert.deepEqual(D.totals(c,[day]).filter(x=>x.kind==='materials').map(x=>x.quantity).sort((a,b)=>a-b),[8,16,48]);
  assert.equal(D.value(D.rows(c,[day]).find(r=>r.id==='w'),day),900);
});
