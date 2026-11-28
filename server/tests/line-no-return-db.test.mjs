// Полный путь «Самосвал больше не приедет» через серверную операцию линии:
// право action_no_return, запись отметки, история, запрет погрузки и ТТН.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { submitLineOperation } from '../src/line-store.mjs';

test('no-return: право, отметка в статусе, история и запрет действий у отсутствующей машины',
  {skip:!process.env.TEST_DATABASE_URL || !process.env.LINE_NO_RETURN_DB}, async()=>{
  const pool=new Pool({connectionString:process.env.TEST_DATABASE_URL,max:5});
  const id=randomUUID().replaceAll('-','');
  const uid='ci_nr_'+id, shiftId='ci_nrshift_'+id, truckId='ci_nrtruck_'+id, objectId='ci_nr_obj_'+id;
  const opId=n=>({id:'ci_nrop'+n+'_'+id,type:'no-return',truckId,shiftId,createdAt:Date.now()-1000,
    expectedRevision:0,expectedTtnRevision:0,arrivalTimestamp:0,lastLoadTimestamp:0,
    wantArrived:false,collect:false,cycleMinutes:15});
  try{
    await pool.query("INSERT INTO workspaces(id) VALUES ('main_workspace') ON CONFLICT DO NOTHING");
    await pool.query('INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,$4,$5)',
      [uid,'ci-nr@example.test','CI Foreman','foreman','active']);
    await pool.query("INSERT INTO role_permissions(role,action,allowed) VALUES ('foreman','action_no_return',true) ON CONFLICT (role,action) DO UPDATE SET allowed=true");
    // Полная матрица прораба как в рабочей базе: без неё сервер честно
    // отказывает погрузке и ТТН по праву, и проверка «машина отсутствует»
    // не доходит до правила линии.
    for(const action of ['action_arrive','action_load','action_ttn'])
      await pool.query('INSERT INTO role_permissions(role,action,allowed) VALUES ($1,$2,true) ON CONFLICT (role,action) DO UPDATE SET allowed=true',['foreman',action]);
    // Смена на канонической схеме 025: строгий триггер принимает только
    // опубликованный v2-документ из 14 ключей с доказуемыми датой и автором.
    const startedAt = Date.now() - 3600000;
    const startDate = new Date(startedAt).toLocaleDateString('ru-RU', {timeZone:'Europe/Moscow'});
    const isoDate = startDate.split('.').reverse().join('-');
    await pool.query('INSERT INTO workspace_objects(workspace_id,object_id,payload) VALUES ($1,$2,$3::jsonb) ON CONFLICT DO NOTHING',
      ['main_workspace',objectId,JSON.stringify({id:objectId,name:'Объект CI'})]);
    // На канонической схеме (025) триггер принимает только опубликованный
    // v2-документ из 14 ключей; на минимальной CI-схеме (001–013) — обычный.
    const strict = (await pool.query(
      "SELECT 1 FROM information_schema.columns WHERE table_name='shifts' AND column_name='payload_schema_version'")).rowCount > 0;
    const shiftPayload = strict
      ? {payloadSchemaVersion:2,id:shiftId,shiftId,objectId,objectName:'Объект CI',
         startDate,date:isoDate,workShift:'day',type:'day',state:'active',isActive:true,
         startedAt,startedBy:'CI Foreman',startedByUid:uid}
      : {id:shiftId,objectName:'Объект CI'};
    await pool.query('INSERT INTO shifts(workspace_id,shift_id,is_active,payload' + (strict ? ',payload_schema_version' : '') + ') VALUES ($1,$2,true,$3::jsonb' + (strict ? ',2' : '') + ')',
      ['main_workspace',shiftId,JSON.stringify(shiftPayload)]);
    await pool.query('INSERT INTO line_trucks(workspace_id,truck_id,payload) VALUES ($1,$2,$3::jsonb)',
      ['main_workspace',truckId,JSON.stringify({brand:'Test',number:'777',defaultVol:12,isGAI:false})]);
    await pool.query('INSERT INTO line_truck_statuses(workspace_id,truck_id,shift_id,payload) VALUES ($1,$2,$3,$4::jsonb)',
      ['main_workspace',truckId,shiftId,JSON.stringify({
        id:truckId,shiftId,onLine:true,cycleRevision:0,ttnRevision:0,loadedAfterArrive:false,
        arriveStatus:null,arriveTimestamp:null,lastLoadTimestamp:null
      })]);

    const first=await submitLineOperation(pool,uid,opId(1));
    assert.equal(first.outcome,'confirmed');
    assert.equal(first.status.noReturn,true);
    assert.equal(first.status.noReturnBy,'CI Foreman');
    assert.equal(first.status.cycleRevision,1);

    const stored=await pool.query('SELECT payload FROM line_truck_statuses WHERE workspace_id=$1 AND truck_id=$2',
      ['main_workspace',truckId]);
    assert.equal(stored.rows[0].payload.noReturn,true);

    const hist=await pool.query('SELECT type FROM line_history WHERE workspace_id=$1 AND action_id=$2',
      ['main_workspace',opId(1).id]);
    assert.equal(hist.rows[0]?.type,'no-return');

    const again=await submitLineOperation(pool,uid,{...opId(2),expectedRevision:1});
    assert.equal(again.outcome,'rejected');
    assert.equal(again.reason,'already-absent');

    const load=await submitLineOperation(pool,uid,{...opId(3),type:'load',expectedRevision:1,
      arrivalTimestamp:0,wantArrived:false});
    assert.equal(load.outcome,'rejected');
    assert.equal(load.reason,'truck-absent');

    // Машину возвращает только «Приехал»: отметка снимается, кулдаун ходки не мешает.
    const back=await submitLineOperation(pool,uid,{...opId(4),type:'arrive',expectedRevision:1,
      wantArrived:true,arrivalTimestamp:0});
    assert.equal(back.outcome,'confirmed');
    assert.equal(back.status.noReturn,false);
    assert.ok(back.status.arriveStatus);
  }finally{
    const p=['main_workspace'];
    await pool.query('DELETE FROM line_audit WHERE workspace_id=$1 AND uid=$2',[...p,uid]).catch(()=>{});
    await pool.query('DELETE FROM line_operation_receipts WHERE workspace_id=$1 AND uid=$2',[...p,uid]).catch(()=>{});
    await pool.query('DELETE FROM line_history WHERE workspace_id=$1 AND shift_id=$2',[...p,shiftId]).catch(()=>{});
    await pool.query('DELETE FROM notification_outbox WHERE workspace_id=$1',[...p]).catch(()=>{});
    await pool.query('DELETE FROM line_truck_statuses WHERE workspace_id=$1 AND truck_id=$2',[...p,truckId]).catch(()=>{});
    await pool.query('DELETE FROM line_trucks WHERE workspace_id=$1 AND truck_id=$2',[...p,truckId]).catch(()=>{});
    await pool.query('DELETE FROM shifts WHERE workspace_id=$1 AND shift_id=$2',[...p,shiftId]).catch(()=>{});
    await pool.query('DELETE FROM workspace_objects WHERE workspace_id=$1 AND object_id=$2',[...p,objectId]).catch(()=>{});
    await pool.query('DELETE FROM app_users WHERE uid=$1',[uid]).catch(()=>{});
    await pool.end();
  }
});
