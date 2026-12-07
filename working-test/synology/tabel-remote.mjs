// Optional NAS backend for the existing durable Tabel Store. No Firebase fallback.
// Отказ сервера объясняется его кодом, а не номером ответа: по коду видно
// причину («Табель отключён на сервере»), а не «Ubuntu HTTP 409».
const TABEL_ERROR_TEXT={
  'tabel-not-ready':'Табель отключён на сервере',
  'dataset-restored-reload':'Данные восстановлены: перезагрузите программу',
  'operation-id-reused':'Сервер уже принял эту операцию с другими данными',
  'forbidden':'Нет права писать в табель',
  'record-too-large':'Запись больше 350 КБ',
  'unsupported-media-type':'Сервер не принял формат запроса',
  'unauthorized':'Нужен повторный вход',
};
export function tabelErrorText(code,status) {
  return TABEL_ERROR_TEXT[code] || ('Ubuntu HTTP '+status);
}
export function createTabelRemote({baseUrl,getIdToken,fetchImpl=globalThis.fetch,guard=()=>{},timeoutMs=20000,pollMs=5000,datasetEpoch=0}={}) {
  let base;
  try {base=new URL(baseUrl);} catch {throw TypeError('invalid-api-url');}
  if (base.protocol!=='https:' || base.username || base.password || base.search || base.hash) throw TypeError('invalid-api-url');
  if (typeof getIdToken!=='function' || typeof fetchImpl!=='function' || !Number.isSafeInteger(timeoutMs) || timeoutMs<1 || timeoutMs>120000 || !Number.isSafeInteger(pollMs) || pollMs<1000) throw TypeError('invalid-transport-options');
  const endpoint=base.href.replace(/\/$/,'')+'/api/v1/tabel/records';
  // Интервал страховочного опроса и живые подписки: замедляются доставкой
  // изменений и будятся её событиями.
  let pollInterval=pollMs;
  const watchers=new Set();
  async function request(query,job) {
    guard(job);
    const startedAt=Date.now();
    let httpStatus=0,logCode='';
    const method=job===undefined?'GET':'POST';
    let logged=false;
    const logRequest=info=>{if(logged)return;logged=true;try{globalThis.__wtLogRequest?.(info);}catch{}};
    const body=job===undefined?undefined:JSON.stringify({id:job.id,key:job.key,data:job.data,before:{revision:job.before.revision,data:job.before.data},label:job.label});
    const url=endpoint+(query?'?'+new URLSearchParams(query):'');
    for (let attempt=0;attempt<2;attempt++) {
      let token;
      try {token=await getIdToken(attempt===1);} catch(error) {
        logCode=typeof error?.code==='string'&&/^[a-z][a-z0-9-]{1,40}$/.test(error.code)?error.code:'credentials-unavailable';
        logRequest({method,path:'/api/v1/tabel/records',status:0,ms:Date.now()-startedAt,code:logCode});
        throw error;
      }
      if (!token) {
        logCode='unauthenticated';
        logRequest({method,path:'/api/v1/tabel/records',status:0,ms:Date.now()-startedAt,code:logCode});
        throw Object.assign(Error('Требуется вход'),{code:'unauthenticated'});
      }
      guard(job);
      const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs);
      try {
        let response;
        try {response=await fetchImpl(url,{method,body,headers:{Authorization:'Bearer '+token,...(body===undefined?{}:{'Content-Type':'application/json','X-Samosval-Epoch':String(datasetEpoch)})},signal:controller.signal,cache:'no-store',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer'});} catch(error) {
          logCode='api-unreachable';
          logRequest({method,path:'/api/v1/tabel/records',status:0,ms:Date.now()-startedAt,code:logCode});
          throw error;
        }
        httpStatus=response.status||0;
        const epoch=response.headers?.get?.('X-Samosval-Epoch');if(epoch!=null&&Number(epoch)!==datasetEpoch)throw Object.assign(Error('Данные восстановлены: перезагрузите программу'),{code:'dataset-restored-reload',status:409});
        if (response.status===401 && attempt===0) {logCode='unauthorized';continue;}
        if(!response.ok){
          // Тело отказа несёт короткий код сервера (tabel-not-ready и т.п.):
          // без него причина отказа неотличима от сетевой ошибки, и закрытие
          // смены упирается в непонятное «Ubuntu HTTP 409».
          const failure=await response.json().catch(()=>null);
          const code=typeof failure?.error==='string'&&/^[a-z][a-z0-9-]{1,40}$/.test(failure.error)?failure.error:'api-http-'+response.status;
          logCode=code;
          throw Object.assign(Error(tabelErrorText(code,response.status)),{code,status:response.status});
        }
        const value=await response.json();
        guard(job);
        if(!value || typeof value!=='object' || Array.isArray(value))throw Error('Некорректный ответ сервера табеля');
        return value;
      } catch(error) {
        if (!logCode) logCode=typeof error?.code==='string'&&/^[a-z][a-z0-9-]{1,40}$/.test(error.code)?error.code:(httpStatus?'invalid-api-response':'api-unreachable');
        throw error;
      } finally {
        clearTimeout(timer);
        logRequest({method,path:'/api/v1/tabel/records',status:httpStatus,ms:Date.now()-startedAt,...(logCode?{code:logCode}:{})});
      }
    }
  }
  function validRecord(row) {return row && Number.isSafeInteger(row.revision) && row.revision>=0 && (row.data===null || row.data && typeof row.data==='object' && !Array.isArray(row.data));}
  async function pages(objectId,kind='records') {
    const rows=[],cursors=new Set();let cursor='';
    do {
      const page=await request({objectId,kind,cursor});
      if (!Array.isArray(page.rows) || !(page.cursor===null || typeof page.cursor==='string') || page.cursor!==null && (!page.cursor || cursors.has(page.cursor))) throw Error('Некорректная страница сервера табеля');
      rows.push(...page.rows);cursor=page.cursor;if(cursor)cursors.add(cursor);
    } while(cursor);
    return rows;
  }
  const remote={
    provider:'synology',
    async read(key) {const {record}=await request({key});if(!validRecord(record))throw Error('Некорректная запись сервера табеля');return record;},
    async list(objectId) {const rows=await pages(objectId);if(rows.some(r=>!Array.isArray(r)||r.length!==2||typeof r[0]!=='string'||!r[0].startsWith(objectId+'/')||!validRecord(r[1])))throw Error('Некорректный список сервера табеля');return rows;},
    async history(objectId) {return (await pages(objectId,'history')).map(row=>({id:row.id,key:row.key,before:row.before,after:row.after,data:row.after.data,label:row.label,time:row.time,author:{uid:row.author,name:row.after.authorName},confirmed:row.time}));},
    async commit(job) {
      const result=await request(null,job);
      if(result.conflict===true ? !validRecord(result.current) : !validRecord(result)||result.operationId!==job.id||result.key!==job.key)throw Error('Нет корректного подтверждения сервера табеля; локальная очередь сохранена');
      return result;
    },
    watch(objectId,from,to,onData,onError) {
      // Опрос остаётся страховкой. Когда поток изменений жив, интервал
      // замедляется (setPollMs), а событие сервера будит проверку сразу
      // (wake): данные приходят по факту изменения, а не по расписанию.
      let stopped=false,busy=false,timer=null,wakePending=false;
      const tick=async()=>{
        if(stopped||busy)return;busy=true;
        try{
          const rows=await remote.list(objectId);
          for(const key of ['_catalog/config','_defaults/config']){const row=await remote.read(key);rows.push([key,row]);}
          if(!stopped)onData(rows);
        }catch(e){if(!stopped)onError?.(e);}
        finally{busy=false;}
        if(stopped)return;
        if(wakePending){wakePending=false;schedule(0);}else schedule(pollInterval);
      };
      const schedule=delay=>{if(stopped)return;clearTimeout(timer);timer=setTimeout(()=>{timer=null;void tick();},delay);};
      const stop=()=>{stopped=true;clearTimeout(timer);timer=null;watchers.delete(api);};
      const api={
        stop,
        reschedule(){if(!stopped)schedule(pollInterval);},
        wake(){if(stopped)return;if(busy){wakePending=true;return;}schedule(0);},
      };
      watchers.add(api);
      stop.wake=api.wake;
      schedule(0);
      return stop;
    },
    // Замедлить (поток жив) или вернуть (поток недоступен) страховочный опрос.
    setPollMs(ms) {
      if(!Number.isSafeInteger(ms)||ms<1000||ms>600000)return false;
      pollInterval=ms;
      for(const w of watchers)w.reschedule();
      return true;
    }
  };
  return Object.freeze(remote);
}
