  // === Доставка изменений вместо частого опроса (тестовая 1.10.20) ===
  // Приложение держит одно соединение с сервером (`/api/v1/changes/stream`) и
  // догружает только те виды данных, которые действительно изменились. Прежний
  // частый опрос (сеанс+линия каждые 4 с, полный веер источников каждые 15 с,
  // табель каждые 5 с) остаётся страховкой: он включается сам, если поток не
  // поднялся, и работает заметно реже, когда поток жив.
  //
  // Флаг отката — ровно в одном месте: константа сборки `WORKING_TEST_CHANGE_FEED`
  // (shell.html) и рантайм-выключатель `localStorage['samsval.changeFeed']='off'`.
  // При выключении приложение работает точно как до 1.10.20.
  // Ключ назван константой: storage.js канала и так добавляет к нему свой
  // префикс, а прямой литерал в вызове хранилища смешался бы с тестовым релизом.
  const NAS_FEED_FLAG_KEY='samsval.changeFeed';
  function nasChangeFeedEnabled(){
    if(typeof WORKING_TEST_CHANGE_FEED!=='undefined'&&WORKING_TEST_CHANGE_FEED===false)return false;
    try{if(localStorage.getItem(NAS_FEED_FLAG_KEY)==='off')return false;}catch(_){}
    return true;
  }
  const NAS_FEED_COALESCE_MS=800;    // не чаще одного обновления вида за 0,8 с
  const NAS_FEED_SAFETY_MS=60000;    // страховочная проверка журнала и полный опрос
  const NAS_FEED_POLL_MS=60000;      // прежние циклы в режиме потока — только страховка
  const NAS_FEED_LEGACY_POLL_MS=4000;// прежний интервал подписки на линию/табель
  const NAS_FEED_DEGRADE_FAILURES=3; // столько сбоев подряд — возврат к опросу
  let nasFeed=null, nasFeedEpoch=0, nasFeedDegraded=false, nasFeedVisBound=false;
  let nasFeedPollMs=NAS_FEED_LEGACY_POLL_MS, nasFeedAppliedMs=NAS_FEED_LEGACY_POLL_MS, nasFeedLastPollAt=0;

  function nasFeedLoad(){return import(new URL('./working-test/synology/change-feed-client.mjs',document.baseURI).href);}
  function nasFeedEntry(){return import(new URL('./working-test/tabel-v2/entry.mjs',document.baseURI).href);}
  // Живой поток: приложение получает изменения сам, частый опрос не нужен.
  function nasFeedActive(){
    if(!nasFeed||nasFeed.running!==true||nasFeedDegraded)return false;
    if(typeof document!=='undefined'&&document.visibilityState==='hidden')return false;
    return true;
  }
  function nasFeedIntervalMs(legacy){return nasFeedActive()?nasFeedPollMs:legacy;}
  // Периодический полный опрос (каждые 15 с) в режиме потока — не чаще раза
  // в минуту: остальное приносят события.
  function nasFeedAllowPoll(){
    if(!nasFeedActive())return true;
    const now=Date.now();
    if(now-nasFeedLastPollAt<NAS_FEED_SAFETY_MS)return false;
    nasFeedLastPollAt=now;
    return true;
  }
  // Один интервал страховки для всех трёх циклов: подписка на линию, опрос
  // списка смен v2 и опрос табеля. Перезапускается только при смене значения.
  function nasFeedApplyPolling(ms){
    nasFeedPollMs=ms;
    void nasFeedTabelPoll(ms);
    try{nasV2Bridge?.handle?.setIntervalMs?.(ms);}catch(_){}
    if(nasFeedAppliedMs===ms)return;
    nasFeedAppliedMs=ms;
    nasResumePolling?.();
  }
  async function nasFeedTabelPoll(ms){
    try{const module=await nasFeedEntry();module.setTabelPollMs?.(ms);}catch(_){}
  }
  // Интервал, с которым открывается новый клиент табеля: при живом потоке он
  // сразу редкий, иначе прежние 5 секунд.
  function nasFeedTabelPollMs(){return nasFeedActive()?NAS_FEED_POLL_MS:5000;}
  function nasFeedSinceKey(client){return 'samsval.changefeed.since:'+(client?.scope||'');}
  function nasFeedStoredSince(client){
    try{const value=Number(localStorage.getItem(nasFeedSinceKey(client))||0);return Number.isSafeInteger(value)&&value>0?value:0;}catch(_){return 0;}
  }
  function nasFeedStop(){
    try{nasFeed?.stop?.();}catch(_){}
    nasFeed=null;nasFeedDegraded=false;nasFeedAppliedMs=NAS_FEED_LEGACY_POLL_MS;nasFeedPollMs=NAS_FEED_LEGACY_POLL_MS;
  }
  // Свежий сеанс по событию `admin`: профиль, роли и матрица прав.
  async function nasFeedSession(){
    const client=nasRuntimeClient,epoch=nasRuntimeEpoch;
    if(!client||epoch!==nasRuntimeEpoch||currentUserStatus!=='active')return;
    try{
      const session=await client.readSession();
      if(epoch===nasRuntimeEpoch&&client===nasRuntimeClient)applyNasSession(session);
    }catch(_){}
  }
  // Табель: событие сервера будит его живой цикл чтения. Если открыт другой
  // объект, будить незачем; общие настройки (`_catalog`, `_defaults`) важны всем.
  function nasFeedTabelRelevant(objectIds){
    if(!Array.isArray(objectIds)||!objectIds.length)return true;
    let current='';try{current=globalThis.__tabelV2Instance?.objectId?.()||'';}catch(_){}
    return objectIds.some(id=>!id||id.startsWith('_')||id===current);
  }
  async function nasFeedTabel(objectIds){
    if(!hasTabAccess('timesheet'))return;
    if(!nasFeedTabelRelevant(objectIds))return;
    try{const module=await nasFeedEntry();module.refreshRemote?.(nasTabelHost());}catch(_){}
  }
  // Вид изменений → уже существующий загрузчик. Новых чтений здесь нет: каждое
  // обновление делает та функция, которая умеет это делать и умеет не повторяться.
  function nasFeedApply(update){
    const client=nasRuntimeClient,epoch=nasRuntimeEpoch;
    if(!client||epoch!==nasRuntimeEpoch||currentUserStatus!=='active')return;
    if(update&&update.resync){
      // Номер из будущего: сервер восстановлен из копии, догон невозможен.
      // Полная перезагрузка состояния — как после возврата на экран.
      nasDropHungReads();
      nasSyncApi()?.reset?.(nasSyncRetry);
      nasResumePolling?.();
      void nasActiveRefresh('resync',{force:true});
      return;
    }
    const kinds=(update&&update.kinds)||{};
    const fail=source=>error=>{if(epoch===nasRuntimeEpoch)reportSyncError(source,error);};
    if(kinds.games)void refreshNasGames().catch(fail('nas-games'));
    if(kinds.settings)void refreshNasSettings().catch(fail('nas-settings'));
    if(kinds.auxiliary)void refreshNasAuxiliary().catch(fail('nas-auxiliary'));
    if(kinds.catalog)void refreshNasObjects().catch(fail('nas-objects'));
    if(kinds.archive&&(hasTabAccess('archive')||hasTabAccess('analytics')))void refreshNasArchive().catch(fail('nas-archive'));
    if(kinds.admin){
      void nasFeedSession();
      if(canAdmin())void refreshNasAdministration().catch(fail('nas-admin'));
    }
    if(kinds.line){
      // Линия: снимок ведёт v2-мост (или v1, если мост недоступен).
      if(!nasLegacyLineReadAllowed()){try{nasV2Bridge?.handle?.wake?.();}catch(_){}}else void nasRefreshLine().catch(fail('nas'));
      // Жалоба №44 (04.12.2026): полоса «Последнее действие» берёт записи из
      // списка уведомлений, а он собирается из line_history. Журнал помечает
      // такую запись видом `line`, а не `auxiliary`, поэтому без этого чтения
      // полоса не менялась при «Приехал», «Погрузка» и «ТТН» до страховочной
      // минуты — и выглядела зависшей.
      void refreshNasAuxiliary().catch(fail('nas-auxiliary'));
      if(nasRestoredContexts.length)void nasRefreshRestoredContexts({force:true}).catch(()=>{});
    }
    if(kinds.tabel)void nasFeedTabel(kinds.tabel).catch(()=>{});
    try{updateSyncUI();}catch(_){}
  }
  // Поток не поднялся (прокси режет, офлайн, старый сервер): возвращаем прежний
  // опрос. Ошибку не показываем — это не сбой данных, а другой способ обмена.
  function nasFeedDegrade(reason){
    if(nasFeedDegraded)return;
    nasFeedDegraded=true;
    try{console.info('[change-feed] поток недоступен, возвращаюсь к опросу:',reason);}catch(_){}
    nasFeedApplyPolling(NAS_FEED_LEGACY_POLL_MS);
  }
  function nasFeedOnState(state,detail){
    if(state==='live'){
      nasFeedDegraded=false;
      nasFeedLastPollAt=Date.now();
      nasFeedApplyPolling(NAS_FEED_POLL_MS);
      return;
    }
    if(state==='offline'||state==='degraded'){
      const failures=Number(detail?.failures||0);
      if(failures>=NAS_FEED_DEGRADE_FAILURES)nasFeedDegrade(detail?.reason||state);
    }
  }
  // Одно соединение на приложение. Повторный вызов ничего не плодит: клиент
  // держит single-flight сам, а здесь ещё и проверяется тот же сеанс.
  async function nasFeedStart(){
    if(nasFeed)return true;
    if(!nasChangeFeedEnabled())return false;
    const client=nasRuntimeClient,epoch=nasRuntimeEpoch;
    if(!client||epoch!==nasRuntimeEpoch||currentUserStatus!=='active')return false;
    if(typeof nasScreenVisible==='function'&&!nasScreenVisible())return false;
    if(typeof linkHintOffline==='function'?linkHintOffline():(typeof navigator!=='undefined'&&navigator.onLine===false))return false;
    let module;
    try{module=await nasFeedLoad();}catch(_){return false;}
    if(epoch!==nasRuntimeEpoch||client!==nasRuntimeClient)return false;
    if(nasFeed)return true;
    nasFeedEpoch=epoch;nasFeedDegraded=false;
    const feed=module.createChangeFeed({
      baseUrl:nasApiBase(),
      getToken:async()=>{const user=wtAuthUser();return user&&typeof user.getIdToken==='function'?user.getIdToken(false):'';},
      since:nasFeedStoredSince(client),
      enabled:true,
      coalesceMs:NAS_FEED_COALESCE_MS,
      safetyMs:NAS_FEED_SAFETY_MS,
      storage:(()=>{try{return localStorage;}catch(_){return null;}})(),
      storageKey:nasFeedSinceKey(client),
      onChange:update=>{if(epoch===nasRuntimeEpoch&&client===nasRuntimeClient)nasFeedApply(update);},
      onState:(state,detail)=>{if(epoch===nasRuntimeEpoch&&client===nasRuntimeClient)nasFeedOnState(state,detail);},
    });
    nasFeed=feed;
    nasFeedLastPollAt=Date.now();
    feed.start();
    return true;
  }
  // Возврат на экран: соединение могло умереть в фоне. Сначала догон дешёвым
  // чтением журнала, затем свежий поток.
  function nasFeedResume(){
    if(!nasChangeFeedEnabled()){nasFeedStop();return;}
    void nasFeedStart().then(started=>{
      if(!started||!nasFeed)return;
      void nasFeed.catchUp().catch(()=>{});
    }).catch(()=>{});
  }
  // Уход в фон: соединение закрывается, таймеры снимаются. Телефон не держит
  // сокет и не тратит батарею на пинги, пока приложение не на экране.
  function nasFeedSuspend(){
    nasFeedStop();
  }
  // Видимость и сеть: поток живёт только на экране с сетью. Слушатели ставятся
  // один раз на всё время работы приложения.
  function nasFeedBindVisibility(){
    if(nasFeedVisBound||typeof document==='undefined')return;
    nasFeedVisBound=true;
    document.addEventListener('visibilitychange',()=>{
      if(document.visibilityState==='visible')nasFeedResume();else nasFeedSuspend();
    });
    if(typeof window!=='undefined'&&typeof window.addEventListener==='function'){
      window.addEventListener('online',()=>nasFeedResume());
      window.addEventListener('offline',()=>nasFeedSuspend());
    }
  }
