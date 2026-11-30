import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sourcePeriod,materialRecord,applyVolume,directionGroups,directionImportKey,foreignLineImports,releaseForeignImports,hasLiveLineImport} from '../../working-test/tabel-v2/material-transfer.mjs';
import * as D from '../../working-test/tabel-v2/table-domain.mjs';
test('period uses source calendar date, day/night start metadata; invalid source is rejected',()=>{
 assert.deepEqual(sourcePeriod({startDate:'27.10.2026',startedAt:Date.parse('2026-10-27T21:00:00+03:00')}),{date:'2026-10-27',shift:'night'});
 assert.equal(sourcePeriod({startDate:'2026-10-27',workShift:'day'}).shift,'day');
 assert.throws(()=>sourcePeriod({startDate:'garbage'}));assert.throws(()=>sourcePeriod({startDate:'2026-10-27'}));
});
test('material identity includes destination; retry never doubles; independent shifts accumulate',()=>{
 const c=D.config({id:'o',name:'A'}),m=materialRecord(c,'Гранулят','Пушкин');c.materials.push(m);
 assert.equal(materialRecord(c,'Гранулят','Пушкин').id,m.id);
 assert.notEqual(materialRecord(c,'Гранулят','АБЗ').id,m.id);
 let d={values:{},lineImports:{}};d=applyVolume(d,'shift1',m,300);d=applyVolume(d,'shift1',m,300);assert.equal(d.values[m.id].quantity,300);
 d=applyVolume(d,'shift2',m,20);assert.equal(d.values[m.id].quantity,320);assert.throws(()=>applyVolume(d,'shift1',m,310));
 assert.throws(()=>applyVolume(d,'shift3',m,-1));
});
test('old closed records remain editable in the hours ledger',()=>{
 const c=D.config({id:'o',name:'A',startDate:'2026-10-01'});c.equipment=[{id:'f',name:'Фреза',ownership:'own'}];c.request.equipment=['f'];
 const d=D.createDay(c,'2026-10-27');d.closed=true;D.setValue({kind:'equipment',entity:'f',field:'hours'},d,'12');assert.equal(d.equipment[0].hours,12);
});
// Реальный случай: «Сетевая ул.» 29.11.2026, две дневные смены на одну дату,
// вторая — повтор того же архива (207 м³ «Пушкин АБЗ-1» + 69 м³ «по месту»).
const repeatedDay=()=>{
 const c=D.config({id:'site',name:'Сетевая ул.'});
 const logs=[{id:'a',truckId:'t1',volume:207,destination:{mode:'default'}},
   {id:'b',truckId:'t2',volume:69,destination:{mode:'local'}}];
 const groups=directionGroups(logs,{objectLabel:'Сетевая ул.',defaultLabel:'Пушкин АБЗ-1'});
 const material=g=>{const m=materialRecord(c,'Щебень',g.label);if(!c.materials.some(x=>x.id===m.id))c.materials.push(m);return m;};
 const fill=(day,shiftId)=>{let next=day;for(const g of groups)next=applyVolume(next,directionImportKey(shiftId,g),material(g),g.volume);return next;};
 return {c,groups,fill,material};
};
test('a second shift on the same date replaces the day instead of doubling it',()=>{
 const {groups,fill,material}=repeatedDay();
 const first=fill({values:{},lineImports:{}},'shift_cmd_b2bdf92cde104a01bfcd884e155cab7d');
 const ids=groups.map(material).map(m=>m.id);
 assert.deepEqual(ids.map(id=>first.values[id].quantity),[207,69]);
 assert.equal(foreignLineImports(first,'shift_cmd_ad686e4d047044d1b9894625d4f24f42').length,2);
 const released=releaseForeignImports(first,'shift_cmd_ad686e4d047044d1b9894625d4f24f42');
 assert.equal(released.replaced,2);
 assert.deepEqual(released.manual,[]);
 assert.deepEqual(released.day.lineImports,{});
 assert.deepEqual(released.day.values,{});
 const second=fill(released.day,'shift_cmd_ad686e4d047044d1b9894625d4f24f42');
 assert.deepEqual(ids.map(id=>second.values[id].quantity),[207,69],'день равен работе одной смены, а не сумме дублей');
 assert.deepEqual(Object.keys(second.lineImports).sort(),groups.map(g=>directionImportKey('shift_cmd_ad686e4d047044d1b9894625d4f24f42',g)).sort());
});
test('a manual cell on the repeated date is kept and reported, not reduced',()=>{
 const c=D.config({id:'o',name:'A'}),m=materialRecord(c,'Гранулят','Пушкин');c.materials.push(m);
 let day=applyVolume({values:{},lineImports:{}},'shift1',m,207);
 day={...day,values:{...day.values,[m.id]:{quantity:50,manual:true}}};
 const released=releaseForeignImports(day,'shift2');
 assert.equal(released.replaced,1);
 assert.equal(released.day.values[m.id].quantity,50,'ручная цифра не вычитается');
 assert.deepEqual(released.manual,[m.id]);
 assert.deepEqual(released.day.lineImports,{});
});
test('a single shift still imports normally: nothing to replace, volume applied once',()=>{
 const {groups,fill,material}=repeatedDay();
 const day=fill({values:{},lineImports:{}},'only_shift');
 assert.equal(foreignLineImports(day,'only_shift').length,0);
 const released=releaseForeignImports(day,'only_shift');
 assert.equal(released.replaced,0);
 assert.equal(released.day,day,'без чужих импортов день не копируется и не меняется');
 assert.deepEqual(groups.map(material).map(m=>day.values[m.id].quantity),[207,69]);
});
test('a live marker of another shift on the same date is not mistaken for our own live import',()=>{
 const other={values:{m:{quantity:207,origin:'line'}},lineImports:{other_shift:{mode:'live'}}};
 assert.equal(hasLiveLineImport(other,'my_shift'),false);
 assert.equal(hasLiveLineImport({values:{m:{quantity:207,origin:'line'}},lineImports:{}},'my_shift'),true);
 assert.equal(hasLiveLineImport({values:{},lineImports:{my_shift:{mode:'live'}}},'my_shift'),true);
});
