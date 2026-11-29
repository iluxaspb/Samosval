import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyLineOperation,
  destinationKey,
  normalizeDestination,
  normalizeMaterial,
  validateLineOperation,
} from '../src/line-rules.mjs';

const now = Date.now();
const actor = {name:'Прораб',email:'foreman@example.test',isAdmin:false};
const truck = {brand:'КамАЗ',number:'А001АА',defaultVol:12,isGAI:false};
const op = (type, values={})=>({
  id:'op_dir', type, shiftId:'shift_d', truckId:'truck_d', createdAt:now-10000,
  expectedRevision:0, expectedTtnRevision:0, arrivalTimestamp:0,
  lastLoadTimestamp:0, wantArrived:true, collect:true, cycleMinutes:15, ...values
});
const idle = {onLine:true, shiftId:'shift_d', cycleRevision:0, ttnRevision:0,
  arriveStatus:null, arriveTimestamp:null, lastLoadTimestamp:null, loadedAfterArrive:false};
const arrived = (extra={})=>({...idle, cycleRevision:1, arriveStatus:'10:00', arriveTimestamp:now-60000, ...extra});
const trip = (id, destination, material)=>({id, truckId:'truck_d', shiftId:'shift_d', volume:12, timestamp:now-120000, timeStr:'10:00', destination, ...(material?{material}:{})});
const plan = {mode:'local', label:'', scope:'following', setAt:now-5000, setBy:'Админ'};

test('destination shape is normalized and never guessed', () => {
  assert.deepEqual(normalizeDestination(undefined), {mode:'default'});
  assert.deepEqual(normalizeDestination({mode:'local', label:'мусор'}), {mode:'local'});
  assert.deepEqual(normalizeDestination({mode:'object', label:'  Карьер  '}), {mode:'object', label:'Карьер'});
  for (const bad of [{mode:'object', label:''}, {mode:'object', label:'   '}, {mode:'object', label:'x'.repeat(81)},
    {mode:'object'}, {mode:'far'}, [], 'object', 7]) assert.equal(normalizeDestination(bad), null);
  assert.equal(destinationKey({mode:'object', label:'Карьер'}), 'object:Карьер');
  assert.equal(destinationKey({mode:'local'}), 'local');
  assert.equal(destinationKey(undefined), 'default');
});

test('direction validation rejects unknown mode, long label and unknown scope', () => {
  const base = op('direction', {direction:{mode:'object', label:'Карьер'}, scope:'following'});
  assert.equal(validateLineOperation(base, now), null);
  assert.equal(validateLineOperation(op('direction', {direction:{mode:'default'}, scope:'trip'}), now), null);
  assert.equal(validateLineOperation(op('direction', {direction:{mode:'local'}, scope:'today'}), now), null);
  for (const direction of [{mode:'another'}, {mode:'object'}, {mode:'object', label:'x'.repeat(81)},
    {mode:'object', label:'  '}, null, undefined, 'local'])
    assert.equal(validateLineOperation({...base, direction}, now), 'invalid-direction');
  for (const scope of ['day', 'TODAY', '', null, undefined])
    assert.equal(validateLineOperation({...base, scope}, now), 'invalid-scope');
});

test('trip scope sets only the one-off direction and keeps the shift plan', () => {
  const before = {...idle, cycleRevision:3, direction:plan};
  const result = applyLineOperation({op:op('direction', {expectedRevision:3, direction:{mode:'object', label:'Карьер'}, scope:'trip'}),
    before, truck, actor, now});
  assert.equal(result.outcome, 'confirmed');
  assert.deepEqual(result.status.direction, plan);
  assert.deepEqual(result.status.pendingDirection,
    {mode:'object', label:'Карьер', material:'', scope:'trip', setAt:now, setBy:'Прораб'});
  assert.deepEqual(result.logs, []);
  assert.equal(result.status.cycleRevision, 4);
  assert.equal(result.eventTime, now);
});

test('following scope replaces the plan and drops the one-off direction', () => {
  const before = {...idle, cycleRevision:2, direction:plan,
    pendingDirection:{mode:'object', label:'Карьер', scope:'trip', setAt:now-1000, setBy:'Прораб'}};
  const result = applyLineOperation({op:op('direction', {expectedRevision:2, direction:{mode:'object', label:'Полигон'}, scope:'following'}),
    before, truck, actor, now});
  assert.equal(result.outcome, 'confirmed');
  assert.deepEqual(result.status.direction, {mode:'object', label:'Полигон', material:'', scope:'following', setAt:now, setBy:'Прораб'});
  assert.equal(result.status.pendingDirection, null);
  assert.deepEqual(result.logs, []);
});

test('today scope rewrites the destination of every recorded trip of this truck', () => {
  const trips = [trip('load_1', {mode:'local'}), trip('load_2', {mode:'default'})];
  const result = applyLineOperation({op:op('direction', {expectedRevision:5, direction:{mode:'object', label:'Карьер'}, scope:'today'}),
    before:{...idle, cycleRevision:5}, truck, actor, now, trips});
  assert.equal(result.outcome, 'confirmed');
  assert.deepEqual(result.logs.map(l=>l.id), ['load_1', 'load_2']);
  assert.deepEqual(result.logs.map(l=>l.destination),
    [{mode:'object', label:'Карьер'}, {mode:'object', label:'Карьер'}]);
  // Ретро-правка не переписывает остальные поля рейса.
  assert.deepEqual(result.logs.map(l=>[l.volume, l.timeStr, l.timestamp]), [[12, '10:00', now-120000], [12, '10:00', now-120000]]);
  assert.deepEqual(result.status.direction, {mode:'object', label:'Карьер', material:'', scope:'today', setAt:now, setBy:'Прораб'});
  assert.equal(result.status.cycleRevision, 6);
});

