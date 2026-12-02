import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {prepareRefresh,refreshCleanupSql,refreshTarget,snapshotHash} from '../scripts/prepare-test-refresh.mjs';
function fixture(){
 const data=Object.fromEntries(['trucks','objects','archive','trash','logs','truckStatus','notifications','audit','plugins','patches','coinTransactions','tabelNextRecords','tabelNextMeta','users','registrationRequests','permissions','appConfig','shift'].map(k=>[k,[]]));
 data.shift=[{id:'current',data:{id:'fixture',isActive:true}}];data.permissions=[{id:'permissions',data:{}}];const uid=randomUUID();data.users=[{id:uid,data:{role:'admin',status:'active',email:'fixture@example.test'}}];
 data.tabelNextRecords=[{id:'_catalog~config',data:{key:'_catalog/config',objectId:'_catalog',recordId:'_catalog~config',revision:1,data:{name:'Original',cells:{A1:'=SUM(1,2)'}}}}];
 const before={format:'samosval-test-migration',version:1,firebaseProjectId:'samosval-offline',workspaceId:'main_workspace',exportedAt:1,exportedBy:uid,data};const after=structuredClone(before);after.exportedAt=2;after.data.tabelNextRecords[0].data.revision=2;after.data.tabelNextRecords[0].data.data.name='Updated';after.data.tabelNextRecords.push({id:'site~sheet~new',data:{key:'site/sheet:new',objectId:'site',recordId:'site~sheet~new',revision:1,data:{cells:{B2:0},colors:{B2:'#ff0000'}}}});return {before,after};
}
test('refresh accepts only inspected table/notification changes and keeps the original import hash convention',()=>{
 const {before,after}=fixture(),result=prepareRefresh(before,after);assert.equal(result.oldSha,snapshotHash(before));assert.deepEqual(result.changes.tabelNextRecords,{added:1,changed:1});
 const bad=structuredClone(after);bad.data.users[0].data.nickname='Changed';assert.throws(()=>prepareRefresh(before,bad),/reviewed-domain:users/);
 const removed=structuredClone(after);removed.data.tabelNextRecords=[];assert.throws(()=>prepareRefresh(before,removed),/reviewed-domain/);
 const broken=structuredClone(after);broken.data.tabelNextRecords[0].data.recordId='other';assert.throws(()=>prepareRefresh(before,broken),/invalid-tabel-refresh/);
});
// Жалоба №14 (02.12.2026): уборка теста снимала ВСЕ записи Табеля и политику
// канала, поэтому сервер начинал отвечать tabel-not-ready на каждую запись и
// смена не закрывалась. Проверки ниже держат уборку привязанной к своим строкам.
test('cleanup deletes only the rows this run created and never clears the whole channel table',()=>{
 const plain=refreshCleanupSql({createdPolicy:false,recordIds:['_catalog~config'],oldSha:'a'.repeat(64),sha256:'b'.repeat(64)});
 assert.ok(plain.every(sql=>!/DELETE FROM tabel_records WHERE workspace_id='main_workspace';/.test(sql)),'общей очистки таблицы записей нет');
 const idHex=Buffer.from('_catalog~config').toString('hex');
 assert.ok(plain.some(sql=>sql.includes('record_id IN (')&&sql.includes(idHex)),'записи удаляются по списку прогона');
 assert.ok(plain.every(sql=>!sql.includes('tabel_policy')),'политика чужого прогона не трогается');
 assert.ok(plain.some(sql=>sql.includes('migration_documents'))&&plain.some(sql=>sql.includes('migration_imports')),'источники прогона убираются по своим хешам');
 const created=refreshCleanupSql({createdPolicy:true,recordIds:[]});
 assert.ok(created.some(sql=>sql.includes("DELETE FROM tabel_policy WHERE workspace_id='main_workspace';")),'своя политика снимается');
 assert.ok(created[0].includes('IN (NULL)'),'пустой список не превращается в очистку всей таблицы');
});
test('a populated or channel database is never accepted as a disposable refresh target',async()=>{
 const target=rows=>refreshTarget({query:async()=>({rows})});
 assert.equal((await target([{database:'samosval_parallel_shifts_test_1',records:0,receipts:0,policy:0}])).disposable,true);
 assert.equal((await target([{database:'samosval_parallel_shifts_test_1',records:0,receipts:498,policy:0}])).disposable,false,'квитанции канала = не мишень');
 assert.equal((await target([{database:'samosval_parallel_shifts_test_1',records:3,receipts:0,policy:0}])).disposable,false,'записи Табеля = не мишень');
 assert.equal((await target([{database:'samosval_parallel_shifts_test_1',records:0,receipts:0,policy:1}])).disposable,false,'включённый Табель = не мишень');
 assert.equal((await target([{database:'samosval_test_clean',records:0,receipts:0,policy:0}])).disposable,false,'имя базы канала = не мишень');
});
test('a channel database is refused before any SQL is built',()=>{
 const {before,after}=fixture();
 assert.throws(()=>prepareRefresh(before,after,'samosval_test_clean'),/channel-database-not-refreshable/);
 assert.throws(()=>prepareRefresh(before,after,'samosval_working_test_reserve'),/channel-database-not-refreshable/);
 assert.doesNotThrow(()=>prepareRefresh(before,after,'samosval_parallel_shifts_test_1'));
});
test('PostgreSQL source refresh checks the complete NAS baseline and commits fresh rows atomically',{skip:!process.env.TEST_DATABASE_URL},async t=>{
 const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL,max:2}),{before,after}=fixture();
 try{
  // Ни одной записи до проверки одноразовости цели: живая база канала должна
  // пережить этот тест целиком, даже если он упадёт.
  const target=await refreshTarget(pool);
  if(!target.disposable)return t.skip('isolated TEST database required: '+JSON.stringify(target));
  // Guard в SQL остаётся реальной проверкой: тест передаёт фактическое имя
  // сгенерированной цели, а не отключает сравнение.
  const database=(await pool.query('SELECT current_database() AS name')).rows[0].name;
  const r=prepareRefresh(before,after,database),recordIds=after.data.tabelNextRecords.map(x=>x.id);
  const execute=async()=>{const c=await pool.connect();try{await c.query(r.sql.replace(/^\\set[^\n]*\n/,''));}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}};
  let state=null,createdPolicy=false;
  try{
   assert.equal((await pool.query("SELECT count(*)::int n FROM tabel_records WHERE workspace_id='main_workspace'")).rows[0].n,0,'isolated TEST database required');
   state=(await pool.query('SELECT initialized,owner_uid,import_sha256 FROM identity_state WHERE id=1')).rows[0];
   await pool.query('UPDATE identity_state SET initialized=true,import_sha256=$1 WHERE id=1',[r.oldSha]);
   await pool.query("INSERT INTO migration_imports(sha256,workspace_id,source_project,exported_at,counts) VALUES ($1,'main_workspace','samosval-offline',1,'{}')",[r.oldSha]);
   createdPolicy=!!(await pool.query("INSERT INTO tabel_policy(workspace_id,enabled,import_sha256) VALUES ('main_workspace',true,$1) ON CONFLICT DO NOTHING RETURNING workspace_id",[r.oldSha])).rowCount;
   const p=before.data.tabelNextRecords[0].data;await pool.query("INSERT INTO tabel_records(workspace_id,record_id,object_id,record_key,payload,baseline_payload) VALUES ('main_workspace',$1,$2,$3,$4,$4)",[p.recordId,p.objectId,p.key,p]);
   await t.test('an independently changed NAS value refuses the refresh without installing source metadata',async()=>{
    await pool.query("UPDATE tabel_records SET payload=payload||'{\"concurrent\":true}' WHERE workspace_id='main_workspace'");await assert.rejects(execute(),/differs from inspected baseline/);assert.equal((await pool.query('SELECT count(*)::int n FROM migration_imports WHERE sha256=$1',[r.sha256])).rows[0].n,0);
    await pool.query("UPDATE tabel_records SET payload=baseline_payload WHERE workspace_id='main_workspace'");
   });
   await t.test('fresh formula, zero, formatting and revision commit together; the original source survives',async()=>{
    await execute();const rows=(await pool.query("SELECT record_id,payload,baseline_payload FROM tabel_records WHERE workspace_id='main_workspace' ORDER BY record_id")).rows;
    assert.equal(rows.length,2);for(const row of rows){const expected=after.data.tabelNextRecords.find(x=>x.id===row.record_id).data;assert.deepEqual(row.payload,expected);assert.deepEqual(row.baseline_payload,expected);}
    assert.equal((await pool.query('SELECT import_sha256 FROM identity_state WHERE id=1')).rows[0].import_sha256,r.sha256);assert.equal((await pool.query('SELECT count(*)::int n FROM migration_imports WHERE sha256=ANY($1)',[[r.oldSha,r.sha256]])).rows[0].n,2);
   });
   await t.test('a repeated refresh refuses to overwrite the now-current version',async()=>{await assert.rejects(execute(),/refresh target changed/);assert.equal((await pool.query("SELECT count(*)::int n FROM tabel_records WHERE workspace_id='main_workspace'")).rows[0].n,2);});
  }finally{
   if(state)await pool.query('UPDATE identity_state SET initialized=$1,owner_uid=$2,import_sha256=$3 WHERE id=1',[state.initialized,state.owner_uid,state.import_sha256]);
   for(const sql of refreshCleanupSql({createdPolicy,recordIds,oldSha:r.oldSha,sha256:r.sha256}))await pool.query(sql);
  }
 }finally{await pool.end();}
});
