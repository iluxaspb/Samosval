import {fail,map} from './tabel-access.mjs';
export const ROLES=Object.freeze(['admin','senior_foreman','foreman','master','lopater','viewer']);
// «Хозяин смены» — не роль пользователя, а отдельный ключ матрицы прав
// (решение владельца 01.12.2026). Роль человека в `app_users` не меняется:
// набор `shift_owner` включается только пока он хозяин открытой смены, поэтому
// в ROLES его нет — иначе он попал бы в список ролей для выдачи пользователю.
export const OWNER_KEY='shift_owner';
// Переключатель «хозяин может отбирать права» живёт в той же матрице, но это
// не действие линии: клиенту он отдаётся отдельно и в ACTIONS не входит.
export const OWNER_SWITCHES=Object.freeze(['shift_owner_revoke']);
export const isPermissionTarget=value=>ROLES.includes(value)||value===OWNER_KEY;
export const TABS=Object.freeze(['line','timesheet','report','archive','trucks','analytics','chat','backup','admin']);
export const ACTIONS=Object.freeze(['view_truck_phone','call_truck_phone','add_truck_phone','timesheet_edit','timesheet_manage','timesheet_export','start_shift','close_shift','edit_line','action_arrive','action_load','action_ttn','action_no_return','line_timer_reset','undo_action','edit_logs','manage_trucks','manage_objects','archive_edit','archive_delete','import_backup','view_card_stats','view_header','undo_any','view_gai_report','view_reis_in_ticker','history_view','history_undo_own','history_undo_any','history_redo_own','history_redo_any','tabel_tab_shift','tabel_tab_table','tabel_tab_request','tabel_tab_catalog','tabel_tab_history','resolve_legacy_shift','manage_shift_members','force_transfer_truck','chat_write']);
const uid=value=>typeof value==='string'&&value.length>0&&value.length<=128;
const revision=(value,zero=false)=>Number.isSafeInteger(value)&&value>=(zero?0:1)&&value<Number.MAX_SAFE_INTEGER;
export const PASSWORD_MIN_LENGTH=8;
export const PASSWORD_MAX_LENGTH=512;
// Пароль и почта проверяются без краевых пробелов: иначе " пароль" и "пароль"
// оказались бы разными входами с одинаковым видом на экране.
export function normalizeEmail(value){
  if(typeof value!=='string')throw fail('identity-email-required');
  if(value!==value.trim()||/\s/.test(value)||!value.includes('@')||value.length>320)throw fail('identity-email-required');
  return value.toLowerCase();
}
export function normalizePassword(value,code='invalid-password'){
  if(typeof value!=='string'||value!==value.trim())throw fail(code);
  if(value.length<PASSWORD_MIN_LENGTH||value.length>PASSWORD_MAX_LENGTH)throw fail(code);
  return value;
}
export function credentialDraft(input){
  if(!map(input))throw fail('invalid-credentials');
  const email=normalizeEmail(input.email),password=normalizePassword(input.password);
  const raw=input.nickname===undefined||input.nickname===null?'':input.nickname;
  if(typeof raw!=='string'||raw.length>80)throw fail('invalid-nickname');
  return {email,password,nickname:raw.trim()||defaultNickname(email)};
}
export function defaultNickname(email){
  const name=String(email||'').split('@')[0].slice(0,80);return name?name.charAt(0).toUpperCase()+name.slice(1):'Пользователь';
}
export function identityClaims(decoded){
  if(!map(decoded)||!uid(decoded.uid))return null;
  return {uid:decoded.uid,email:typeof decoded.email==='string'?decoded.email:null,emailVerified:decoded.email_verified===true};
}
export function registrationDraft(identity,input={}){
  if(!uid(identity?.uid)||typeof identity.email!=='string'||!identity.email.includes('@')||identity.email.length>320||/\s/.test(identity.email))throw fail('identity-email-required');
  if(!map(input)||input.nickname!==undefined&&(typeof input.nickname!=='string'||input.nickname.length>80))throw fail('invalid-nickname');
  const name=(input.nickname||'').trim()||defaultNickname(identity.email);
  return {uid:identity.uid,email:identity.email,nickname:name,role:'viewer',status:'pending'};
}
export function normalizeIdentityOperation(input){
  if(!map(input)||typeof input.id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(input.id)||input.id.startsWith('register_'))throw fail('invalid-identity-operation');
  const types=['user.nickname','user.role','user.access','user.bug_report','user.delete','user.restore','registration.approve','registration.reject','permissions.replace'];
  if(!types.includes(input.type))throw fail('invalid-identity-operation');
  const op={id:input.id,type:input.type};
  if(input.type==='permissions.replace'){
    if(!isPermissionTarget(input.role)||input.role==='admin'||!revision(input.expectedRevision)||!map(input.permissions))throw fail('invalid-permissions');
    const {tabs,actions}=input.permissions;
    if(!Array.isArray(tabs)||!Array.isArray(actions)||tabs.some(x=>!TABS.includes(x)||x==='admin')||actions.some(x=>!ACTIONS.includes(x)&&!OWNER_SWITCHES.includes(x)))throw fail('invalid-permissions');
    return {...op,role:input.role,expectedRevision:input.expectedRevision,permissions:{tabs:[...new Set(tabs)].sort(),actions:[...new Set(actions)].sort()}};
  }
  if(!uid(input.uid)||!revision(input.expectedRevision,input.type.startsWith('registration.')))throw fail('invalid-profile-revision');
  Object.assign(op,{uid:input.uid,expectedRevision:input.expectedRevision});
  if(input.type.startsWith('registration.')){
    if(!revision(input.expectedProfileRevision))throw fail('invalid-profile-revision');
    op.expectedProfileRevision=input.expectedProfileRevision;
  }
  if(input.type==='user.role'||input.type==='registration.approve'){
    if(!ROLES.includes(input.role))throw fail('invalid-role');op.role=input.role;
  }
  if(input.type==='user.access'){
    if(typeof input.enabled!=='boolean')throw fail('invalid-access');op.enabled=input.enabled;
  }
  // Право на кнопку 🐞 выдаётся лично и живёт в профиле, а не в матрице прав
  // ролей (договор §2). Проверка та же, что у доступа: строго true/false.
  if(input.type==='user.bug_report'){
    if(typeof input.enabled!=='boolean')throw fail('invalid-access');op.enabled=input.enabled;
  }
  if(input.type==='user.nickname'){
    if(typeof input.nickname!=='string'||input.nickname.length>80)throw fail('invalid-nickname');op.nickname=input.nickname.trim();
  }
  if(input.type==='user.delete'){
    // По умолчанию удаление необратимо (hard). Явное hard:false оставляет
    // прежний мягкий вариант с возможностью восстановления.
    if(input.hard!==undefined&&typeof input.hard!=='boolean')throw fail('invalid-hard-delete');
    op.hard=input.hard!==false;
  }
  if(input.type==='registration.reject'){
    if(input.reason!==undefined&&(typeof input.reason!=='string'||input.reason.length>1000))throw fail('invalid-reason');
    op.reason=(input.reason||'').trim()||'Заявка отклонена администратором.';
  }
  return op;
}
export function profileView(row){
  if(!row)return null;
  return {uid:row.uid,email:row.email,nickname:row.display_name,role:row.role,status:row.status,revision:Number(row.revision),protected:row.protected===true,deleted:row.profile?.deleted===true,rejectionReason:typeof row.profile?.rejectionReason==='string'?row.profile.rejectionReason:null,
    // Личное право на кнопку 🐞: клиент показывает её по этому полю, админка
    // ставит галочку тоже по нему (решение владельца, договор §2).
    bugReport:row.profile?.bugReport===true};
}
export function roleView(role,rows){
  if(role==='admin')return {tabs:[...TABS],actions:[...ACTIONS]};
  const allowed=new Set(rows.filter(r=>r.allowed!==false).map(r=>r.action));
  const view={tabs:TABS.filter(tab=>tab!=='admin'&&(allowed.has('tab_'+tab)||['foreman','senior_foreman'].includes(role)&&tab==='timesheet')),actions:ACTIONS.filter(action=>allowed.has(action))};
  // Переключатели хозяина смены (не действия линии) отдаются отдельным полем,
  // чтобы клиент не показывал их в списке прав и не считал правами линии.
  if(role===OWNER_KEY)view.switches=OWNER_SWITCHES.filter(name=>allowed.has(name));
  return view;
}
