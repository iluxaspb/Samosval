// Возврат на ту же вкладку после обновления приложения (жалоба №32,
// 04.12.2026). Раньше перезагрузка после обновления service worker всегда
// открывала «Линию», и человек терял место, где работал. Запоминаем раздел
// (и подраздел админки) и возвращаемся туда, когда права уже загружены.
//
// Правила чистые и без DOM: их проверяет юнит-тест. Хранилище передаётся
// снаружи, поэтому тест не трогает настоящий localStorage.
(function (root) {
  const TAB_KEY = 'wt-last-tab';
  const ADMIN_KEY = 'wt-last-admin-tab';
  // Восстанавливаем только обычные вкладки. Табель открывается своей
  // функцией, плагины — своими, их сюда не подставляем. Чата здесь нет
  // (жалоба №72, 05.12.2026): он открывается только действием человека —
  // иконкой, меню или push, — иначе перезагрузка открывала закрытый чат.
  const TABS = ['line', 'report', 'archive', 'trucks', 'analytics', 'admin', 'backup'];
  const ADMIN_TABS = ['bugs', 'requests', 'users', 'permissions', 'server',
    'lobby', 'share', 'plugins', 'console', 'appsettings'];

  function text(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function pickTab(raw) {
    const name = text(raw);
    return TABS.indexOf(name) >= 0 ? name : '';
  }

  function pickAdminTab(raw) {
    const name = text(raw);
    return ADMIN_TABS.indexOf(name) >= 0 ? name : '';
  }

  function storageOf(candidate) {
    if (candidate && typeof candidate.getItem === 'function' && typeof candidate.setItem === 'function') return candidate;
    return null;
  }

  // Вызов без хранилища берёт localStorage: так ошибиться в порядке
  // аргументов нельзя (именно на этом сломался первый вариант — жалоба №32).
  function saveTab(storage, name) {
    if (name === undefined) { name = storage; storage = root.localStorage; }
    const tab = pickTab(name);
    if (!tab) return '';
    const store = storageOf(storage);
    if (!store) return tab;
    try { store.setItem(TAB_KEY, tab); } catch (error) { /* место в хранилище не критично */ }
    return tab;
  }

  function readTab(storage) {
    const store = storageOf(storage);
    if (!store) return '';
    try { return pickTab(store.getItem(TAB_KEY)); } catch (error) { return ''; }
  }

  function saveAdmin(storage, name) {
    if (name === undefined) { name = storage; storage = root.localStorage; }
    const tab = pickAdminTab(name);
    if (!tab) return '';
    const store = storageOf(storage);
    if (!store) return tab;
    try { store.setItem(ADMIN_KEY, tab); } catch (error) { /* не критично */ }
    return tab;
  }

  function readAdmin(storage) {
    const store = storageOf(storage);
    if (!store) return '';
    try { return pickAdminTab(store.getItem(ADMIN_KEY)); } catch (error) { return ''; }
  }

  // Возврат к сохранённому разделу. Админку открываем только тому, кому она
  // разрешена: иначе после смены роли человек получил бы «Только админ».
  function restore(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const tab = readTab(opts.storage);
    if (!tab) return '';
    if (tab === 'admin' && typeof opts.canAdmin === 'function' && !opts.canAdmin()) return '';
    if (typeof opts.open === 'function') opts.open(tab, readAdmin(opts.storage));
    return tab;
  }

  // Установка в живом приложении: после загрузки прав возвращаем раздел один
  // раз за открытие страницы. MutationObserver ловит data-perms-ready, который
  // ставит загрузка прав (04-subscriptions.js, 21-nas-runtime.js).
  function install() {
    if (typeof document === 'undefined') return;
    let restored = false;
    const storage = (() => { try { return root.localStorage; } catch (error) { return null; } })();
    const open = (tab, adminTab) => {
      if (typeof root.switchTab !== 'function') return;
      if (tab === 'admin') {
        root.switchTab('admin', document.getElementById('nav-admin'));
        const name = adminTab || 'bugs';
        const button = document.querySelector('.admin-tab-btn[data-admin-tab="' + name + '"]');
        if (typeof root.switchAdminTab === 'function') root.switchAdminTab(name, button);
        return;
      }
      root.switchTab(tab, document.getElementById('nav-' + tab));
    };
    const run = () => {
      if (restored) return;
      if (!document.body || document.body.getAttribute('data-perms-ready') !== '1') return;
      restored = true;
      restore({
        storage,
        canAdmin: typeof root.canAdmin === 'function' ? root.canAdmin : null,
        open,
      });
    };
    const start = () => {
      run();
      if (typeof MutationObserver !== 'function' || !document.body) return;
      const observer = new MutationObserver(run);
      observer.observe(document.body, { attributes: true, attributeFilter: ['data-perms-ready'] });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  }

  const api = { TABS, ADMIN_TABS, pickTab, pickAdminTab, saveTab, readTab, saveAdmin, readAdmin, restore };
  root.WorkingTestLastTab = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof document !== 'undefined') install();
})(typeof window !== 'undefined' ? window : globalThis);
