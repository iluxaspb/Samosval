import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import pg from 'pg';
import {applyReportUpdate,normalizeReport,reportVersion,submitReport} from '../src/report-store.mjs';import {historyOperation,readLineHistory} from '../src/history-store.mjs';
test('report edits accept bounded values and reject malformed optimistic versions',()=>{const x={id:'report_a',type:'report.update',logId:'log',expected:{volume:10},data:{volume:20,timeStr:'15:30',comment:''}};assert.equal(normalizeReport(x).data.volume,20);for(const data of [{...x.data,timeStr:'24:00'},{...x.data,volume:-1},{...x.data,comment:'x'.repeat(2001)}])assert.throws(()=>normalizeReport({...x,data}));});
// Правка рейса меняет только час/минуту из формы, а секунды и миллисекунды
// исходной метки сохраняются: они не показываются, но по timestamp считаются
// интервалы и порядок рейсов. Значения взяты по Москве (+03:00), включая края суток.
test('report edit keeps the original seconds and milliseconds of the trip time',()=>{
 const at=iso=>Date.parse(iso),edit=(iso,timeStr,extra={})=>applyReportUpdate({id:'load',truckId:'truck',shiftId:'shift',volume:24,timestamp:at(iso),timeStr,comment:''},{volume:24,timeStr,comment:'',...extra});
 const source='2026-01-15T10:15:40.123+03:00';
 // Комментарий, объём или направление без смены минуты — метка не меняется вовсе.
 assert.equal(edit(source,'10:15').timestamp,at(source));
 assert.equal(edit(source,'10:15',{destination:{mode:'local'}}).timestamp,at(source));
 // Намеренная смена минуты: дата прежняя, меняется только час/минута, секунды и мс остаются.
 assert.equal(edit(source,'11:47').timestamp,at('2026-01-15T11:47:40.123+03:00'));
 // Несколько московских значений, включая полночь и последнюю минуту суток.
 for(const [iso,timeStr] of [['2026-06-01T00:00:00.001+03:00','00:00'],['2026-06-01T23:59:59.999+03:00','23:59'],['2026-06-01T07:05:12.345+03:00','07:05']])assert.equal(edit(iso,timeStr).timestamp,at(iso));
 // Смена часа на границе суток не переносит дату: правило локальной даты прежнее.
 assert.equal(edit('2026-06-01T23:59:59.999+03:00','00:07').timestamp,at('2026-06-01T00:07:59.999+03:00'));
});
test('PostgreSQL reports: concurrent editors, replay, timer/TTN coherence, undo/redo and revoked author',{skip:!process.env.TEST_DATABASE_URL},async t=>{
 const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL,max:6}),ws='report_'+randomUUID().replaceAll('-',''),uid=ws+'_a',viewer=ws+'_v',truck='truck',shift='shift',logId='load';
 // Метка с секундами и миллисекундами (09:02:03.456 по Москве): на метке ровно
 // на минуте старый и новый код дают одинаковый результат, поэтому дефект
 // «правка обнуляет секунды» такой фикстурой не ловится.
 const original=1793340123456,edited=Date.parse('2026-10-30T10:15:03.456+03:00');
 const msk=t=>new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(t));
 const old={id:logId,truckId:truck,shiftId:shift,volume:24,timestamp:original,timeStr:'09:02',comment:'',createdBy:'A',createdByEmail:'a@example.test'};
 try{await pool.query('INSERT INTO workspaces(id) VALUES ($1)',[ws]);for(const [id,role]of[[uid,'admin'],[viewer,'viewer']])await pool.query("INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$1,$1,$2,'active')",[id,role]);
 await pool.query('INSERT INTO shifts VALUES ($1,$2,true,$3)',[ws,shift,{id:shift}]);await pool.query('INSERT INTO line_logs VALUES ($1,$2,$3,$4,$5)',[ws,logId,shift,truck,old]);await pool.query('INSERT INTO line_truck_statuses VALUES ($1,$2,$3,$4)',[ws,truck,shift,{id:truck,shiftId:shift,onLine:true,cycleRevision:1,ttnRevision:1,lastLoadTimestamp:old.timestamp,lastLoadLogId:logId,ttnLogId:logId,ttnStatus:true}]);
 const op={id:'report_edit',type:'report.update',logId,expected:reportVersion(old),data:{volume:30,timeStr:'10:15',comment:'Verified'}};
 await assert.rejects(submitReport(pool,viewer,op,ws),{status:403});const results=await Promise.allSettled([submitReport(pool,uid,op,ws),submitReport(pool,uid,{...op,id:'report_race'},ws)]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);const winner=results[0].status==='fulfilled'?op:{...op,id:'report_race'},receipt=results.find(r=>r.status==='fulfilled').value;assert.equal(receipt.result.log.volume,30);assert.equal(receipt.result.log.timestamp,edited,'смена минуты сохраняет секунды и миллисекунды исходной метки');assert.equal(msk(receipt.result.log.timestamp),receipt.result.log.timeStr,'timestamp и timeStr согласованы по Москве');assert.equal((await submitReport(pool,uid,winner,ws)).replayed,true);
 const undo={id:'u',actionId:winner.id,direction:'undo',expectedRevision:1};assert.ok((await readLineHistory(pool,uid,ws)).items.find(x=>x.id===winner.id).canUndo);const undone=await historyOperation(pool,uid,undo,ws);assert.equal(undone.log.volume,24);assert.equal(undone.log.timestamp,original,'откат возвращает точную исходную метку');const redone=await historyOperation(pool,uid,{id:'r',actionId:winner.id,direction:'redo',expectedRevision:2},ws);assert.equal(redone.log.volume,30);assert.equal(redone.log.timestamp,edited,'повтор возвращает точную правленую метку');
 // Правка, оставляющая ЧЧ:ММ прежними, не двигает метку вовсе.
 const afterRedo=(await pool.query('SELECT payload FROM line_logs WHERE workspace_id=$1 AND log_id=$2',[ws,logId])).rows[0].payload;const sameMinute=await submitReport(pool,uid,{id:'report_same_minute',type:'report.update',logId,expected:reportVersion(afterRedo),data:{volume:30,timeStr:'10:15',comment:'Только комментарий'}},ws);assert.equal(sameMinute.result.log.timestamp,edited,'правка без смены ЧЧ:ММ оставляет метку нетронутой');assert.equal(sameMinute.result.log.comment,'Только комментарий');assert.equal(sameMinute.result.log.timeStr,'10:15');
 const current=(await pool.query('SELECT payload FROM line_logs WHERE workspace_id=$1 AND log_id=$2',[ws,logId])).rows[0].payload;const del={id:'report_delete',type:'report.delete',logId,expected:reportVersion(current)};const removed=await submitReport(pool,uid,del,ws);assert.equal(removed.result.status.lastLoadLogId,null);assert.equal(removed.result.status.ttnStatus,null);
 await historyOperation(pool,uid,{id:'restore',actionId:del.id,direction:'undo',expectedRevision:1},ws);await pool.query("UPDATE line_truck_statuses SET payload=payload||'{\"arriveTimestamp\":123}'::jsonb WHERE workspace_id=$1",[ws]);await assert.rejects(historyOperation(pool,uid,{id:'dependent',actionId:del.id,direction:'redo',expectedRevision:2},ws),{code:'dependent-changes'});
 await pool.query("UPDATE app_users SET status='disabled' WHERE uid=$1",[uid]);await assert.rejects(submitReport(pool,uid,winner,ws),{status:403});
 }finally{for(const table of ['workspace_service_audit','workspace_service_receipts','game_records','line_logs','line_truck_statuses','shifts'])await pool.query(`DELETE FROM ${table} WHERE workspace_id=$1`,[ws]);await pool.query('DELETE FROM workspaces WHERE id=$1',[ws]);await pool.query('DELETE FROM app_users WHERE uid=ANY($1)',[[uid,viewer]]);await pool.end();}
});