test('load takes the one-off direction and clears it', () => {
  const before = {...arrived(), pendingDirection:{mode:'object', label:'Карьер', scope:'trip', setAt:now-1000, setBy:'Прораб'},
    direction:plan};
  const result = applyLineOperation({op:op('load', {expectedRevision:1, arrivalTimestamp:before.arriveTimestamp}),
    before, truck, actor, now});
  assert.equal(result.outcome, 'confirmed');
  assert.deepEqual(result.log.destination, {mode:'object', label:'Карьер'});
  assert.equal(result.status.pendingDirection, null);
  assert.deepEqual(result.status.direction, plan);
});

test('load copies the shift plan when there is no one-off direction', () => {
  const result = applyLineOperation({op:op('load', {expectedRevision:1, arrivalTimestamp:now-60000}),
    before:{...arrived(), direction:plan}, truck, actor, now});
  assert.equal(result.outcome, 'confirmed');
  assert.deepEqual(result.log.destination, {mode:'local'});
  assert.equal('pendingDirection' in result.status, false);
});

test('load without any direction records the default destination', () => {
  const result = applyLineOperation({op:op('load', {expectedRevision:1, arrivalTimestamp:now-60000}),
    before:arrived(), truck, actor, now});
  assert.equal(result.outcome, 'confirmed');
  assert.deepEqual(result.log.destination, {mode:'default'});
});

test('a stale cycle revision rejects the direction and leaves the plan untouched', () => {
  const before = {...idle, cycleRevision:4, direction:plan};
  const result = applyLineOperation({op:op('direction', {expectedRevision:3, direction:{mode:'local'}, scope:'following'}),
    before, truck, actor, now});
  assert.equal(result.outcome, 'rejected');
  assert.equal(result.reason, 'revision-changed');
  assert.equal(result.status, before);
  assert.equal(result.status.direction, plan);
});

// ===== Материал рейса =====
test('material name is trimmed, collapsed and limited, empty means the default material', () => {
  assert.equal(normalizeMaterial(undefined), '');
  assert.equal(normalizeMaterial(null), '');
  assert.equal(normalizeMaterial('   '), '');
  assert.equal(normalizeMaterial('  Обочина   грунт '), 'Обочина грунт');
  assert.equal(normalizeMaterial('x'.repeat(40)), 'x'.repeat(40));
  assert.equal(normalizeMaterial('x'.repeat(41)), null);
  assert.equal(normalizeMaterial(7), null);
  assert.equal(normalizeMaterial({name:'Песок'}), null);
});

test('direction validation accepts a material and rejects a too long one', () => {
  const base = op('direction', {direction:{mode:'local'}, scope:'following'});
  assert.equal(validateLineOperation({...base, material:'Обочина'}, now), null);
  assert.equal(validateLineOperation({...base, material:''}, now), null);
  assert.equal(validateLineOperation({...base, material:'x'.repeat(41)}, now), 'invalid-material');
  assert.equal(validateLineOperation({...base, material:42}, now), 'invalid-material');
});

test('the plan keeps the material together with the direction', () => {
  const result = applyLineOperation({op:op('direction', {expectedRevision:2, direction:{mode:'local'}, scope:'following', material:' Обочина '}),
    before:{...idle, cycleRevision:2}, truck, actor, now});
  assert.equal(result.outcome, 'confirmed');
  assert.deepEqual(result.status.direction, {mode:'local', label:'', material:'Обочина', scope:'following', setAt:now, setBy:'Прораб'});
});

test('load takes the material of the plan and keeps it on the trip', () => {
  const result = applyLineOperation({op:op('load', {expectedRevision:1, arrivalTimestamp:now-60000}),
    before:{...arrived(), direction:{mode:'local', label:'', material:'Песок', scope:'following', setAt:now-5000, setBy:'Админ'}},
    truck, actor, now});
  assert.equal(result.outcome, 'confirmed');
  assert.deepEqual(result.log.destination, {mode:'local'});
  assert.equal(result.log.material, 'Песок');
});

test('load without a material of its own does not write the field', () => {
  const result = applyLineOperation({op:op('load', {expectedRevision:1, arrivalTimestamp:now-60000}),
    before:{...arrived(), direction:{mode:'local', label:'', scope:'following', setAt:now-5000, setBy:'Админ'}},
    truck, actor, now});
  assert.equal(result.outcome, 'confirmed');
  assert.equal('material' in result.log, false);
});

test('today scope rewrites the material of every recorded trip and clears it when empty', () => {
  const trips = [trip('load_1', {mode:'local'}, 'Песок'), trip('load_2', {mode:'default'})];
  const set = applyLineOperation({op:op('direction', {expectedRevision:5, direction:{mode:'local'}, scope:'today', material:'Обочина'}),
    before:{...idle, cycleRevision:5}, truck, actor, now, trips});
  assert.deepEqual(set.logs.map(l=>l.material), ['Обочина', 'Обочина']);
  const cleared = applyLineOperation({op:op('direction', {expectedRevision:6, direction:{mode:'default'}, scope:'today', material:''}),
    before:{...idle, cycleRevision:6}, truck, actor, now, trips});
  assert.deepEqual(cleared.logs.map(l=>l.material), ['', '']);
});
