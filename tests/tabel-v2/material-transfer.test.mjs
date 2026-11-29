import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sourcePeriod,materialRecord,applyVolume,materialDirectionGroups,materialImportKey,directionImportKey,resolveMaterialImports} from '../../working-test/tabel-v2/material-transfer.mjs';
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
test('material groups use shift material for empty logs and isolate explicit materials by direction',()=>{
 const groups=materialDirectionGroups([
  {id:'default-local',volume:4,destination:{mode:'local'}},
  {id:'sand-local',volume:5,material:'Песок',destination:{mode:'local'}},
  {id:'sand-object',volume:7,material:'Песок',destination:{mode:'object',label:'АБЗ'}},
  {id:'curb-local',volume:8,material:'Обочина',destination:{mode:'local'}},
  {id:'gai',volume:100,material:'Песок',isGAI:true}
 ],{shiftMaterial:'Гранулят',objectLabel:'Пушкин',defaultLabel:'Пушкин'});
 assert.deepEqual(groups.map(g=>[g.material,g.key,g.volume]),[
  ['Гранулят','local',4],['Песок','local',5],['Песок','object:АБЗ',7],['Обочина','local',8]
 ]);
});
test('material import keys distinguish every material-direction pair and remain deterministic',()=>{
 assert.equal(materialImportKey('s1','Песок','local'), 's1:material:%D0%9F%D0%B5%D1%81%D0%BE%D0%BA:local');
 assert.equal(materialImportKey('s1','Песок','local'),materialImportKey('s1','Песок','local'));
 assert.notEqual(materialImportKey('s1','Песок','local'),materialImportKey('s1','Обочина','local'));
});
test('empty shift material uses safe fallback to retain default-material volumes',()=>{
 const groups=materialDirectionGroups([{volume:12,destination:{mode:'local'}}],{shiftMaterial:'',fallbackMaterial:'Гранулят'});
 assert.deepEqual(groups.map(g=>[g.material,g.volume]),[['Гранулят',12]]);
});
test('aggregate legacy shift total does not mark individual material groups imported',()=>{
 const groups=[{material:'Гранулят',key:'default',mode:'default',volume:12},{material:'Песок',key:'local',mode:'local',volume:5}];
 const result=resolveMaterialImports('s1',groups,{s1:{materialId:'old',volume:17}});
 assert.deepEqual(result.pending.map(x=>x.group.material),['Гранулят','Песок']);
 assert.equal(result.alreadyImported.length,0);
});
test('exact legacy default group is imported while other material groups remain pending',()=>{
 const groups=[{material:'Гранулят',key:'default',mode:'default',volume:12},{material:'Песок',key:'local',mode:'local',volume:5}];
 const result=resolveMaterialImports('s1',groups,{s1:{materialId:'old',volume:12}});
 assert.deepEqual(result.pending.map(x=>x.group.material),['Песок']);
 assert.equal(result.alreadyImported.length,1);
});
test('partially imported material groups remain pending only when absent; existing groups do not double',()=>{
 const groups=[{material:'Гранулят',key:'local',mode:'local',volume:12},{material:'Песок',key:'local',mode:'local',volume:5}];
 const key=materialImportKey('s1','Гранулят','local');
 const result=resolveMaterialImports('s1',groups,{[key]:{materialId:'m1',volume:12}});
 assert.deepEqual(result.pending.map(x=>x.group.material),['Песок']);
 assert.equal(result.alreadyImported.length,1);
});
test('mismatched legacy aggregate blocks partial transfer instead of skipping default material',()=>{
 const groups=[{material:'Гранулят',key:'default',mode:'default',volume:12},{material:'Песок',key:'local',mode:'local',volume:5}];
 assert.throws(()=>resolveMaterialImports('s1',groups,{s1:{materialId:'old',volume:10}}),/Перенесённый объём отличается от архива/);
});
test('material groups without default group get unique import keys per pair',()=>{
 const groups=[{material:'Песок',key:'local',mode:'local',volume:5},{material:'Обочина',key:'object:AБЗ',mode:'object',volume:7}];
 const result=resolveMaterialImports('s1',groups,{});
 assert.deepEqual(result.pending.map(item=>item.key),[
  materialImportKey('s1','Песок','local'),materialImportKey('s1','Обочина','object:AБЗ')
 ]);
});
test('old closed records remain editable in the hours ledger',()=>{
 const c=D.config({id:'o',name:'A',startDate:'2026-10-01'});c.equipment=[{id:'f',name:'Фреза',ownership:'own'}];c.request.equipment=['f'];
 const d=D.createDay(c,'2026-10-27');d.closed=true;D.setValue({kind:'equipment',entity:'f',field:'hours'},d,'12');assert.equal(d.equipment[0].hours,12);
});
