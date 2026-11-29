import test from 'node:test';
import assert from 'node:assert/strict';
import {applyReportUpdate, normalizeReport, reportVersion} from '../src/report-store.mjs';

const log = {id:'load_1', truckId:'truck', shiftId:'shift', volume:24,
  timestamp:Date.parse('2026-10-30T09:00:00+03:00'), timeStr:'09:00', comment:'',
  createdBy:'A', createdByEmail:'a@example.test', destination:{mode:'local'}};
const {destination:ignored, ...plain} = log;
const update = data => ({id:'report_a', type:'report.update', logId:'load_1', expected:reportVersion(log),
  data:{volume:24, timeStr:'09:00', comment:'', ...data}});

test('report version carries the destination and reads absence as "по умолчанию"', () => {
  assert.deepEqual(reportVersion(plain).destination, {mode:'default'});
  assert.deepEqual(reportVersion(log).destination, {mode:'local'});
  assert.deepEqual(reportVersion({...plain, destination:{mode:'object', label:'Карьер'}}).destination,
    {mode:'object', label:'Карьер'});
  // Направление участвует в CAS: версии, отличающиеся только им, не равны.
  assert.notDeepEqual(reportVersion(plain), reportVersion(log));
});

test('report update takes an optional destination and rejects a malformed one', () => {
  assert.equal('destination' in normalizeReport(update({})).data, false);
  assert.deepEqual(normalizeReport(update({destination:{mode:'object', label:'Карьер'}})).data.destination,
    {mode:'object', label:'Карьер'});
  assert.deepEqual(normalizeReport(update({destination:{mode:'local'}})).data.destination, {mode:'local'});
  for (const destination of [{mode:'far'}, {mode:'object'}, {mode:'object', label:'x'.repeat(81)}, 'local', []])
    assert.throws(() => normalizeReport(update({destination})), {code:'invalid-report-data'});
});

test('editing only the destination keeps the trip time and the load timestamp', () => {
  const after = applyReportUpdate(log, {volume:log.volume, timeStr:log.timeStr, comment:log.comment,
    destination:{mode:'object', label:'Карьер'}});
  assert.equal(after.timestamp, log.timestamp);
  assert.equal(after.timeStr, log.timeStr);
  assert.deepEqual(after.destination, {mode:'object', label:'Карьер'});
  // Контроль: смена времени рейса по-прежнему пересчитывает timestamp.
  assert.notEqual(applyReportUpdate(log, {volume:log.volume, timeStr:'10:30', comment:''}).timestamp, log.timestamp);
});

// ===== Материал рейса =====
test('report version carries the material: absence and empty string are the default material', () => {
  assert.equal(reportVersion(plain).material, '');
  assert.equal(reportVersion({...log, material:'   '}).material, '');
  assert.equal(reportVersion({...log, material:'Обочина'}).material, 'Обочина');
  // Материал участвует в CAS наравне с направлением.
  assert.notDeepEqual(reportVersion(log), reportVersion({...log, material:'Песок'}));
});

test('report update takes an optional material and rejects a too long one', () => {
  assert.equal('material' in normalizeReport(update({})).data, false);
  assert.equal(normalizeReport(update({material:' Обочина  грунт '})).data.material, 'Обочина грунт');
  assert.equal(normalizeReport(update({material:''})).data.material, '');
  assert.throws(() => normalizeReport(update({material:'x'.repeat(41)})), {code:'invalid-report-data'});
  assert.throws(() => normalizeReport(update({material:5})), {code:'invalid-report-data'});
});

test('editing only the material keeps the trip time', () => {
  const after = applyReportUpdate(log, {volume:log.volume, timeStr:log.timeStr, comment:log.comment, material:'Песок'});
  assert.equal(after.timestamp, log.timestamp);
  assert.equal(after.material, 'Песок');
  assert.deepEqual(after.destination, {mode:'local'});
});
