  // === ВХОД ЧЕРЕЗ UBUNTU API ===
  // Пароль, сессии и заявки проверяет сервер Ubuntu. Firebase SDK остаётся
  // подключённым для данных, но не используется для входа, ролей и заявок.
  const WT_AUTH_ACCESS_KEY = 'wt_access_token';
  const WT_AUTH_REFRESH_KEY = 'wt_refresh_token';
  const WT_AUTH_EXPIRES_KEY = 'wt_access_expires';
  const WT_AUTH_PROFILE_KEY = 'wt_user_profile';
  const WT_AUTH_EMAIL_KEY = 'working-test-saved-email';
  const WT_AUTH_REFRESH_MARGIN_MS = 120000;
  const WT_AUTH_ERRORS = {
    'invalid-credentials': 'Неверная почта или пароль.',
    'identity-email-required': 'Проверьте адрес почты.',
    'invalid-email': 'Проверьте адрес почты.',
    'invalid-password': 'Пароль должен быть от 8 до 512 символов, без пробелов по краям.',
    'email-already-exists': 'Этот e-mail уже зарегистрирован. Нажмите «Войти».',
    'invalid-nickname': 'Проверьте имя пользователя.',
    'account-disabled': 'Доступ ограничен администратором. Обратитесь к администратору.',
    'account-deleted': 'Учётная запись удалена. Обратитесь к администратору.',
    'pending-approval': 'Заявка ожидает подтверждения администратора.',
    'invalid-session': 'Сеанс истёк. Войдите снова.',
    'invalid-reset-token': 'Код восстановления недействителен или устарел. Запросите новый.',
    'identity-not-ready': 'Сервер ещё не готов принимать вход. Попробуйте позже.',
    'server-error': 'Сервер временно недоступен. Попробуйте позже.',
    'origin-not-allowed': 'Этот адрес сайта не разрешён сервером.',
    'unsupported-media-type': 'Сервер не принял формат запроса.',
    'invalid-json': 'Сервер не разобрал запрос.',
    'body-too-large': 'Слишком большой запрос.'
  };
  let wtSession = null, wtSessionUser = null, wtRefreshTimer = null, wtRefreshFlight = null;
  let wtSessionHandler = null, wtAuthBusy = false, wtResumeStarted = false;
  let registrationInFlight = false;
  function wtAuthBase() {
    try {
      if (typeof nasApiBase === 'function') {
        const base = nasApiBase();
        if (typeof base === 'string' && base) return base.replace(/\/+$/, '');
      }
    } catch (_) {}
    try {
      const fallback = WORKING_TEST_UBUNTU_API_BASE;
      if (typeof fallback === 'string' && fallback) return fallback.replace(/\/+$/, '');
    } catch (_) {}
    return '';
  }
  function wtAuthMessage(code) {
    return WT_AUTH_ERRORS[code] || 'Не удалось выполнить действие. Проверьте соединение и повторите.';
  }
  // В журнал устройств уходят только признаки устройства: без адресов и токенов.
  function wtDeviceInfo() {
    const info = {};
    try { if (navigator.userAgent) info.userAgent = String(navigator.userAgent).slice(0, 200); } catch (_) {}
    try { if (navigator.platform) info.platform = String(navigator.platform).slice(0, 200); } catch (_) {}
    return info;
  }
  async function wtAuthRequest(path, body, options) {
    const base = wtAuthBase();
    if (!base) throw Object.assign(Error('Не настроен адрес сервера Ubuntu.'), { code: 'no-api-base' });
    const headers = {};
    let payload;
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const token = options && options.accessToken;
    if (token) headers.Authorization = 'Bearer ' + token;
    let response;
    try {
      response = await fetch(base + path, Object.assign({ method: 'POST', headers, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' }, payload !== undefined ? { body: payload } : {}));
    } catch (_) {
      throw Object.assign(Error('Нет связи с сервером Ubuntu. Проверьте интернет и повторите.'), { code: 'network' });
    }
    let data = null;
    try { data = await response.json(); } catch (_) {}
    if (!response.ok) {
      const code = data && typeof data.error === 'string' ? data.error : 'http-' + response.status;
      throw Object.assign(Error(wtAuthMessage(code)), { code, status: response.status });
    }
    if (!data || typeof data !== 'object') throw Object.assign(Error('Сервер ответил неожиданно. Повторите действие.'), { code: 'invalid-response' });
    return data;
  }
  function wtValidProfile(profile) {
    return !!profile && typeof profile === 'object' && typeof profile.uid === 'string' && profile.uid.length > 0 && profile.uid.length <= 128;
  }
  function wtCacheProfile(profile) {
    if (!wtValidProfile(profile)) return null;
    try { localStorage.setItem(WT_AUTH_PROFILE_KEY, JSON.stringify(profile)); } catch (_) {}
    return profile;
  }
  function wtStoredProfile() {
    try {
      const raw = localStorage.getItem(WT_AUTH_PROFILE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return wtValidProfile(parsed) ? parsed : null;
    } catch (_) { return null; }
  }
  function wtStoredRefreshToken() {
    try { const value = localStorage.getItem(WT_AUTH_REFRESH_KEY); return typeof value === 'string' ? value : ''; } catch (_) { return ''; }
  }
  function wtStoredAccessToken() {
    try { const value = localStorage.getItem(WT_AUTH_ACCESS_KEY); return typeof value === 'string' ? value : ''; } catch (_) { return ''; }
  }
  function wtStoredExpiresAt() {
    try { const value = Number(localStorage.getItem(WT_AUTH_EXPIRES_KEY)); return Number.isFinite(value) && value > 0 ? value : 0; } catch (_) { return 0; }
  }
  function wtAccessToken() { return wtSession ? wtSession.accessToken : ''; }
  // Тот же объект-владелец нужен клиенту данных Ubuntu: подпись сессии одна.
  function wtAuthUser() {
    if (!wtSession || !wtValidProfile(wtSession.profile)) return null;
    const profile = wtSession.profile;
    if (wtSessionUser && wtSessionUser.uid === profile.uid) return wtSessionUser;
    wtSessionUser = {
      uid: profile.uid,
      email: profile.email || '',
      displayName: profile.nickname || '',
      localSession: true,
      getIdToken: async force => {
        if (!wtSession || wtSession.profile.uid !== profile.uid) return '';
        if (force === true || wtTokenExpiring()) {
          // Служба уведомлений APK продлевает тот же сеанс в фоне: её пара
          // может быть свежее страницы (жалоба №85). Сначала берём её.
          if (wtAdoptShellSession() && !wtTokenExpiring()) return wtSession.accessToken;
          if (force !== true && !wtTokenExpiring()) return wtSession.accessToken;
          try { await wtRefreshSession(); }
          catch (error) {
            // 401 от /auth/refresh — сеанс действительно кончился. Раньше
            // ошибка проглатывалась, и приложение вечно слало мёртвый токен,
            // выглядя «офлайн». Показываем вход с понятным текстом.
            if (wtSessionExpired(error)) { wtEndSession(); return ''; }
            // Сеть недоступна: сеанс сохраняется, работаем офлайн.
          }
        }
        return wtSession && wtSession.profile.uid === profile.uid ? wtSession.accessToken : '';
      }
    };
    return wtSessionUser;
  }
  // 401 и invalid-session означают конец сеанса; сетевой сбой — нет.
  function wtSessionExpired(error) {
    return !!error && (error.code === 'invalid-session' || error.status === 401);
  }
  // Конец сеанса: чистим токены, показываем вход и объясняем причину.
  function wtEndSession(message) {
    wtClearSession();
    wtShowAuthScreens('signed-out');
    wtNotifySession(null);
    wtAuthError(document.getElementById('authError'), message || wtAuthMessage('invalid-session'), true);
  }
  function wtTokenExpiring() {
    const expiresAt = wtSession ? Number(wtSession.expiresAt) || 0 : 0;
    return !expiresAt || expiresAt - Date.now() <= WT_AUTH_REFRESH_MARGIN_MS;
  }
  // Мост к Android-оболочке: служба фоновых уведомлений берёт сеанс отсюда.
  // В браузере моста нет — функция ничего не делает.
  function wtSyncShellSession() {
    const shell = typeof window !== 'undefined' ? window.SamosvalShell : null;
    if (!shell || typeof shell.setSession !== 'function') return;
    try {
      if (wtSession && wtValidProfile(wtSession.profile)) {
        shell.setSession(JSON.stringify({
          accessToken: wtSession.accessToken,
          refreshToken: wtSession.refreshToken,
          expiresAt: Number(wtSession.expiresAt) || 0,
          uid: wtSession.profile.uid,
          name: wtSession.profile.nickname || '',
          admin: typeof canAdmin === 'function' && canAdmin() === true
        }));
      } else if (typeof shell.clearSession === 'function') shell.clearSession();
    } catch (_) {}
  }
  // Сеанс, который оболочка APK (служба фоновых уведомлений) продлила сама.
  // Токены не покидают телефон: мост отдаёт их только странице приложения.
  function wtShellStoredSession() {
    const shell = typeof window !== 'undefined' ? window.SamosvalShell : null;
    if (!shell || typeof shell.getSession !== 'function') return null;
    try {
      const raw = shell.getSession();
      const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return data && typeof data === 'object' ? data : null;
    } catch (_) { return null; }
  }
  // Берём пару оболочки, только если это тот же пользователь и срок действия
  // больше: иначе чужая учётка или протухшая пара подменит вход.
  function wtAdoptShellSession() {
    if (!wtSession || !wtValidProfile(wtSession.profile)) return false;
    const data = wtShellStoredSession();
    if (!data) return false;
    if (String(data.uid || '') !== wtSession.profile.uid) return false;
    const accessToken = typeof data.accessToken === 'string' ? data.accessToken : '';
    const refreshToken = typeof data.refreshToken === 'string' ? data.refreshToken : '';
    const expiresAt = Number(data.expiresAt) || 0;
    if (!accessToken || !refreshToken) return false;
    if (expiresAt <= (Number(wtSession.expiresAt) || 0)) return false;
    wtSession = Object.assign({}, wtSession, { accessToken, refreshToken, expiresAt });
    try {
      localStorage.setItem(WT_AUTH_ACCESS_KEY, accessToken);
      localStorage.setItem(WT_AUTH_REFRESH_KEY, refreshToken);
      localStorage.setItem(WT_AUTH_EXPIRES_KEY, String(expiresAt));
    } catch (_) {}
    wtScheduleRefresh();
    return true;
  }
  function wtStoreSession(data) {
    const profile = wtValidProfile(data && data.profile) ? data.profile : null;
    if (!profile) throw Object.assign(Error('Сервер не вернул профиль пользователя.'), { code: 'invalid-profile' });
    const accessToken = data && typeof data.accessToken === 'string' ? data.accessToken : '';
    const refreshToken = data && typeof data.refreshToken === 'string' ? data.refreshToken : '';
    if (!accessToken || !refreshToken) throw Object.assign(Error('Сервер не выдал токены сеанса.'), { code: 'invalid-session' });
    const session = { profile, accessToken, refreshToken, expiresAt: Number(data.expiresAt) || 0 };
    // Объект-владелец живёт, пока жив uid: продление сеанса (refresh) не должно
    // пересоздавать его, иначе клиент данных увидит «смену сессии» после простоя.
    if (!wtSessionUser || wtSessionUser.uid !== profile.uid) wtSessionUser = null;
    wtSession = session;
    try {
      localStorage.setItem(WT_AUTH_ACCESS_KEY, accessToken);
      localStorage.setItem(WT_AUTH_REFRESH_KEY, refreshToken);
      localStorage.setItem(WT_AUTH_EXPIRES_KEY, String(Number(data.expiresAt) || 0));
      localStorage.setItem(WT_AUTH_PROFILE_KEY, JSON.stringify(profile));
    } catch (_) {}
    wtScheduleRefresh();
    wtSyncShellSession();
    return wtSession;
  }
  function wtClearSession() {
    wtSession = null; wtSessionUser = null;
    if (wtRefreshTimer) { try { clearTimeout(wtRefreshTimer); } catch (_) {} wtRefreshTimer = null; }
    try {
      localStorage.removeItem(WT_AUTH_ACCESS_KEY);
      localStorage.removeItem(WT_AUTH_REFRESH_KEY);
      localStorage.removeItem(WT_AUTH_EXPIRES_KEY);
      localStorage.removeItem(WT_AUTH_PROFILE_KEY);
    } catch (_) {}
    wtSyncShellSession();
  }
  function wtScheduleRefresh() {
    if (wtRefreshTimer) { try { clearTimeout(wtRefreshTimer); } catch (_) {} wtRefreshTimer = null; }
    const expiresAt = wtSession ? Number(wtSession.expiresAt) || 0 : 0;
    if (!expiresAt || typeof setTimeout !== 'function') return;
    // setTimeout не умеет ждать больше 24,8 суток: больший срок он считает
    // нулевым и запускает продление немедленно. Ограничиваем задержку.
    const delay = Math.min(2147483647, Math.max(5000, expiresAt - Date.now() - WT_AUTH_REFRESH_MARGIN_MS));
    wtRefreshTimer = setTimeout(() => {
      wtRefreshSession().catch(error => { if (wtSessionExpired(error)) wtEndSession(); });
    }, delay);
  }
  // Продление сеанса. Ошибка означает конец сеанса: токены очищаются, экран
  // входа показывается заново. Молча продолжать работу нельзя.
  async function wtRefreshSession() {
    if (wtRefreshFlight) return wtRefreshFlight;
    const refreshToken = wtSession ? wtSession.refreshToken : wtStoredRefreshToken();
    if (!refreshToken) throw Object.assign(Error(wtAuthMessage('invalid-session')), { code: 'invalid-session' });
    const work = (async () => {
      const data = await wtAuthRequest('/api/v1/auth/refresh', { refreshToken, device: wtDeviceInfo() });
      if (!data || data.pending === true || !data.accessToken) throw Object.assign(Error(wtAuthMessage('invalid-session')), { code: 'invalid-session' });
      const session = wtStoreSession(data);
      return session;
    })();
    wtRefreshFlight = work;
    try { return await work; } finally { if (wtRefreshFlight === work) wtRefreshFlight = null; }
  }
  function wtProfileStatus(profile) {
    if (!wtValidProfile(profile)) return 'signed-out';
    if (profile.deleted === true) return 'deleted';
    if (profile.status === 'pending') return 'pending';
    if (profile.status === 'active') return 'active';
    return 'disabled';
  }
  // Статус берётся только из профиля сервера: pending — ожидание, disabled и
  // deleted — блокировка, active — рабочий интерфейс.
  function wtShowAuthScreens(status, profile) {
    const overlay = document.getElementById('authOverlay');
    const pending = document.getElementById('pendingScreen');
    const disabled = document.getElementById('disabledScreen');
    const header = document.getElementById('mainHeader');
    const container = document.querySelector('.container');
    const nav = document.querySelector('nav');
    const isActive = status === 'active';
    if (overlay) overlay.style.display = status === 'signed-out' ? 'flex' : 'none';
    if (pending) pending.style.display = status === 'pending' ? 'flex' : 'none';
    if (disabled) disabled.style.display = status === 'disabled' || status === 'deleted' ? 'flex' : 'none';
    if (header) header.style.display = isActive ? '' : 'none';
    if (container) container.style.display = isActive ? '' : 'none';
    if (nav) nav.style.display = isActive ? 'flex' : 'none';
    if (status === 'pending') {
      const text = document.getElementById('registrationStatusText');
      if (text) text.textContent = 'Учётная запись ожидает подтверждения администратора.';
    }
    if (status === 'disabled' || status === 'deleted') {
      const title = document.getElementById('disabledStatusTitle');
      const text = document.getElementById('disabledStatusText');
      const reason = profile && typeof profile.rejectionReason === 'string' && profile.rejectionReason ? profile.rejectionReason : '';
      if (title) title.textContent = status === 'deleted' ? 'Учётная запись удалена' : 'Доступ временно ограничен';
      if (text) text.textContent = reason || (status === 'deleted'
        ? 'Учётная запись удалена администратором. Обратитесь к администратору.'
        : 'Доступ ограничен администратором. Обратитесь к администратору, чтобы восстановить доступ.');
    }
    if (status === 'signed-out') {
      wtEnsureRecoveryUI();
      try {
        const saved = localStorage.getItem(WT_AUTH_EMAIL_KEY);
        const field = document.getElementById('authEmail');
        if (saved && field && !field.value) field.value = saved;
      } catch (_) {}
    }
  }
  function wtNotifySession(user) {
    // Событие для модулей, которые раньше реагировали на вход Firebase
    // (например, сброс стека отмены/восстановления).
    try { window.dispatchEvent(new CustomEvent('wt-auth-session-changed', { detail: { uid: user && user.uid ? user.uid : null } })); } catch (_) {}
    if (typeof wtSessionHandler !== 'function') return;
    try { wtSessionHandler(user); } catch (error) {
      // 1.7.11: ошибка обработчика сессии роняла wtApplyAuthUser до запуска
      // NAS-рантайма — UI навсегда оставался на «Проверка учётной записи…».
      // Выводим её в консоль и сохраняем для страховочного таймера (04-subscriptions).
      console.error('working-test: ошибка обработчика сессии (wtSessionHandler):', error);
      if (typeof wtAuthCheckLastError !== 'undefined') { try { wtAuthCheckLastError = error; } catch (_) {} }
      if (typeof reportSyncError === 'function') reportSyncError('auth', error);
    }
  }
  function wtApplyLocalSession(profile) {
    const status = wtProfileStatus(profile);
    if (status === 'active') {
      wtShowAuthScreens('active', profile);
      wtNotifySession(wtAuthUser());
      return;
    }
    // Сначала сбрасываем состояние прошлого пользователя, затем показываем экран
    // ожидания или блокировки: рабочие данные остаются недоступны.
    wtNotifySession(null);
    wtShowAuthScreens(status, profile);
  }
  function wtSetSessionHandler(handler) {
    wtSessionHandler = typeof handler === 'function' ? handler : null;
    wtResumeStoredSession();
  }
  // Автовход: продлеваем сохранённый сеанс. Любая ошибка очищает токены и
  // возвращает экран входа — приложение не остаётся в подвешенном состоянии.
  function wtResumeStoredSession() {
    if (wtResumeStarted) return; wtResumeStarted = true;
    const stored = wtStoredProfile();
    const refreshToken = wtStoredRefreshToken();
    const accessToken = wtStoredAccessToken();
    if (!stored || (!refreshToken && !accessToken)) { wtShowAuthScreens('signed-out'); wtNotifySession(null); return; }
    wtSession = { profile: stored, accessToken, refreshToken, expiresAt: wtStoredExpiresAt() };
    wtShowAuthScreens(wtProfileStatus(stored), stored);
    // Оболочка APK могла продлить сеанс в фоне, пока приложение было закрыто:
    // её пара свежее, и сеть для входа не нужна (жалоба №85).
    wtAdoptShellSession();
    if (wtSession.accessToken && !wtTokenExpiring()) {
      wtApplyLocalSession(stored);
      wtScheduleRefresh();
      return;
    }
    wtRefreshSession().then(session => {
      wtApplyLocalSession(session.profile);
    }).catch(error => {
      // Отозванный сеанс объясняем человеку понятным текстом; сетевой сбой
      // остаётся прежним сценарием «нет связи».
      if (wtSessionExpired(error)) { wtEndSession(); return; }
      wtClearSession();
      wtShowAuthScreens('signed-out');
      wtNotifySession(null);
    });
  }
  function wtAuthError(element, text, isError) {
    if (!element) return;
    element.style.color = isError ? 'var(--danger)' : 'var(--text)';
    element.textContent = text || '';
  }
  // Видимое и доступное состояние ожидания кнопки «Войти»: кнопка
  // недоступна для повтора, подпись меняется, aria-busy сообщает о занятости.
  // Сообщение «⏳ Вход...» остаётся в #authError вне кнопки.
  function wtSetLoginBusy(busy) {
    const button = document.getElementById('loginBtn')
      || document.querySelector('#authOverlay button[onclick="handleLogin()"]');
    if (!button) return;
    button.disabled = !!busy;
    if (busy) {
      if (typeof button.setAttribute === 'function') button.setAttribute('aria-busy', 'true');
      button.textContent = 'Вход…';
    } else {
      if (typeof button.removeAttribute === 'function') button.removeAttribute('aria-busy');
      button.textContent = 'Войти';
    }
  }
  async function handleLogin() {
    if (wtAuthBusy) return;
    const emailField = document.getElementById('authEmail');
    const passwordField = document.getElementById('authPassword');
    const error = document.getElementById('authError');
    const email = emailField ? emailField.value.trim() : '';
    const password = passwordField ? passwordField.value : '';
    if (!email || !password) { wtAuthError(error, 'Укажите почту и пароль.', true); return; }
    wtAuthBusy = true;
    wtSetLoginBusy(true);
    wtAuthError(error, '⏳ Вход...', false);
    try {
      const data = await wtAuthRequest('/api/v1/auth/login', { email, password, device: wtDeviceInfo() });
      if (passwordField) passwordField.value = '';
      try { localStorage.setItem(WT_AUTH_EMAIL_KEY, email); } catch (_) {}
      if (data && data.pending === true) {
        const profile = wtCacheProfile(data.profile);
        wtAuthError(error, '', false);
        wtApplyLocalSession(profile);
        return;
      }
      const session = wtStoreSession(data);
      wtAuthError(error, '', false);
      wtApplyLocalSession(session.profile);
    } catch (failure) {
      wtAuthError(error, failure.message || wtAuthMessage(failure.code), true);
    } finally {
      wtAuthBusy = false;
      wtSetLoginBusy(false);
    }
  }
  // Заявку создаёт сервер при регистрации: повторная запись в Firebase не нужна.
  async function ensurePendingAccount() { return null; }
  async function handleRegister() {
    if (registrationInFlight) return;
    const emailField = document.getElementById('authEmail');
    const passwordField = document.getElementById('authPassword');
    const error = document.getElementById('authError');
    const email = emailField ? emailField.value.trim() : '';
    const password = passwordField ? passwordField.value : '';
    if (!email || !password) { wtAuthError(error, 'Введите e-mail и пароль.', true); return; }
    if (password.length < 8) { wtAuthError(error, 'Пароль должен быть не короче 8 символов.', true); return; }
    registrationInFlight = true;
    const button = document.getElementById('registerBtn');
    if (button) button.disabled = true;
    wtAuthError(error, 'Создаём заявку…', false);
    try {
      const data = await wtAuthRequest('/api/v1/auth/register', { email, password, device: wtDeviceInfo() });
      if (passwordField) passwordField.value = '';
      if (data && (data.pending === true || !data.accessToken)) {
        const text = 'Заявка отправлена. Ожидайте подтверждения администратора.';
        wtAuthError(error, text, false);
        const status = document.getElementById('registrationStatusText');
        if (status) status.textContent = text;
        wtApplyLocalSession(wtCacheProfile(data.profile));
        return;
      }
      const session = wtStoreSession(data);
      wtAuthError(error, '', false);
      wtApplyLocalSession(session.profile);
    } catch (failure) {
      wtAuthError(error, failure.message || wtAuthMessage(failure.code), true);
    } finally {
      if (passwordField) passwordField.value = '';
      registrationInFlight = false;
      if (button) button.disabled = false;
    }
  }
  // Завершение текущей сессии без вопроса и без перезагрузки: вопрос и
  // перезагрузку оставляет за собой handleLogout. Отладочная смена аккаунта
  // этот путь не использует — она входит под тестовой учёткой и гасит прежний
  // токен только после успешного входа (features/debug-accounts.js).
  async function wtEndSessionQuietly() {
    const refreshToken = wtSession ? wtSession.refreshToken : wtStoredRefreshToken();
    try { if (typeof isNasRuntime === 'function' && isNasRuntime()) await leaveNasPresence(); } catch (_) {}
    // Сессию на сервере отзываем, но локальный выход выполняем в любом случае.
    if (refreshToken) { try { await wtAuthRequest('/api/v1/auth/logout', { refreshToken }); } catch (_) {} }
    wtClearSession();
    try { localStorage.removeItem(WT_AUTH_EMAIL_KEY); } catch (_) {}
    wtNotifySession(null);
  }
  // Экран ограничения доступа (#disabledScreen) держит свой слой выше окон
  // (z-index 2147483646 в game-coins-style.css), поэтому обычное
  // подтверждение под ним не видно и не нажимается. Штатный вопрос выхода с
  // этого экрана вкладывается в сам экран (pretty-confirm, opts.container):
  // общий слой окон не повышается, ограничение остаётся на месте, обе кнопки
  // действительно нажимаются.
  function wtLogoutConfirmOptions() {
    const restricted = document.getElementById('disabledScreen');
    if (!restricted) return undefined;
    if (getComputedStyle(restricted).display === 'none') return undefined;
    return { container: restricted };
  }
  // `confirmed: true` — вопрос уже задан вызывающим экраном (кнопка «Выйти» в
  // лобби спрашивает точным текстом). Второго окна тогда нет, а выход
  // остаётся ровно одним путём.
  async function handleLogout(options) {
    const alreadyConfirmed = !!(options && options.confirmed === true);
    if (!alreadyConfirmed && !(await appConfirm('Выйти?', wtLogoutConfirmOptions()))) return;
    await wtEndSessionQuietly();
    wtShowAuthScreens('signed-out');
    // Перезагрузка только после очистки токенов и экранов: если она не
    // выполнится, приложение всё равно останется на экране входа, а не
    // вернётся в прежнюю сессию.
    location.reload();
  }
  // Меню аккаунта в шапке (решение владельца 01.12.2026): нажатие на имя
  // открывает одно окно с действиями вместо прямого выхода. «Выйти с линии»
  // снимает участие в текущей смене (смена остаётся открытой), «Выйти из
  // аккаунта» завершает сессию, «История версий» открывает журнал изменений,
  // администратору доступна отладочная смена аккаунта.
  const WT_ROLE_NAMES = {
    admin: 'Администратор', senior_foreman: 'Старший прораб', foreman: 'Прораб',
    master: 'Мастер', lopater: 'Лопатёр', viewer: 'Наблюдатель'
  };

  function wtAccountLobby() {
    const lobby = window.__wtLobby;
    return lobby && typeof lobby === 'object' ? lobby : null;
  }

  let wtAccountOpener = null;
  function wtAccountMenuKeydown(event) {
    const key = event && (event.key || event.code);
    if (key !== 'Escape' && key !== 'Esc') return;
    if (typeof __wtHasLayerAbove === 'function'
        && __wtHasLayerAbove(10085, document.getElementById('wtAccountMenu'))) return;
    if (event.cancelable && typeof event.preventDefault === 'function') event.preventDefault();
    wtCloseAccountMenu();
  }
  function wtCloseAccountMenu(restoreFocus) {
    document.removeEventListener('keydown', wtAccountMenuKeydown);
    const node = document.getElementById('wtAccountMenu');
    if (node && node.parentNode) node.parentNode.removeChild(node);
    if (restoreFocus !== false && wtAccountOpener) {
      const opener = wtAccountOpener;
      wtAccountOpener = null;
      if (typeof __wtFocusReturn === 'function') {
        __wtFocusReturn(opener, function () {
          return document.querySelector('#lobbyScreen:not([hidden]) .lobby-hello')
            || document.querySelector('.user-badge');
        });
      }
    }
  }

  function wtShowAccountError(text) {
    if (typeof showToastEl === 'function') showToastEl('⚠️ ' + text, true);
  }

  async function wtLeaveShiftFromMenu() {
    const lobby = wtAccountLobby();
    const shift = lobby && typeof lobby.activeShift === 'function' ? lobby.activeShift() : null;
    if (!shift) { wtShowAccountError('Активная смена не найдена. Обновите экран.'); return; }
    const name = typeof shift.name === 'string' && shift.name ? shift.name : 'текущая';
    const question = 'Выйти с линии? Смена «' + name + '» останется открытой, вы сможете вернуться в неё по заявке.';
    const ok = typeof appConfirm === 'function' ? await appConfirm(question) : window.confirm(question);
    if (!ok) return;
    const result = await lobby.leaveActiveShift(shift);
    if (result && result.ok === true) {
      wtCloseAccountMenu();
      try { lobby.refresh(); } catch (_) { /* список обновится тиком */ }
      try { lobby.show(); lobby.render(); } catch (_) { /* экран уже показан */ }
      return;
    }
    const code = result && result.code;
    if (code === 'last-shift-member') {
      wtShowAccountError('Вы единственный участник смены. Чтобы выйти, сначала закройте смену.');
    } else if (code === 'forbidden') {
      wtShowAccountError('Выйти из смены может хозяин смены, старший прораб или администратор.');
    } else if (code === 'not-shift-member') {
      wtShowAccountError('Вы уже не участник этой смены.');
    } else {
      wtShowAccountError('Не удалось выйти из смены. Обновите экран и повторите.');
    }
  }

  // Игровые данные для меню: монеты, ранг, прогресс и место в таблице смены.
  // Модуль игр может быть выключен — тогда блок просто не показывается.
  function wtAccountCoins() {
    try {
      const snapshot = window.__gameEconomy && typeof window.__gameEconomy.snapshot === 'function'
        ? window.__gameEconomy.snapshot() : null;
      const core = window.__gameCoinsCore;
      if (!snapshot || snapshot.enabled !== true || !core) return null;
      const coins = Number(snapshot.earned) || 0;
      const level = typeof core.rank === 'function' ? core.rank(coins) : null;
      const levels = Array.isArray(core.levels) ? core.levels : [];
      const next = levels.find(x => x.at > coins) || null;
      // Место в таблице текущей смены: та же таблица, что открывает кошелёк.
      let place = null;
      let total = 0;
      try {
        const shiftId = typeof state === 'object' && state && state.shift
          ? (state.shift.id || state.shift.shiftId) : null;
        const filter = shiftId ? { shiftId } : {};
        const rows = typeof core.calculate === 'function' ? core.calculate(snapshot.records, filter) : [];
        total = Array.isArray(rows) ? rows.length : 0;
        const me = String(typeof currentEmail === 'string' ? currentEmail : '').trim().toLowerCase();
        const index = total ? rows.findIndex(row => String(row.user) === me) : -1;
        place = index >= 0 ? index + 1 : null;
      } catch (_) { place = null; }
      return { coins, level, next, place, total, ready: snapshot.ready === true };
    } catch (_) { return null; }
  }

  // Время на линии: от открытия смены до сейчас, простыми словами.
  function wtTimeOnLine(shift) {
    const opened = shift && Number.isFinite(Number(shift.openedAt)) ? Number(shift.openedAt) : 0;
    const startedAt = opened || (shift && typeof shift.openedAt === 'string' ? Date.parse(shift.openedAt) : NaN);
    if (!Number.isFinite(startedAt) || startedAt <= 0) return '';
    const minutes = Math.max(0, Math.floor((Date.now() - startedAt) / 60000));
    if (minutes < 60) return 'на линии ' + minutes + ' мин';
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return 'на линии ' + hours + ' ч' + (rest ? ' ' + rest + ' мин' : '');
  }

  function wtOpenAccountMenu() {
    const hadMenu = !!document.getElementById('wtAccountMenu');
    if (!hadMenu) wtAccountOpener = document.activeElement;
    wtCloseAccountMenu(false);
    const lobby = wtAccountLobby();
    const shift = lobby && typeof lobby.activeShift === 'function' ? lobby.activeShift() : null;
    const canLeave = !!(shift && lobby && typeof lobby.canLeaveShift === 'function' && lobby.canLeaveShift());
    const role = typeof currentUserRole === 'string' ? currentUserRole : '';
    const name = typeof getUserName === 'function' ? getUserName() : 'Аккаунт';

    const overlay = document.createElement('div');
    overlay.id = 'wtAccountMenu';
    overlay.className = 'wt-acct-overlay';
    const sheet = document.createElement('div');
    sheet.className = 'wt-acct-sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', 'Аккаунт');

    const head = document.createElement('div');
    head.className = 'wt-acct-head';
    const headText = document.createElement('div');
    headText.className = 'wt-acct-head-text';
    const nameNode = document.createElement('div');
    nameNode.className = 'wt-acct-name';
    nameNode.textContent = name;
    const roleNode = document.createElement('div');
    roleNode.className = 'wt-acct-role';
    // Роль, объект и время на линии — одной строкой под именем.
    const roleBits = [WT_ROLE_NAMES[role] || 'Участник'];
    if (shift) {
      roleBits.push(shift.objectName || 'смена идёт');
      const onLine = wtTimeOnLine(shift);
      if (onLine) roleBits.push(onLine);
    } else {
      roleBits.push('не на линии');
    }
    roleNode.textContent = roleBits.join(' · ');
    headText.appendChild(nameNode);
    headText.appendChild(roleNode);
    head.appendChild(headText);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'wt-acct-close';
    close.setAttribute('aria-label', 'Закрыть');
    close.textContent = '✕';
    close.addEventListener('click', function () { wtCloseAccountMenu(); });
    head.appendChild(close);
    sheet.appendChild(head);

    // Статус и рейтинг — красиво и коротко: монеты, ранг, полоса до
    // следующего ранга. Показываются только когда игровой режим включён.
    const coins = wtAccountCoins();
    if (coins) {
      const profile = document.createElement('div');
      profile.className = 'wt-acct-profile';
      const walletLine = document.createElement('div');
      walletLine.className = 'wt-acct-wallet';
      const walletValue = document.createElement('strong');
      walletValue.textContent = '🪙 ' + coins.coins.toLocaleString('ru-RU');
      walletLine.appendChild(walletValue);
      const rankValue = document.createElement('span');
      rankValue.className = 'wt-acct-rank';
      rankValue.textContent = coins.level && coins.level.name ? coins.level.name : '';
      walletLine.appendChild(rankValue);
      profile.appendChild(walletLine);
      // Место в таблице смены — рядом с монетами, чтобы не открывать её зря.
      if (coins.place) {
        const placeLine = document.createElement('div');
        placeLine.className = 'wt-acct-place';
        placeLine.textContent = '🏅 ' + coins.place + ' место из ' + coins.total
          + (coins.place === 1 ? ' — вы первый на линии' : ' в таблице смены');
        profile.appendChild(placeLine);
      }
      if (coins.next) {
        const bar = document.createElement('div');
        bar.className = 'wt-acct-bar';
        const fill = document.createElement('span');
        const from = coins.level ? coins.level.at : 0;
        const width = Math.max(0, Math.min(100, ((coins.coins - from) / (coins.next.at - from)) * 100));
        fill.style.width = width + '%';
        bar.appendChild(fill);
        profile.appendChild(bar);
        const hint = document.createElement('div');
        hint.className = 'wt-acct-hint';
        hint.textContent = 'Ещё ' + (coins.next.at - coins.coins).toLocaleString('ru-RU')
          + ' 🪙 до ранга «' + coins.next.name + '»';
        profile.appendChild(hint);
      } else if (coins.level) {
        const hint = document.createElement('div');
        hint.className = 'wt-acct-hint';
        hint.textContent = 'Высший ранг — вы легенда команды';
        profile.appendChild(hint);
      }
      sheet.appendChild(profile);
    }

    const item = (action, glyph, label, note) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'wt-acct-item' + (action === 'logout' ? ' wt-acct-danger' : '');
      button.dataset.accountAction = action;
      const icon = document.createElement('span');
      icon.className = 'wt-acct-icon';
      icon.textContent = glyph;
      button.appendChild(icon);
      const text = document.createElement('span');
      text.className = 'wt-acct-text';
      text.textContent = label;
      if (note) {
        const small = document.createElement('small');
        small.textContent = note;
        text.appendChild(small);
      }
      button.appendChild(text);
      return button;
    };

    // Игровые экраны: тот же рейтинг команды, что открывает кошелёк.
    const openGame = function (view) {
      wtCloseAccountMenu();
      if (typeof window.__gameCoinsOpen === 'function' && window.__gameCoinsOpen(view)) return;
      const wallet = document.getElementById('game-wallet');
      if (wallet && typeof wallet.click === 'function') wallet.click();
    };
    if (coins) {
      const rating = item('rating', '📊', 'Мой рейтинг и таблица команды', 'Кто сколько заработал на линии');
      rating.addEventListener('click', function () { openGame('rating'); });
      sheet.appendChild(rating);
      if (window.RoadShop && typeof window.RoadShop.open === 'function') {
        const shop = item('shop', '🛍', 'Лавка дорожника', 'Темы оформления за монеты');
        shop.addEventListener('click', function () {
          wtCloseAccountMenu();
          try { window.RoadShop.open(); } catch (_) { wtShowAccountError('Лавка сейчас недоступна.'); }
        });
        sheet.appendChild(shop);
      }
      const ledger = item('ledger', '🏆', 'Достижения и движение монет', 'Начисления, штрафы и ранги');
      ledger.addEventListener('click', function () { openGame('ledger'); });
      sheet.appendChild(ledger);
    }

    // Смена и лобби.
    if (shift) {
      const change = item('change-shift', '🔄', 'Сменить смену', 'Выбрать другую смену');
      change.addEventListener('click', function () {
        wtCloseAccountMenu();
        if (!lobby) { wtShowAccountError('Список смен недоступен. Обновите экран.'); return; }
        try { lobby.show(); lobby.render(); } catch (_) { wtShowAccountError('Не удалось открыть список смен.'); }
      });
      sheet.appendChild(change);
    } else if (lobby) {
      const toLobby = item('open-lobby', '←', 'Выйти в лобби', 'Приветственный экран');
      toLobby.addEventListener('click', function () {
        wtCloseAccountMenu();
        try { lobby.show(); lobby.render(); } catch (_) { wtShowAccountError('Не удалось открыть лобби.'); }
      });
      sheet.appendChild(toLobby);
    }
    if (canLeave) {
      const leave = item('leave-shift', '↩️', 'Выйти с линии', 'Смена останется открытой');
      leave.addEventListener('click', function () { return wtLeaveShiftFromMenu(); });
      sheet.appendChild(leave);
    }

    const logoutButton = item('logout', '🚪', 'Выйти из аккаунта');
    logoutButton.addEventListener('click', function () {
      wtCloseAccountMenu();
      return handleLogout();
    });
    sheet.appendChild(logoutButton);

    if (typeof canAdmin === 'function' && canAdmin() && typeof window.openDebugAccounts === 'function') {
      const switchAccount = item('switch-account', '🔁', 'Сменить аккаунт', 'Отладочные учётные записи');
      switchAccount.addEventListener('click', function () {
        wtCloseAccountMenu();
        window.openDebugAccounts();
      });
      sheet.appendChild(switchAccount);
    }

    overlay.appendChild(sheet);
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) wtCloseAccountMenu();
    });
    document.body.appendChild(overlay);
    document.addEventListener('keydown', wtAccountMenuKeydown);
  }

  function handleUserBadgeClick() {
    wtOpenAccountMenu();
  }
  // === ВОССТАНОВЛЕНИЕ ПАРОЛЯ ===
  // Экран входа не переписывается: блок восстановления создаётся рядом с полями
  // и показывается только по кнопке «Забыли пароль?».
  function wtEnsureRecoveryUI() {
    const card = document.querySelector('#authOverlay .auth-card');
    if (!card || document.getElementById('wtRecoveryBlock')) return;
    const block = document.createElement('div');
    block.id = 'wtRecoveryBlock';
    block.style.display = 'none';
    block.innerHTML = '<div id="wtRecoveryStep1"><button type="button" class="btn btn-secondary" style="width:100%;margin-top:10px;" onclick="handleForgotPassword()">Забыли пароль?</button></div>'
      + '<div id="wtRecoveryStep2" style="display:none;margin-top:10px;">'
      + '<div class="form-group"><label>Код восстановления</label><input type="text" id="wtResetToken" class="form-control" autocomplete="one-time-code" placeholder="Код от администратора"></div>'
      + '<div class="form-group"><label>Новый пароль</label><input type="password" id="wtResetPassword" class="form-control" autocomplete="new-password" placeholder="Не короче 8 символов"></div>'
      + '<div style="display:flex;gap:8px;"><button type="button" class="btn btn-quick" style="flex:1;" onclick="handleResetPassword()">Сменить пароль</button>'
      + '<button type="button" class="btn btn-secondary" style="flex:1;" onclick="wtHidePasswordRecovery()">Отмена</button></div></div>';
    card.append(block);
  }
  function wtShowPasswordRecovery() {
    wtEnsureRecoveryUI();
    const block = document.getElementById('wtRecoveryBlock');
    const step2 = document.getElementById('wtRecoveryStep2');
    if (block) block.style.display = '';
    if (step2) step2.style.display = '';
  }
  function wtHidePasswordRecovery() {
    const block = document.getElementById('wtRecoveryBlock');
    const step2 = document.getElementById('wtRecoveryStep2');
    const token = document.getElementById('wtResetToken');
    const password = document.getElementById('wtResetPassword');
    if (step2) step2.style.display = 'none';
    if (token) token.value = '';
    if (password) password.value = '';
    wtAuthError(document.getElementById('authError'), '', false);
    if (block) block.style.display = 'none';
  }
  async function handleForgotPassword() {
    const emailField = document.getElementById('authEmail');
    const error = document.getElementById('authError');
    const email = emailField ? emailField.value.trim() : '';
    if (!email) { wtAuthError(error, 'Сначала укажите почту в поле Email.', true); return; }
    try {
      const data = await wtAuthRequest('/api/v1/auth/forgot', { email });
      wtAuthError(error, (data && typeof data.message === 'string' && data.message) ? data.message : 'Если учётная запись с такой почтой существует, восстановление подготовлено.', false);
      wtShowPasswordRecovery();
    } catch (failure) {
      wtAuthError(error, failure.message || wtAuthMessage(failure.code), true);
    }
  }
  async function handleResetPassword() {
    const tokenField = document.getElementById('wtResetToken');
    const passwordField = document.getElementById('wtResetPassword');
    const error = document.getElementById('authError');
    const token = tokenField ? tokenField.value.trim() : '';
    const newPassword = passwordField ? passwordField.value : '';
    if (!token) { wtAuthError(error, 'Введите код восстановления.', true); return; }
    if (!newPassword || newPassword.length < 8) { wtAuthError(error, 'Новый пароль должен быть не короче 8 символов.', true); return; }
    try {
      await wtAuthRequest('/api/v1/auth/reset', { token, newPassword });
      wtAuthError(error, 'Пароль изменён. Войдите с новым паролем.', false);
      wtHidePasswordRecovery();
      const loginPassword = document.getElementById('authPassword');
      if (loginPassword) loginPassword.value = '';
    } catch (failure) {
      wtAuthError(error, failure.message || wtAuthMessage(failure.code), true);
    }
  }

  // === АДМИН ===
  // Отказ после загрузки отложенной группы: роль могли снять, пока группа
  // поднималась. Закрываем админку, возвращаем прежний раздел и говорим
  // причину тем же путём, что switchTab (19-navigation.js).
  function wtDenyAdminAfterLoad() {
    if (typeof window.__wtDenyAdminAccess === 'function') window.__wtDenyAdminAccess();
    else if (typeof showError === 'function') showError('Только админ');
  }
  // Группа «игры» отдаёт всем, кто пришёл во время загрузки, один и тот же
  // промис (shell.html, load). Поэтому вход в «Настройки» прикладывает свой
  // обработчик к каждому промису один раз: отказ один — и сообщение одно, даже
  // если человек успел зайти дважды или уйти и вернуться. После отказа
  // загрузчик заводит новый промис, и независимый повтор снова слышен.
  let wtGamesNoticeFor = null;
  function switchAdminTab(tab, btn) {
    document.querySelectorAll('.admin-tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.admin-section').forEach(s => s.classList.remove('active'));
    // Кнопку можно не передавать (служебный вызов): находим её по разделу,
    // иначе активной осталась бы кнопка по умолчанию.
    if(!btn) btn = document.querySelector('.admin-tab-btn[data-admin-tab="' + tab + '"]');
    if(btn) btn.classList.add('active');
    document.getElementById('admin-sub-' + tab).classList.add('active');
    // Жалоба №32 (04.12.2026): запоминаем подраздел, чтобы обновление вернуло
    // человека туда же, где он был.
    try { if (window.WorkingTestLastTab) window.WorkingTestLastTab.saveAdmin(window.localStorage, tab); } catch (error) { /* не критично */ }
    if (tab === 'server') openServerControl();
    if (tab === 'permissions') renderPermissionsMatrix();
    if (tab === 'requests' || tab === 'users') renderAdminPanel();
    if (tab === 'requests') refreshRegistrationRequests();
    if (tab === 'plugins') renderPluginsList();
    if (tab === 'console') renderConsole();
    if (tab === 'appsettings') {
      renderAppSettingsIfActive();
      // Пункт 19 плана: блок настроек мини-игр создаёт отложенный модуль игр.
      // Открыл «Настройки» — поднимаем группу, чтобы настройки были на месте.
      // Отказ группы не молчаливый (регрессия пункта 19, найдена аудитом 106):
      // раньше промис отвергался без обработчика — браузер считал это ошибкой
      // страницы, а блок мини-игр молча исчезал из настроек. Говорим причину,
      // если человек всё ещё в «Настройках», и оставляем повтор: загрузчик
      // держит состояние failed и берёт только незагруженный остаток группы.
      if (window.__wtLazy) {
        const loading = window.__wtLazy.load('games');
        if (wtGamesNoticeFor !== loading) {
          wtGamesNoticeFor = loading;
          loading.then(null, function () {
            if (!document.getElementById('tab-admin')?.classList.contains('active')) return;
            if (!document.getElementById('admin-sub-appsettings')?.classList.contains('active')) return;
            if (typeof showError === 'function') showError('Настройки игр не загрузились. Откройте раздел ещё раз');
          });
        }
      }
    }
    // Матрица разделов приветственного экрана (52-lobby-settings.js).
    if (tab === 'lobby' && typeof window.renderLobbySectionsAdmin === 'function') window.renderLobbySectionsAdmin();
    // Ссылки и QR-коды «Поделиться приложением» (54-share-app.js).
    if (tab === 'share' && typeof window.renderShareAppAdmin === 'function') window.renderShareAppAdmin();
    // Жалобы пользователей (features/bug-report-admin.js): модуль отложен до
    // открытия раздела (пункт 19 плана), поэтому сначала поднимаем группу и
    // только потом просим список — иначе вкладка осталась бы пустой до
    // повторного входа. Дальше модуль сам обновляет список, пока раздел открыт.
    if (tab === 'bugs') {
      const loading = window.__wtLazy ? window.__wtLazy.load('admin') : Promise.resolve();
      loading.then(function () {
        // Права проверяются ещё раз на момент готовности: роль могли снять.
        if (typeof canAdmin === 'function' && !canAdmin()) return wtDenyAdminAfterLoad();
        if (typeof window.renderBugAdmin === 'function') window.renderBugAdmin();
      }, function () {
        // Отказ группы не молчаливый: человек видит причину и может повторить.
        if (typeof showError === 'function') showError('Жалобы не загрузились. Откройте раздел ещё раз');
      });
    }
  }

  // Регистрация обработчика откладывается до конца загрузки документа:
  // переменные последующих модулей (например, core/15) к этому моменту
  // инициализированы, и восстановление сеанса не попадает в их TDZ.
  function wtRegisterSessionHandler() { wtSetSessionHandler(wtApplyAuthUser); }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wtRegisterSessionHandler, { once: true });
  } else {
    setTimeout(wtRegisterSessionHandler, 0);
  }
