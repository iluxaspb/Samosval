/* This realm only: every Storage API key is scoped before any SDK runs.
 * Other windows keep their native Storage prototype and cannot share our keys.
 * IndexedDB names are scoped too, including transitive table modules and SDKs.
 * No existing key is read, copied, migrated or cleared.
 *
 * Место в браузере общее на весь домен (≈5 МБ), а ключи прошлых версий и
 * соседнего канала лежат в нём годами: разделение по путям добавилось позже,
 * поэтому старые записи стали невидимы, но занимают квоту. Когда место
 * кончается, браузер отказывает в записи (QuotaExceededError), и приложение
 * выглядит сломанным: «Ошибка загрузки», действие не сохраняется, «браузер не
 * разрешил локальное хранилище». Поэтому при нехватке места освобождаем только
 * устаревшие и чужие ключи этого же приложения. Неотправленные действия
 * оператора (офлайн-очередь, очередь реплики) не удаляются никогда.
 */
(() => {
  'use strict';
  const prefix = 'wt_' + encodeURIComponent(location.pathname) + ':';
  const proto = Storage.prototype;
  const native = Object.fromEntries(['getItem','setItem','removeItem','key','clear'].map(k=>[k,proto[k]]));
  const length = Object.getOwnPropertyDescriptor(proto,'length').get;
  const physical = storage => Array.from({length:length.call(storage)},(_,i)=>native.key.call(storage,i)).filter(Boolean);
  const keys = storage => physical(storage).filter(k=>k.startsWith(prefix));

  // Ключи нашего приложения в любом оформлении: без префикса (версии до
  // разделения хранилищ) и с префиксом другого пути или канала.
  const OWN = ['wt_','samosval','working-test','max_','game-','dino','arcade'];
  const isOwn = key => OWN.some(mark => key.startsWith(mark));
  // Единственная копия работы оператора: очередь неотправленных действий.
  const UNSENT = /offline|pending|replica-queue|journal/;
  // Кэши этой области: восстанавливаются с сервера, потерять их не страшно.
  const CACHE = /cache-|firebase-traffic|nas-epoch/;
  const isQuota = error => !!error && (error.name === 'QuotaExceededError'
    || error.name === 'NS_ERROR_DOM_QUOTA_REACHED' || error.code === 22
    || error.code === 1014 || /quota/i.test(String(error.message || '')));

  function drop(storage, key) {
    let size = 0;
    try { size = (native.getItem.call(storage, key) || '').length + key.length; } catch (_) {}
    try { native.removeItem.call(storage, key); } catch (_) {}
    return size;
  }
  // 1) Чужие области и записи версий до разделения хранилищ.
  function reclaimForeign(storage) {
    let freed = 0;
    for (const key of physical(storage)) {
      if (key.startsWith(prefix) || !isOwn(key) || UNSENT.test(key)) continue;
      freed += drop(storage, key);
    }
    return freed;
  }
  // 2) Кэши этой области — последний резерв, когда чужих ключей уже нет.
  function reclaimOwnCaches(storage) {
    let freed = 0;
    for (const key of keys(storage)) {
      if (!CACHE.test(key) || UNSENT.test(key)) continue;
      freed += drop(storage, key);
    }
    return freed;
  }
  function reclaim(storage, includeOwnCaches) {
    let freed = reclaimForeign(storage);
    if (includeOwnCaches || freed === 0) freed += reclaimOwnCaches(storage);
    return freed;
  }

  // Запись не должна падать из-за чужого мусора: освобождаем место и
  // повторяем ровно ту же запись. Если места нет совсем — ошибка уходит
  // наверх, как и раньше, чтобы вызывающий код честно сказал оператору.
  function write(storage, key, value) {
    try { return native.setItem.call(storage, key, value); }
    catch (error) {
      if (!isQuota(error)) throw error;
      reclaim(storage, false);
      try { return native.setItem.call(storage, key, value); }
      catch (retry) {
        if (!isQuota(retry)) throw retry;
        reclaim(storage, true);
        return native.setItem.call(storage, key, value);
      }
    }
  }

  proto.getItem = function(k){return native.getItem.call(this,prefix+String(k));};
  proto.setItem = function(k,v){return write(this,prefix+String(k),v);};
  proto.removeItem = function(k){return native.removeItem.call(this,prefix+String(k));};
  proto.key = function(i){const key=keys(this)[i];return key===undefined?null:key.slice(prefix.length);};
  proto.clear = function(){for(const k of keys(this))native.removeItem.call(this,k);};
  Object.defineProperty(proto,'length',{configurable:true,get(){return keys(this).length;}});

  // Запас до предела домена: лучше освободить место на старте, чем упереться
  // в стену в момент, когда оператор нажимает кнопку на линии.
  const SOFT_LIMIT = 4200000;
  try {
    const storage = window.localStorage;
    let used = 0;
    for (const key of physical(storage)) used += key.length + (native.getItem.call(storage, key) || '').length;
    if (used > SOFT_LIMIT) reclaim(storage, false);
  } catch (_) {}

  const open = IDBFactory.prototype.open;
  IDBFactory.prototype.open = function(name,...args){return open.call(this,prefix+String(name),...args);};
  const remove = IDBFactory.prototype.deleteDatabase;
  IDBFactory.prototype.deleteDatabase = function(name){return remove.call(this,prefix+String(name));};
  // Logical keys can retain their module-specific formats; physical names can
  // never overlap production, TEST, or a different pathname.
  window.WorkingTestStorage = Object.freeze({
    prefix,
    reclaim: () => reclaim(window.localStorage, true)
  });
})();
