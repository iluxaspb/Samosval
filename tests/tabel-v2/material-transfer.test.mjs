import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sourcePeriod,materialRecord,applyVolume,foreignLineImports,releaseForeignImports,hasLiveLineImport} from '../../working-test/tabel-v2/material-transfer.mjs';
import * as D from '../../working-test/tabel-v2/table-domain.mjs';
test('period uses source calendar date and the proven shift type; unproven type is rejected',()=>{
 assert.deepEqual(sourcePeriod({startDate:'27.10.2026',workShift:'night',startedAt:Date.parse('2026-10-27T21:00:00+03:00')}),{date:'2026-10-27',shift:'night'});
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
// Ручная ячейка того же материала, что и в архиве (setLineValue при конфликте
// делает {origin:'line',manual:true,quantity:<ручная>}), при закрытии не должна
// получать объём архива сверху: 7 м³ прораба + 60 м³ архива = 67 м³ — это
// подмена ручного значения, а не перенос. Маркер переноса при этом пишется.
test('ручная ячейка того же материала не складывается с объёмом архива',()=>{
 const c=D.config({id:'o',name:'A'}),m=materialRecord(c,'Песок','По месту');c.materials.push(m);
 const manual={quantity:7,direction:'По месту',origin:'line',sourceId:'shift1',manual:true};
 let day={values:{[m.id]:{...manual}},lineImports:{}};
 day=applyVolume(day,'shift1',m,60);
 assert.deepEqual(day.values[m.id],manual,'ручная ячейка остаётся байт-в-байт: цифра, направление, флаг');
 assert.deepEqual(day.lineImports.shift1,{materialId:m.id,volume:60},'перенос всё равно подтверждён серверу');
});
test('old closed records remain editable in the hours ledger',()=>{
 const c=D.config({id:'o',name:'A',startDate:'2026-10-01'});c.equipment=[{id:'f',name:'Фреза',ownership:'own'}];c.request.equipment=['f'];
 const d=D.createDay(c,'2026-10-27');d.closed=true;D.setValue({kind:'equipment',entity:'f',field:'hours'},d,'12');assert.equal(d.equipment[0].hours,12);
});
// Реальный случай: «Сетевая ул.» 29.11.2026, две дневные смены на одну дату,
// вторая — повтор того же архива (207 м³ «Пушкин АБЗ-1» + 69 м³ «по месту»).
const FIRST='shift_cmd_b2bdf92cde104a01bfcd884e155cab7d';
const SECOND='shift_cmd_ad686e4d047044d1b9894625d4f24f42';
const repeatedDay=()=>{
 const c=D.config({id:'site',name:'Сетевая ул.'});
 const m1=materialRecord(c,'Щебень','Пушкин АБЗ-1');c.materials.push(m1);
 const m2=materialRecord(c,'Щебень','По месту');c.materials.push(m2);
 const fill=(day,shiftId)=>{
   let next=applyVolume(day,shiftId,m1,207);
   next=applyVolume(next,shiftId+':local',m2,69);
   return next;
 };
 return {c,m1,m2,fill};
};
test('a second shift on the same date replaces the day instead of doubling it',()=>{
 const {m1,m2,fill}=repeatedDay();
 const first=fill({values:{},lineImports:{}},FIRST);
 assert.deepEqual([m1.id,m2.id].map(id=>first.values[id].quantity),[207,69]);
 assert.equal(foreignLineImports(first,SECOND).length,2);
 const released=releaseForeignImports(first,SECOND);
 assert.equal(released.replaced,2);
 assert.deepEqual(released.manual,[]);
 assert.deepEqual(released.day.lineImports,{});
 assert.deepEqual(released.day.values,{});
 const second=fill(released.day,SECOND);
 assert.deepEqual([m1.id,m2.id].map(id=>second.values[id].quantity),[207,69],'день равен работе одной смены, а не сумме дублей');
 assert.deepEqual(Object.keys(second.lineImports).sort(),[SECOND,SECOND+':local'].sort());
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
 const {m1,m2,fill}=repeatedDay();
 const day=fill({values:{},lineImports:{}},'only_shift');
 assert.equal(foreignLineImports(day,'only_shift').length,0);
 const released=releaseForeignImports(day,'only_shift');
 assert.equal(released.replaced,0);
 assert.equal(released.day,day,'без чужих импортов день не копируется и не меняется');
 assert.deepEqual([m1.id,m2.id].map(id=>day.values[id].quantity),[207,69]);
});
test('a live marker of another shift on the same date is not mistaken for our own live import',()=>{
 const other={values:{m:{quantity:207,origin:'line'}},lineImports:{other_shift:{mode:'live'}}};
 assert.equal(hasLiveLineImport(other,'my_shift'),false);
 assert.equal(hasLiveLineImport({values:{m:{quantity:207,origin:'line'}},lineImports:{}},'my_shift'),true);
 assert.equal(hasLiveLineImport({values:{},lineImports:{my_shift:{mode:'live'}}},'my_shift'),true);
});
// Чужой импорт нацелен на ячейку, помеченную manual:true: вычитать из неё
// нельзя, маркер чужой смены при этом обязан исчезнуть, а позиция — попасть в
// список ручных. Проверяются точные данные и ключи, а не только «не упало».
test('чужой импорт не вычитается из ручной ячейки: данные и маркеры точные',()=>{
 const c=D.config({id:'o',name:'A'}),m=materialRecord(c,'Песок','По месту');c.materials.push(m);
 const day={values:{[m.id]:{quantity:7,direction:'По месту',manual:true}},
   lineImports:{other_shift:{materialId:m.id,volume:60}}};
 const released=releaseForeignImports(day,'my_shift');
 assert.equal(released.replaced,1);
 assert.deepEqual(released.manual,[m.id]);
 assert.deepEqual(released.day.values[m.id],{quantity:7,direction:'По месту',manual:true},'ручная цифра и флаг не тронуты');
 assert.deepEqual(released.day.lineImports,{},'маркер чужой смены снят');
 assert.deepEqual(day.lineImports,{other_shift:{materialId:m.id,volume:60}},'исходный день не изменён');
});
// Ячейка без origin:'line', чья цифра совпадает с суммой импортов дня, — это
// перенос прежней версии, а не ручной ввод: вклад снимается вычитанием.
test('ячейка прежней версии без origin при совпадении с импортом считается переносом',()=>{
 const c=D.config({id:'o',name:'A'}),m=materialRecord(c,'Песок','По месту');c.materials.push(m);
 const day={values:{[m.id]:{quantity:60,direction:'По месту'}},
   lineImports:{other_shift:{materialId:m.id,volume:60}}};
 const released=releaseForeignImports(day,'my_shift');
 assert.equal(released.replaced,1);
 assert.deepEqual(released.manual,[],'это не ручная позиция');
 assert.deepEqual(released.day.values,{},'клетка снята вместе с чужим вкладом');
 assert.deepEqual(released.day.lineImports,{});
});
// Ручная ячейка целиком неприкосновенна: направление — рабочее поле, которое
// прораб правит в карточке смены (shift-cards.mjs), и перенос архива не имеет
// права подменять его направлением материала. Проверяется вся ячейка deepEqual,
// а не только цифра, плюс запись маркера переноса для сервера.
test('ручная ячейка сохраняется целиком: направление прораба не подменяется направлением материала',()=>{
 const c=D.config({id:'o',name:'A'}),m=materialRecord(c,'Песок','По месту');c.materials.push(m);
 const manual={quantity:7,direction:'Пушкин АБЗ-1',origin:'line',sourceId:'shift1',manual:true};
 let day={values:{[m.id]:{...manual}},lineImports:{}};
 day=applyVolume(day,'shift1',m,60);
 assert.deepEqual(day.values[m.id],manual,'ячейка прораба не изменилась ни в одном поле, включая направление');
 assert.deepEqual(day.lineImports.shift1,{materialId:m.id,volume:60},'перенос всё равно подтверждён серверу');
});
