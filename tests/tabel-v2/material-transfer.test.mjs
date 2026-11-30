import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sourcePeriod,materialRecord,applyVolume,applyLinePairs,directionGroups,directionImportKey,foreignLineImports,releaseForeignImports,hasLiveLineImport,liveLineCells,liveLineVolume} from '../../working-test/tabel-v2/material-transfer.mjs';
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
// Реальный случай «Сетевая ул.» 30.11.2026: живой синк записал только маркер
// {mode:'live'} (рейсы ещё не пришли), а затем ячейки снялись — смена не
// закрывалась: сервер отвечал material-not-confirmed. Маркер без ячеек не
// считается переносом, и объём берётся из ячеек этой смены.
test('a live marker without cells is not a transfer: volume comes from this shift cells only',()=>{
 const empty={values:{},lineImports:{shift1:{mode:'live'}}};
 assert.deepEqual(liveLineCells(empty,'shift1'),[]);
 assert.equal(liveLineVolume(empty,'shift1'),0);
 const filled={values:{m1:{quantity:15,origin:'line',sourceId:'shift1'},m2:{quantity:30,origin:'line',sourceId:'shift1'}},
   lineImports:{shift1:{mode:'live'}}};
 assert.deepEqual(liveLineCells(filled,'shift1'),[{materialId:'m1',volume:15},{materialId:'m2',volume:30}]);
 assert.equal(liveLineVolume(filled,'shift1'),45);
 assert.equal(liveLineVolume({values:{m1:{quantity:15,origin:'line',sourceId:'shift2'}}},'shift1'),0);
});
test('a live marker is replaced by a real import instead of blocking the retry',()=>{
 const c=D.config({id:'o',name:'A'}),m=materialRecord(c,'Гранулят','по месту');c.materials.push(m);
 const day={values:{},lineImports:{shift1:{mode:'live'}}};
 const next=applyVolume(day,'shift1',m,45);
 assert.deepEqual(next.lineImports.shift1,{materialId:m.id,volume:45});
 assert.equal(next.values[m.id].quantity,45);
});
test('stale live cells are found by normalized pair, not by raw direction spelling',()=>{
 const c=D.config({id:'o',name:'A'});
 const m={id:'m1',name:'Гранулят',direction:'по месту',unit:'м³',section:'granulate'};c.materials.push(m);
 const values={m1:{quantity:15,origin:'line',sourceId:'shift1',direction:'по месту'}};
 assert.deepEqual(D.staleLineCells(c,values,[{material:'Гранулят',direction:'По месту',volume:15}],'shift1'),[],
   'регистр направления не должен снимать только что записанную ячейку');
 assert.deepEqual(D.staleLineCells(c,values,[{material:'Обочина',direction:'По месту',volume:30}],'shift1'),
   [{id:'m1',name:'Гранулят',direction:'по месту'}]);
});
// Восстановление живого переноса из рейсов архива: у рейсов бывают разные
// материалы, поэтому пишем пары «материал + направление», а не одну строку
// на всю смену. Строка справочника ищется по нормализованному ключу.
test('archive trips are imported per material pair and a retry never doubles volume',()=>{
 const c=D.config({id:'o',name:'A'});
 const existing={id:'m1',name:'Гранулят',direction:'по месту',unit:'м³',section:'granulate'};c.materials.push(existing);
 assert.equal(materialRecord(c,'Гранулят','По месту').id,'m1','регистр направления не плодит вторую строку справочника');
 const pairs=[{material:'Гранулят',direction:'По месту',volume:15},{material:'Обочина',direction:'По месту',volume:30}];
 const day={values:{},lineImports:{shift1:{mode:'live'}}};
 const next=applyLinePairs(day,c,pairs,'shift1');
 assert.equal(next.values.m1.quantity,15);
 assert.equal(next.values.m1.direction,'по месту');
 assert.deepEqual(next.lineImports['shift1:m1'],{materialId:'m1',volume:15});
 const ob=materialRecord(c,'Обочина','По месту');
 assert.deepEqual(next.lineImports['shift1:'+ob.id],{materialId:ob.id,volume:30});
 assert.equal(Object.values(next.values).reduce((n,v)=>n+v.quantity,0),45);
 const again=applyLinePairs(next,c,pairs,'shift1');
 assert.equal(again.values.m1.quantity,15,'повтор не прибавляет объём');
 assert.equal(Object.values(again.values).reduce((n,v)=>n+v.quantity,0),45);
});
