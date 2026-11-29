import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { submitLineOperation } from '../src/line-store.mjs';

// Живая проверка материала рейса: команда direction, план машины, новый рейс и
// переписывание уже записанных рейсов «на сегодня». Без базы тест пропускается.
test('direction keeps the material on the plan, on the next load and on recorded trips', {skip:!process.env.TEST_DATABASE_URL}, async()=>{
  const pool=new Pool({connectionString:process.env.TEST_DATABASE_URL,max:5});
  const id=randomUUID().replaceAll('-','');
  const uid='ci_dir_user_'+id, shiftId='ci_dir_shift_'+id, truckId='ci_dir_truck_'+id;
  const now=Date.now(), arrival=now-600000;
  const base={truckId,shiftId,createdAt:now-1000,expectedTtnRevision:0,
    arrivalTimestamp:0,lastLoadTimestamp:0,wantArrived:false,collect:false,cycleMinutes:15};
  try{
    await pool.query("INSERT INTO workspaces(id) VALUES ('main_workspace') ON CONFLICT DO NOTHING");
    await pool.query('INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,$4,$5)',
      [uid,'ci-dir@example.test','CI Foreman','lopater','active']);
    for (const action of ['edit_logs','action_arrive','action_load']) {
      await pool.query('INSERT INTO role_permissions(role,action,allowed) VALUES ($1,$2,true) ON CONFLICT (role,action) DO UPDATE SET allowed=true', ['lopater',action]);
    }
    await pool.query('INSERT INTO shifts(workspace_id,shift_id,is_active,payload) VALUES ($1,$2,true,$3::jsonb)',
      ['main_workspace',shiftId,JSON.stringify({id:shiftId,objectName:'Объект'})]);
    await pool.query('INSERT INTO line_trucks(workspace_id,truck_id,payload) VALUES ($1,$2,$3::jsonb)',
      ['main_workspace',truckId,JSON.stringify({brand:'Тест',number:'001',defaultVol:12,isGAI:false})]);
    await pool.query('INSERT INTO line_truck_statuses(workspace_id,truck_id,shift_id,payload) VALUES ($1,$2,$3,$4::jsonb)',
      ['main_workspace',truckId,shiftId,JSON.stringify({onLine:true,shiftId,cycleRevision:0,ttnRevision:0,
        arriveStatus:null,arriveTimestamp:null,lastLoadTimestamp:null,loadedAfterArrive:false})]);

    // 1. План машины: направление «по месту» и материал «Обочина».
    const planned=await submitLineOperation(pool,uid,{...base,id:'ci_dir_plan_'+id,type:'direction',
      expectedRevision:0,scope:'following',direction:{mode:'local'},material:' Обочина '});
    assert.equal(planned.outcome,'confirmed');
    assert.equal(planned.status.direction.material,'Обочина');
    assert.equal(planned.status.direction.mode,'local');
    assert.equal(planned.status.cycleRevision,1);

    // 2. Новый рейс берёт материал плана.
    const arrive=await submitLineOperation(pool,uid,{...base,id:'ci_dir_arrive_'+id,type:'arrive',
      expectedRevision:1,createdAt:arrival,wantArrived:true});
    assert.equal(arrive.outcome,'confirmed');
    const load=await submitLineOperation(pool,uid,{...base,id:'ci_dir_load_'+id,type:'load',
      expectedRevision:2,arrivalTimestamp:arrival,createdAt:now});
    assert.equal(load.outcome,'confirmed');
    assert.equal(load.log.material,'Обочина');
    assert.equal(load.log.destination.mode,'local');

    // 3. «Все за сегодня» переписывает уже записанный рейс вместе с материалом.
    const today=await submitLineOperation(pool,uid,{...base,id:'ci_dir_today_'+id,type:'direction',
      expectedRevision:3,scope:'today',direction:{mode:'object',label:'Карьер'},material:'Песок'});
    assert.equal(today.outcome,'confirmed');
    assert.equal(today.logs.length,1);
    assert.equal(today.logs[0].material,'Песок');
    assert.deepEqual(today.logs[0].destination,{mode:'object',label:'Карьер'});
    const stored=(await pool.query(
      'SELECT payload FROM line_logs WHERE workspace_id=$1 AND log_id=$2',
      ['main_workspace',load.log.id])).rows[0]?.payload;
    assert.equal(stored.material,'Песок');
    assert.equal(stored.destination.label,'Карьер');

    // 4. Без права edit_logs команда направления отклоняется.
    const other='ci_dir_viewer_'+id;
    await pool.query('INSERT INTO app_users(uid,email,display_name,role,status) VALUES ($1,$2,$3,$4,$5)',
      [other,'ci-viewer@example.test','CI Viewer','viewer','active']);
    await assert.rejects(()=>submitLineOperation(pool,other,{...base,id:'ci_dir_denied_'+id,type:'direction',
      expectedRevision:4,scope:'following',direction:{mode:'default'},material:''}),e=>e.status===403);
  }finally{
    const p=['main_workspace'];
    await pool.query('DELETE FROM line_history WHERE workspace_id=$1 AND shift_id=$2',[...p,shiftId]).catch(()=>{});
    await pool.query('DELETE FROM line_audit WHERE workspace_id=$1 AND uid IN ($2,$3)',[...p,uid,'ci_dir_viewer_'+id]).catch(()=>{});
    await pool.query('DELETE FROM line_operation_receipts WHERE workspace_id=$1 AND uid IN ($2,$3)',[...p,uid,'ci_dir_viewer_'+id]).catch(()=>{});
    await pool.query('DELETE FROM line_logs WHERE workspace_id=$1 AND shift_id=$2',[...p,shiftId]).catch(()=>{});
    await pool.query('DELETE FROM line_truck_statuses WHERE workspace_id=$1 AND truck_id=$2',[...p,truckId]).catch(()=>{});
    await pool.query('DELETE FROM line_trucks WHERE workspace_id=$1 AND truck_id=$2',[...p,truckId]).catch(()=>{});
    await pool.query('DELETE FROM shifts WHERE workspace_id=$1 AND shift_id=$2',[...p,shiftId]).catch(()=>{});
    await pool.query('DELETE FROM app_users WHERE uid IN ($1,$2)',[uid,'ci_dir_viewer_'+id]).catch(()=>{});
    await pool.end();
  }
});
