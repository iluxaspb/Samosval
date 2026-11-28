// Правило «самосвал больше не приедет» в продакшене (перенос из тестовой линии).
// Проверяет: подтверждение отметки, запрет повторной, запрет погрузки и ТТН
// у отсутствующей машины, снятие отметки кнопкой «Приехал» без кулдауна ходки.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyLineOperation, validateLineOperation } from '../src/line-rules.mjs';

const now = Date.now();
const actor = {name:'Operator',email:'operator@example.test',isAdmin:false};
const truck = {brand:'КамАЗ',number:'А001АА',defaultVol:12,isGAI:false};
const op = (type, values={})=>({
  id:'op_123', type, shiftId:'shift_ci',truckId:'truck_ci',createdAt:now-10000,
  expectedRevision:0,expectedTtnRevision:0,arrivalTimestamp:0,
  lastLoadTimestamp:0,wantArrived:true,collect:true,cycleMinutes:15,...values
});
const idle={onLine:true,shiftId:'shift_ci',cycleRevision:0,ttnRevision:0,
  arriveStatus:null,arriveTimestamp:null,lastLoadTimestamp:null,loadedAfterArrive:false};

test('no-return подтверждается и ставит флаг',()=>{
  const r=applyLineOperation({op:op('no-return'),before:idle,truck,actor,now});
  assert.equal(r.outcome,'confirmed');
  assert.equal(r.status.noReturn,true);
  assert.equal(r.status.noReturnBy,actor.name);
  assert.equal(r.status.cycleRevision,1);
  assert.equal(r.status.arriveStatus,null);
});
test('повторная отметка у отсутствующей машины отклоняется',()=>{
  const absent=applyLineOperation({op:op('no-return'),before:idle,truck,actor,now}).status;
  const again=applyLineOperation({op:op('no-return',{expectedRevision:1}),before:absent,truck,actor,now});
  assert.equal(again.reason,'already-absent');
});
test('у отсутствующей машины запрещены погрузка и ТТН',()=>{
  const absent=applyLineOperation({op:op('no-return'),before:idle,truck,actor,now}).status;
  assert.equal(applyLineOperation({op:op('load',{expectedRevision:1,arrivalTimestamp:0}),before:absent,truck,actor,now}).reason,'truck-absent');
  assert.equal(applyLineOperation({op:op('ttn',{expectedRevision:1}),before:absent,truck,actor,now}).reason,'truck-absent');
});
test('«Приехал» снимает отметку и не запирается кулдауном ходки',()=>{
  const busy={...idle,lastLoadTimestamp:now-60000,cycleRevision:2};
  const absent={...applyLineOperation({op:op('no-return',{expectedRevision:2}),before:busy,truck,actor,now}).status};
  assert.equal(absent.noReturn,true);
  const back=applyLineOperation({op:op('arrive',{expectedRevision:3}),before:absent,truck,actor,now});
  assert.equal(back.outcome,'confirmed');
  assert.equal(back.status.noReturn,false);
  assert.equal(back.status.noReturnAt,null);
  assert.equal(back.status.noReturnBy,null);
  assert.ok(back.status.arriveStatus);
  assert.ok(back.status.arriveTimestamp);
});
test('тип no-return проходит валидацию, неизвестный тип — нет',()=>{
  assert.equal(validateLineOperation(op('no-return')),null);
  assert.equal(validateLineOperation(op('destroy')),'invalid-type');
});
