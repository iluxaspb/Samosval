// Проверки Android-оболочки, которые можно сделать без телефона.
//
// 1) Режим оболочки включается ТОЛЬКО по флагу window.SAMOSVAL_SHELL='apk' и
//    именно он отключает service worker (иначе в APK работали бы два механизма
//    офлайна и конфликтовали).
// 2) Сборка канала обязана брать pwa.js из source/src/pwa.js: ручная копия
//    разъезжалась с источником (опыт ошибок, п. 2), из-за чего правка «дошла до
//    git, но не до сайта».
// 3) Публикация на свой сервер обязана класть служебные файлы, которых нет в
//    манифесте (service worker, build-manifest.json, страницы восстановления):
//    без них страница открывается, а офлайн и обновления не работают.
// 4) Мост сохранения файлов (PNG/CSV) не должен менять поведение сайта.
const assert = require('node:assert');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log('PASS', name);
};

check('pwa.js: режим оболочки по флагу, до регистрации service worker', () => {
  const src = read('working-test/source/src/pwa.js');
  const flag = src.indexOf("window.SAMOSVAL_SHELL === 'apk'");
  const register = src.indexOf("navigator.serviceWorker.register");
  assert.ok(flag > 0, 'нет проверки флага SAMOSVAL_SHELL');
  assert.ok(register > 0, 'нет регистрации service worker');
  assert.ok(flag < register, 'проверка флага должна идти раньше регистрации');
  assert.ok(/if \(shellMode\) \{ initShellMode\(\); return; \}/.test(src), 'режим оболочки не выходит из PWA-ветки');
  assert.ok(/function initShellMode\(\)/.test(src), 'нет initShellMode');
});

check('heartbeat существует только в APK bridge-ветке', () => {
  const src = read('working-test/source/src/pwa.js');
  const shellBranch = src.indexOf("if (shellMode) { initShellMode(); return; }");
  const init = src.indexOf('function initShellMode()');
  assert.ok(src.includes('bridge.heartbeat()'), 'APK shell mode не отправляет heartbeat через bridge');
  assert.ok(shellBranch >= 0 && init > shellBranch, 'нет раннего выхода в APK-only ветку');
  assert.ok(src.indexOf('bridge.heartbeat()') > init, 'heartbeat вызван вне APK-only ветки');
  assert.ok(!/localStorage\\.clear|sessionStorage\\.clear|indexedDB\\.deleteDatabase|caches\\.delete/.test(src.slice(init)),
    'APK shell mode очищает локальные данные');
});

check('heartbeat bridge ограничен текущим загруженным WebView; watchdog безопасен', () => {
  const bridge = read('android/app/src/main/java/pro/iluxa/samosvaltest/ShellBridge.kt');
  const activity = read('android/app/src/main/java/pro/iluxa/samosvaltest/MainActivity.kt');
  assert.ok(/fun heartbeat\(\)/.test(bridge), 'нет heartbeat в ShellBridge');
  assert.ok(/runOnUiThread/.test(bridge), 'callback bridge не переводится на UI thread');
  assert.ok(/web === \(ctx as\? MainActivity\)\?\.currentWebView\(\)/.test(bridge)
    && /source !== web/.test(activity), 'не проверяется identity WebView');
  assert.ok(/pageLoaded/.test(activity), 'heartbeat/watchdog не ограничены завершённой загрузкой');
  assert.ok(/WebViewRecoveryPolicy/.test(activity), 'watchdog обходит политику восстановления');
  assert.ok(/onPause\(\)/.test(activity) && /removeCallbacks/.test(activity), 'таймер watchdog не отменяется при pause');
  assert.ok(/onResume\(\)/.test(activity) && /postDelayed/.test(activity), 'watchdog не запускается при resume');
  assert.ok(/Config\.BASE \+ Config\.START_PATH/.test(activity), 'reload использует не фиксированный адрес');
  assert.ok(!/clearCache\(|clearHistory\(|clearFormData\(|deleteDatabase\(|clear\(\)/.test(activity), 'reload очищает данные WebView');
  assert.ok(!/loadUrl\(url|loadUrl\(.*heartbeat/.test(activity), 'bridge/watchdog допускает произвольную навигацию');
});

check('renderer crash восстанавливает только текущий WebView, без устаревших callback-ов', () => {
  const activity = read('android/app/src/main/java/pro/iluxa/samosvaltest/MainActivity.kt');
  assert.ok(/onRenderProcessGone/.test(activity), 'нет обработки падения renderer');
  assert.ok(/view !== web/.test(activity), 'renderer crash не ограничен текущим WebView');
  assert.ok(/filePathCallback\?\.onReceiveValue\(null\)/.test(activity), 'file chooser callback не отменяется');
  assert.ok(/removeView\(/.test(activity) && /\.destroy\(\)/.test(activity), 'старый WebView не удаляется и не уничтожается');
  assert.ok(/createWebView\(/.test(activity), 'нет безопасного создания нового WebView');
  assert.ok(/generation/.test(activity), 'callback-и не защищены поколением WebView');
  assert.ok(/WebViewRecoveryPolicy\.Decision/.test(activity), 'renderer crash не ограничен политикой восстановления');
  assert.ok(/Повторить запуск/.test(activity), 'нет кнопки ручного восстановления');
  assert.ok(/dead\.parent as\? android\.view\.ViewGroup/.test(activity), 'мертвый WebView не удаляется из родителя');
  assert.ok(/filePathCallback = null/.test(activity), 'callback отменяется, но ссылка на него остаётся');
  assert.ok(!/postDelayed\(.*recovery/i.test(activity), 'ручное восстановление запускает таймерный цикл');
});

check('ручное восстановление не оставляет web на уничтоженном WebView; onDestroy снимает watchdog', () => {
  const activity = read('android/app/src/main/java/pro/iluxa/samosvaltest/MainActivity.kt');
  // Дефект: после dead.destroy() поле web оставалось указывать на мёртвый
  // экземпляр, и onResume/onPause/mост/recoverManually трогали уничтоженный
  // WebView — Activity падала вместо экрана ручного восстановления.
  assert.ok(!/web\s*=\s*dead/.test(activity), 'web присваивается уничтоженному WebView');
  const recover = activity.slice(
    activity.indexOf('private fun recoverRenderer'),
    activity.indexOf('private fun showManualRecovery')
  );
  // К моменту решения о ручном восстановлении web уже обязан указывать на
  // свежий пустой экземпляр, а не на уничтоженный.
  const created = recover.indexOf('createWebView()');
  const assigned = recover.indexOf('web = replacement');
  const branch = recover.indexOf('Decision.SHOW_RECOVERY');
  assert.ok(created >= 0 && assigned > created, 'нет нового WebView для экрана ручного восстановления');
  assert.ok(branch > assigned, 'ветка ручного восстановления работает до создания нового WebView');
  const manualBranch = recover.slice(branch, recover.indexOf('lastAutomaticRecoveryMillis = SystemClock'));
  assert.ok(!/loadUrl/.test(manualBranch), 'ветка ручного восстановления сразу загружает URL');
  const manual = activity.slice(
    activity.indexOf('private fun recoverManually'),
    activity.indexOf('private val assetLoader')
  );
  assert.ok(/removeCallbacks\(watchdog\)/.test(manual), 'ручной повтор не снимает watchdog');
  assert.ok(/pageLoaded = false/.test(manual) && /lastHeartbeatMillis = null/.test(manual),
    'ручной повтор не сбрасывает состояние загрузки');
  assert.ok(/filePathCallback\?\.onReceiveValue\(null\)/.test(manual), 'ручной повтор не отменяет file chooser callback');
  assert.ok(/override fun onDestroy\(\)/.test(activity), 'нет onDestroy');
  const destroy = activity.slice(activity.indexOf('override fun onDestroy()'), activity.indexOf('override fun onDestroy()') + 600);
  assert.ok(/mainHandler\.removeCallbacks\(watchdog\)/.test(destroy), 'onDestroy не снимает watchdog');
  assert.ok(/filePathCallback\?\.onReceiveValue\(null\)/.test(destroy), 'onDestroy не отменяет file chooser callback');
});

check('каждый экземпляр WebView получает настройку JavaScript и мост SamosvalShell', () => {
  const activity = read('android/app/src/main/java/pro/iluxa/samosvaltest/MainActivity.kt');
  // Дефект, найденный на телефоне 07.12.2026: при разбиении onCreate на
  // configureWebView/bindWebView стартовый экземпляр создавался и
  // привязывался, но настройку не проходил. У него не было JavaScript и моста,
  // страница рисовала только статическую разметку, heartbeat не приходил, и
  // сторожевой таймер показывал «Приложение не отвечает» на живой программе.
  const onCreate = activity.slice(activity.indexOf('override fun onCreate'), activity.indexOf('internal fun currentWebView'));
  assert.ok(/configureWebView\(web\)/.test(onCreate),
    'стартовый WebView в onCreate не проходит configureWebView');
  // Настройка одна и та же для всех экземпляров: настройки и мост только в ней.
  assert.strictEqual((activity.match(/addJavascriptInterface/g) || []).length, 1,
    'мост SamosvalShell добавляется не в единственном месте настройки');
  const configure = activity.slice(activity.indexOf('private fun configureWebView'), activity.indexOf('private fun generationOf'));
  assert.ok(/javaScriptEnabled = true/.test(configure), 'настройка WebView не включает JavaScript');
  assert.ok(/addJavascriptInterface\(ShellBridge/.test(configure), 'настройка WebView не добавляет мост');
  // Ни одно создание WebView не должно обходить настройку.
  for (const match of activity.matchAll(/WebView\(this\)/g)) {
    const after = activity.slice(match.index, match.index + 700);
    assert.ok(/configureWebView\(|createWebView\(\)/.test(after),
      'найден WebView, созданный в обход configureWebView');
  }
});

check('страница не получает ложный признак жизни при загрузке', () => {
  const activity = read('android/app/src/main/java/pro/iluxa/samosvaltest/MainActivity.kt');
  // Дефект, найденный на телефоне 07.12.2026: onPageFinished сам ставил
  // отметку heartbeat. Комплект, собранный до появления heartbeat (и любая
  // страница без скриптов), через 30 секунд объявлялся зависшим — на живом
  // приложении появлялся экран «Приложение не отвечает».
  const finished = activity.slice(activity.indexOf('override fun onPageFinished'),
    activity.indexOf('override fun onRenderProcessGone'));
  assert.ok(!/lastHeartbeatMillis\s*=\s*SystemClock\.elapsedRealtime\(\)/.test(finished),
    'onPageFinished подставляет признак жизни вместо страницы');
  assert.ok(/lastHeartbeatMillis\s*=\s*null/.test(finished),
    'onPageFinished не сбрасывает прошлый признак жизни');
  // Отметку ставит только обработчик heartbeat от самой страницы.
  const onHeartbeat = activity.slice(activity.indexOf('internal fun onPageHeartbeat'),
    activity.indexOf('private fun scheduleWatchdog'));
  assert.ok(/lastHeartbeatMillis\s*=\s*SystemClock\.elapsedRealtime\(\)/.test(onHeartbeat),
    'обработчик heartbeat не обновляет признак жизни');
});

check('отладка WebView включается только в debug-сборке', () => {
  const activity = read('android/app/src/main/java/pro/iluxa/samosvaltest/MainActivity.kt');
  // Отладка нужна, чтобы ронять renderer через Chrome DevTools Protocol и
  // проверять настоящее восстановление. В тестовой и рабочей сборке она
  // обязана быть выключена: открытый порт отладки — доступ к данным приложения.
  const call = activity.indexOf('WebView.setWebContentsDebuggingEnabled(true)');
  assert.ok(call >= 0, 'нет включения отладки WebView для debug-сборки');
  const guard = activity.lastIndexOf('if (BuildConfig.DEBUG)', call);
  assert.ok(guard >= 0 && call - guard < 120, 'отладка WebView включается без проверки BuildConfig.DEBUG');
  assert.strictEqual((activity.match(/setWebContentsDebuggingEnabled/g) || []).length, 1,
    'отладка WebView включается в нескольких местах');
});

check('pwa.js канала собирается из source (ручная копия не разъезжается)', () => {
  const source = read('working-test/source/src/pwa.js');
  const built = read('working-test/src/pwa.js');
  const expected = source.replace(/(?:WORKING_)?TEST_PWA_/g, 'WORKING_TEST_PWA_');
  assert.strictEqual(built, expected, 'working-test/src/pwa.js не совпадает с source/src/pwa.js после подстановки префикса');
  assert.ok(built.includes('initShellMode'), 'в собранном pwa.js нет режима оболочки');
  assert.ok(built.includes('WORKING_TEST_PWA_STATUS'), 'в собранном pwa.js нет префикса WORKING_TEST_PWA_');
  assert.ok(!/type:'TEST_PWA_/.test(built), 'в собранном pwa.js остались сообщения без префикса канала');
});

check('сборщик канала сам синхронизирует pwa.js из источника', () => {
  const script = read('tools/build-working-test.py');
  assert.ok(/def sync_pwa\(\)/.test(script), 'в сборщике нет sync_pwa');
  assert.ok(/sync_pwa\(\)\n    spec=/.test(script), 'sync_pwa не вызывается до сборки');
});

check('сохранение файлов: мост есть, обычная ссылка осталась', () => {
  const png = read('working-test/source/core/08-png-export.js');
  assert.ok(/async function saveBlobFile\(blob, filename/.test(png), 'нет saveBlobFile');
  assert.ok(/window\.__saveBlobFile = saveBlobFile/.test(png), 'saveBlobFile не опубликован');
  assert.ok(/link\.download = filename/.test(png), 'пропало обычное скачивание в браузере');
  const csv = read('working-test/source/core/09-reports.js');
  assert.ok(/window\.__saveBlobFile\(csvBlob, csvName/.test(csv), 'CSV не использует мост');
  const paper = read('working-test/source/features/paper-viewer.js');
  assert.ok(/window\.__saveBlobFile\(blob,pngName/.test(paper), 'архивный PNG не использует мост');
});

// Мост сохранения обязан проверять, что файл действительно записан, и
// возвращать результат странице. Проверки статические: Robolectric в проекте
// нет, а saveFile работает с ContentResolver. Поведение самой страницы
// (чтение ответа, отказ, повтор, старая оболочка) — в tests/android/save-file.cjs.
check('сохранение в оболочке проверяет результат записи', () => {
  const bridge = read('android/app/src/main/java/pro/iluxa/samosvaltest/ShellBridge.kt');
  assert.ok(/openOutputStream\(target\)\s*\?:/.test(bridge),
    'null от openOutputStream не обработан: файл не записан, а ответ «ok»');
  assert.ok(/if \(bytes\.isEmpty\(\)\)/.test(bridge), 'пустой base64 сохраняется как файл 0 байт');
  assert.ok(/resolver\.delete\(target/.test(bridge), 'при отказе записи запись MediaStore остаётся сиротой');
  assert.ok(/put\("code"/.test(bridge), 'результат отказа не несёт машинный код причины');
  assert.ok(/hasLegacyStoragePermission/.test(bridge),
    'ветка API 26–28 пишет без права WRITE_EXTERNAL_STORAGE — сохранение всегда падает');
  // Само наличие проверки бесполезно, если право не объявлено и не запрошено:
  // на Android 8–9 оно не выдаётся автоматически.
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  assert.ok(/android\.permission\.WRITE_EXTERNAL_STORAGE"[^>]*android:maxSdkVersion="28"/.test(manifest)
    || /android:maxSdkVersion="28"[^>]*android\.permission\.WRITE_EXTERNAL_STORAGE"/.test(manifest),
    'WRITE_EXTERNAL_STORAGE не объявлен с maxSdkVersion=28: на Android 8–9 сохранение невозможно');
  const activity = read('android/app/src/main/java/pro/iluxa/samosvaltest/MainActivity.kt');
  assert.ok(/WRITE_EXTERNAL_STORAGE/.test(activity) && /requestPermissions\([\s\S]{0,200}REQ_STORAGE/.test(activity),
    'право на запись в общую папку не запрашивается у человека (Android 8–9)');
  assert.ok(/fun shareFile\(name: String, base64: String, mime: String\): String/.test(bridge),
    'shareFile не сообщает результат сохранения');
});

check('сеанс для фоновых уведомлений передаётся только при наличии моста', () => {
  const auth = read('working-test/source/core/05-authentication.js');
  assert.ok(/function wtSyncShellSession\(\)/.test(auth), 'нет wtSyncShellSession');
  assert.ok(/typeof shell\.setSession !== 'function'\) return;/.test(auth), 'мост не проверяется');
  const store = auth.indexOf('wtScheduleRefresh();\n    wtSyncShellSession();');
  assert.ok(store > 0, 'сеанс не передаётся после сохранения');
  const clear = auth.indexOf('wtSyncShellSession();\n  }');
  assert.ok(clear > 0, 'сеанс не очищается при выходе');
});

check('сеанс, продлённый службой уведомлений, возвращается странице', () => {
  const bridge = read('android/app/src/main/java/pro/iluxa/samosvaltest/ShellBridge.kt');
  assert.ok(/@JavascriptInterface\s+fun getSession\(\): String/.test(bridge), 'нет getSession в мосте');
  assert.ok(/ShellSession\.expiresAt\(ctx\)/.test(bridge), 'мост не отдаёт срок действия сеанса');
  const auth = read('working-test/source/core/05-authentication.js');
  assert.ok(/function wtAdoptShellSession\(\)/.test(auth), 'страница не принимает сеанс оболочки');
  assert.ok(/typeof shell\.getSession !== 'function'/.test(auth), 'getSession не проверяется');
  // 401 при продлении больше не проглатывается: сеанс чистится, виден вход.
  assert.ok(/if \(wtSessionExpired\(error\)\) \{ wtEndSession\(\); return ''; \}/.test(auth),
    '401 при продлении снова проглатывается');
});

check('публикация на сервер кладёт служебные файлы вне манифеста', () => {
  const script = read('tools/publish-test-app.py');
  for (const name of ['sw-working-test.js', 'working-test/build-manifest.json',
                      'update-working-test.html', 'queue-doctor.html']) {
    assert.ok(script.includes(name), `публикация не кладёт ${name}`);
  }
  assert.ok(/os\.replace\(tmp_link, current\)/.test(script), 'симлинк переключается не атомарно');
});

check('APK не подписывается отладочным ключом незаметно', () => {
  const script = read('tools/build-apk.sh');
  assert.ok(/CN=Samosval Test/.test(script), 'сборка не проверяет, что подпись наша');
  assert.ok(/НЕТ КЛЮЧА ПОДПИСИ/.test(script), 'сборка не падает без ключа');
});

check('служба уведомлений APK читает фактические поля ответа и не шумит', () => {
  const src = read('android/app/src/main/java/pro/iluxa/samosvaltest/NotifyService.kt');
  // Проверяем код, а не пояснения: в комментариях названия старых полей
  // упоминаются намеренно (объясняют причину дефекта).
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  // Ответ /api/v1/bugs/events отдаёт at (миллисекунды) и id. Прежнее чтение
  // created_at курсор не двигало: каждые 20 секунд приходили все 20 событий
  // (жалоба №82).
  assert.ok(!/created_at/.test(code), 'служба читает несуществующее created_at');
  assert.ok(/optLong\("at"/.test(code), 'время события не читается из поля at');
  // Ответ /api/v1/chat — camelCase; snake_case поля не существуют, из-за чего
  // свои сообщения считались чужими (жалоба №81).
  assert.ok(!/author_uid|author_name/.test(code), 'служба читает snake_case поля чата');
  assert.ok(/optString\("authorUid"/.test(code), 'автор сообщения не читается из authorUid');
  // JSON null не должен превращаться в строку «null» в тексте уведомления.
  assert.ok(/isNull\(/.test(code), 'null из JSON попадает в текст уведомления');
  // Служебный ход работы не будит телефон: уведомляют только важные виды.
  assert.ok(/BUG_NOTIFY_KINDS/.test(code), 'нет отбора видов событий жалоб');
  // Повторная публикация того же уведомления не звучит как новое.
  assert.ok(/setOnlyAlertOnce\(true\)/.test(code), 'нет setOnlyAlertOnce');
  // Курсор жалоб — «миллисекунды + номер»: строковый курсор оставлял повторы.
  // Имена ключей живут в чистой NotifyMarks (п.47), хранилище — в ShellSession.
  const session = read('android/app/src/main/java/pro/iluxa/samosvaltest/ShellSession.kt');
  const markNames = read('android/app/src/main/java/pro/iluxa/samosvaltest/NotifyMarks.kt');
  const sessionCode = (session + '\n' + markNames)
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.ok(/bug_since_ms/.test(sessionCode) && /bug_since_id/.test(sessionCode), 'курсор жалоб не хранит время и номер');
  assert.ok(!/K_BUG_SINCE\b/.test(sessionCode), 'старый строковый курсор жалоб остался');
});

check('служба уведомлений берёт паузу из чистой политики, а не из фиксированного такта', () => {
  const src = read('android/app/src/main/java/pro/iluxa/samosvaltest/NotifyService.kt');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  // JVM-тесты NotifyScheduleTest и NotifyScheduleBackoffTest в CI не гоняются.
  // Здесь проверяется только подключение: если служба снова начнёт спать
  // фиксированные 20 секунд, телефон в тишине вернётся к 180 опросам в час,
  // а в CI этого никто не увидит. Поведение самой политики (121 вместо 180,
  // потолок 30 с, задержка доставки; при сбое сети 40…120 с и возврат после
  // первого успеха) проверяют JVM-тесты в android/app/src/test/.
  assert.ok(/NotifySchedule\.afterTick\(tick, silentTicks, failures\)/.test(code),
    'служба не берёт паузу из NotifySchedule с учётом сбоев сети');
  assert.ok(/delay\(plan\.pauseMs\)/.test(code), 'пауза в цикле не из политики');
  assert.ok(/var silentTicks = 0/.test(code) && /silentTicks = plan\.silentTicks/.test(code),
    'накопленная тишина не переносится между тиками');
  // П.46: серия неудач обязана жить между тиками, иначе интервал при сбое
  // сети никогда не вырастет и каждый тик снова начнёт с базы.
  assert.ok(/var failures = 0/.test(code) && /failures = plan\.failures/.test(code),
    'счётчик неудач не переносится между тиками');
  assert.ok(!/TICK_MS/.test(code), 'остался фиксированный такт TICK_MS');
  // Порядок прежний: сначала чат, затем жалобы только у администратора.
  const chat = code.indexOf('val chat = checkChat(token, uid)');
  const bugs = code.indexOf('checkBugs(token, uid)', chat);
  assert.ok(chat > 0 && bugs > chat, 'жалобы опрашиваются раньше чата');
  assert.ok(/ShellSession\.isAdmin\(this\)\) bugs = checkBugs\(token, uid\)/.test(code),
    'жалобы опрашиваются не только у администратора');
  // П.46: отмена службы не должна становиться сетевым сбоем. Прежний
  // runCatching ловил CancellationException и считал отмену ошибкой запроса.
  assert.ok(!/runCatching/.test(code), 'отмена службы снова проглатывается через runCatching');
  const catchCancel = code.indexOf('catch (e: CancellationException)');
  const catchAny = code.indexOf('catch (e: Exception)', catchCancel);
  assert.ok(catchCancel > 0 && catchAny > catchCancel,
    'отмена службы не отличается от ошибки тика');
  assert.ok(/throw e/.test(code.slice(catchCancel, catchAny)),
    'отмена службы не пробрасывается дальше');
  // tick() обязан вернуть «нашлось ли событие» из чата и жалоб и исход по
  // сети: этим результатом кормится политика. Если вернуть always false или
  // заменить || на &&, пауза будет расти даже при живом чате, а CI молча
  // позеленеет.
  const tickAt = code.indexOf('private suspend fun tick()');
  const tickEnd = code.indexOf('private fun skipTick', tickAt);
  assert.ok(tickAt > 0 && tickEnd > tickAt, 'не найден разбор tick() в службе');
  const tickBody = code.slice(tickAt, tickEnd);
  // Возвратов в tick() два: без токена — событий нет, в конце — chat || bugs.
  // Берём последний из них по порядку исходника.
  const returns = [...tickBody.matchAll(/return\s+NotifySchedule\.Tick\(([^()]*)\)/g)];
  assert.ok(returns.length === 2, `в tick() ожидались два возврата Tick, найдено ${returns.length}`);
  assert.ok(/if \(token == null\) \{[\s\S]*?NotifySchedule\.Tick\(false, outcome\)/.test(tickBody),
    'ветка без токена сообщает событие');
  const args = returns[1][1].split(',').map(s => s.trim());
  const operandsOf = expr => expr.split('||').map(s => s.trim()).sort();
  const operands = operandsOf(args[0]);
  assert.deepStrictEqual(operands, ['bugs', 'chat'], 'tick() возвращает не chat || bugs');
  assert.strictEqual(args[1], 'outcome', 'второй аргумент тика — не исход по сети');
  // Отрицательные контроли в памяти: сломанные варианты не проходят контракт.
  for (const broken of ['false', 'chat', 'chat && bugs']) {
    assert.notDeepStrictEqual(operandsOf(broken), ['bugs', 'chat'],
      `сломанный tick (${broken}) прошёл проверку`);
  }
  // Отрицательный контроль в памяти на той же связке из исходника:
  // false только когда оба молчат, любое событие — true.
  const combine = new Function('chat', 'bugs', 'return ' + args[0] + ';');
  assert.strictEqual(combine(false, false), false, 'молчание даёт событие');
  assert.strictEqual(combine(true, false), true, 'событие чата потеряно');
  assert.strictEqual(combine(false, true), true, 'событие жалоб потеряно');
  assert.strictEqual(combine(true, true), true, 'оба события потеряны');
  // Исход по сети считается по счётчикам запросов тика: ноль запросов —
  // пропуск, все без ответа — сбой, остальное — успех. Без этого сбой сети
  // снова стал бы тишиной.
  assert.ok(/tickRequests = 0/.test(tickBody) && /tickFailures = 0/.test(tickBody),
    'счётчики запросов тика не обнуляются');
  // П.46 R1: каналы считаются отдельно от подготовки (продление токена).
  // Если продление ответило, а канал упал, «все запросы вместе» дают успех и
  // расписание не замечает полный отказ каналов.
  assert.ok(/tickChannelRequests = 0/.test(tickBody) && /tickChannelFailures = 0/.test(tickBody),
    'счётчики запросов каналов тика не обнуляются');
  const outcomeCall = /NotifySchedule\.outcome\(\s*tickChannelRequests,\s*tickChannelFailures,\s*tickRequests,\s*tickFailures\s*\)/;
  assert.ok(outcomeCall.test(tickBody),
    'исход тика не отделяет запросы каналов от подготовки');
  const skipAt = code.indexOf('private fun skipTick');
  const skipBody = code.slice(skipAt, code.indexOf('private suspend fun checkChat(', skipAt));
  assert.ok(/if \(!Prefs\.notificationsEnabled\(this\)\) return skipTick\(\)/.test(tickBody),
    'выключенные уведомления не считаются пропуском');
  assert.ok(/if \(!ShellSession\.hasSession\(this\)\) return skipTick\(\)/.test(tickBody),
    'отсутствие сеанса не считается пропуском');
  assert.ok(/NotifySchedule\.Outcome\.SKIP/.test(skipBody),
    'пропуск тика записывается как сетевой сбой');
  // Запрос учитывается всегда, а «нет ответа» — на обоих путях: код не 2xx
  // и исключение. Один забытый путь — и часть сбоев снова станет тишиной.
  const reqAt = code.indexOf('private fun request(');
  const reqBody = code.slice(reqAt, code.indexOf('private fun enc', reqAt));
  assert.ok(/tickRequests\+\+/.test(reqBody), 'запрос тика не учитывается как попытка');
  assert.strictEqual((reqBody.match(/tickFailures\+\+/g) || []).length, 2,
    'сбой запроса не учитывается на обоих путях (код не 2xx и исключение)');
  // Канальный запрос обязан попасть и в общий счётчик, и в отдельный: иначе
  // его отказ спрячется за успешной подготовкой.
  assert.ok(/if \(channel\) tickChannelRequests\+\+/.test(reqBody),
    'запрос канала не учитывается отдельно от подготовки');
  assert.strictEqual((reqBody.match(/if \(channel\) tickChannelFailures\+\+/g) || []).length, 2,
    'сбой канала не учитывается отдельно на обоих путях');
  assert.strictEqual((code.match(/getJson\(url, token, channel = true\)/g) || []).length, 2,
    'опрос каналов не помечен как канальный (нужны чат и жалобы)');
  // Отмена корутины не должна перехватываться внутри самого запроса: иначе
  // её проглотит ближайший catch (e: Exception) и остановка службы попадёт в
  // сбой сети, до внешней проверки дело не дойдёт.
  const cancelInReq = reqBody.indexOf('catch (e: CancellationException)');
  const anyInReq = reqBody.indexOf('catch (e: Exception)');
  assert.ok(cancelInReq > 0 && anyInReq > cancelInReq,
    'отмена внутри запроса перехватывается раньше проверки и считается сбоем сети');
  // Исход сбоя — только по фактически сделанным запросам. «Всегда FAIL» в
  // перехвате цикла объявляет сетевым сбоем и локальную ошибку без запросов,
  // и ошибку после успешного ответа: счётчик растёт, рабочий канал тормозит.
  const loopAt = code.indexOf('loop = scope.launch {');
  const loopEnd = code.indexOf('override fun onStartCommand', loopAt);
  assert.ok(loopAt > 0 && loopEnd > loopAt, 'не найден цикл службы');
  const loopBody = code.slice(loopAt, loopEnd);
  assert.ok(!/Outcome\.FAIL/.test(code), 'служба сама объявляет сбой, а не считает по запросам');
  assert.ok(outcomeCall.test(loopBody),
    'ошибка тика не классифицируется по фактически сделанным запросам каналов');
  // Отрицательные контроли в памяти: те же условия на подставных строках,
  // без правки настоящих файлов.
  const badLoop = 'catch (e: Exception) { NotifySchedule.Tick(false, NotifySchedule.Outcome.FAIL) }';
  assert.ok(/Outcome\.FAIL/.test(badLoop), 'отрицательный контроль цикла не сработал');
  const badReq = 'try { } catch (e: Exception) { null }';
  const badCancel = badReq.indexOf('catch (e: CancellationException)');
  assert.ok(!(badCancel > 0 && badReq.indexOf('catch (e: Exception)') > badCancel),
    'отрицательный контроль запроса не сработал');
  // Сломанная классификация «по всем запросам» не проходит контракт: при
  // успешной подготовке и упавшем канале она даёт OK (проверено в памяти).
  const oldCall = 'NotifySchedule.outcome(tickRequests, tickFailures)';
  assert.ok(!outcomeCall.test(oldCall), 'отрицательный контроль каналов не сработал');
  const oldReq = 'getJson(url, token)';
  assert.ok(!/getJson\(url, token, channel = true\)/.test(oldReq),
    'отрицательный контроль канального запроса не сработал');
  // Политика обязана оставаться чистой: без android.* её можно гонять в JVM.
  const policy = read('android/app/src/main/java/pro/iluxa/samosvaltest/NotifySchedule.kt');
  assert.ok(!/^import android\./m.test(policy) && !/^import androidx\./m.test(policy),
    'политика расписания зависит от android.*');
  // Числа сбоя названы в политике, а не подбираются в службе.
  assert.ok(/FAIL_STEP_MS = 20_000L/.test(policy) && /FAIL_MAX_MS = 120_000L/.test(policy),
    'шаг или потолок интервала при сбое сети не названы числом');
  assert.ok(/failures >= requests -> Outcome\.FAIL/.test(policy),
    'все упавшие запросы не считаются сбоем');
  assert.ok(/requests <= 0 -> Outcome\.SKIP/.test(policy),
    'тик без запросов не считается пропуском');
  // R1: при опросе каналов решает их исход, а не сумма с подготовкой.
  const channelRule = /channelRequests > 0 ->\s*if \(channelFailures >= channelRequests\) Outcome\.FAIL else Outcome\.OK/;
  assert.ok(channelRule.test(policy),
    'политика не решает исход по каналам отдельно от подготовки');
  assert.ok(!channelRule.test(
    'channelRequests > 0 ->\n            if (channelFailures >= requests) Outcome.FAIL else Outcome.OK'),
    'отрицательный контроль классификации каналов не сработал');
});

check('отметки уведомлений у каждого пользователя свои, первый опрос — по успешному чтению', () => {
  const strip = src => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const session = strip(read('android/app/src/main/java/pro/iluxa/samosvaltest/ShellSession.kt'));
  const marks = strip(read('android/app/src/main/java/pro/iluxa/samosvaltest/NotifyMarks.kt'));
  const service = strip(read('android/app/src/main/java/pro/iluxa/samosvaltest/NotifyService.kt'));

  // 1) Ключ отметки строится из uid. Пустой uid ключа не имеет: отметку не к
  // кому привязать, и общий ключ снова смешал бы людей.
  assert.ok(/fun key\(base: String, uid: String\): String = if \(uid\.isEmpty\(\)\) "" else "\$base:\$uid"/.test(marks),
    'ключ отметки не привязан к uid');
  for (const fn of ['chatAfterKey', 'bugSinceMsKey', 'bugSinceIdKey', 'chatReadyKey', 'bugsReadyKey']) {
    assert.ok(new RegExp(`fun ${fn}\\(uid: String\\): String`).test(marks),
      `нет ключа ${fn} по uid`);
  }
  assert.ok(/fun keys\(uid: String\): List<String>/.test(marks), 'нет списка ключей пользователя');

  // 2) Хранилище принимает uid в каждом обращении к отметкам и не пишет
  // прежние общие ключи.
  for (const sig of [
    'fun chatAfter(ctx: Context, uid: String): String',
    'fun setChatAfter(ctx: Context, uid: String, id: String)',
    'fun chatReady(ctx: Context, uid: String): Boolean',
    'fun markChatReady(ctx: Context, uid: String)',
    'fun bugSinceMs(ctx: Context, uid: String): Long',
    'fun bugSinceId(ctx: Context, uid: String): Long',
    'fun setBugCursor(ctx: Context, uid: String, atMs: Long, eventId: Long)',
    'fun bugsReady(ctx: Context, uid: String): Boolean',
    'fun markBugsReady(ctx: Context, uid: String)',
  ]) assert.ok(session.includes(sig), `обращение к отметкам без uid: ${sig}`);
  assert.ok(!/K_CHAT_AFTER|K_BUG_SINCE_MS|K_BUG_SINCE_ID/.test(session),
    'в хранилище снова общие ключи отметок без uid');

  // 3) Выход из сессии: токены и профиль убираются, отметки по uid не трогаются
  // (без сеанса они не читаются, а удаление теряло бы доставку вернувшемуся).
  const clearBody = session.slice(session.indexOf('fun clear('), session.indexOf('fun access('));
  assert.ok(/remove\(K_ACCESS\)/.test(clearBody) && /remove\(K_UID\)/.test(clearBody),
    'выход не убирает сеанс и профиль');
  assert.ok(!/NotifyMarks\./.test(clearBody), 'выход лезет в отметки по uid');

  // 4) Служба фиксирует пользователя ДО запроса и сверяет ответ с ним.
  assert.ok(/val uid = ShellSession\.uid\(this\)/.test(service),
    'служба не знает, от чьего имени опрашивает');
  assert.ok(/if \(uid\.isEmpty\(\)\) return skipTick\(\)/.test(service),
    'опрос без пользователя не пропускается');
  assert.ok(/checkChat\(token, uid\)/.test(service) && /checkBugs\(token, uid\)/.test(service),
    'опрос канала не передаёт uid');
  assert.strictEqual((service.match(/NotifyMarks\.owned\(uid, ShellSession\.uid\(this\)\)/g) || []).length, 2,
    'ответ не сверяется с тем, кто начал опрос, в обеих лентах');
  assert.ok(/val known = NotifyMarks\.Chat\(/.test(service) && /val known = NotifyMarks\.Bugs\(/.test(service),
    'служба не читает отметку и признак первого чтения');
  assert.ok(/NotifyMarks\.chatPlan\(known, ids, foreign\)/.test(service)
    && /NotifyMarks\.bugsPlan\(known, list\)/.test(service),
    'план ответа считается не в чистой NotifyMarks');
  assert.ok(/if \(!known\.ready\) ShellSession\.markChatReady\(this, uid\)/.test(service)
    && /if \(!known\.ready\) ShellSession\.markBugsReady\(this, uid\)/.test(service),
    'успешное чтение не ставит признак «уже было»');
  assert.ok(/ShellSession\.setChatAfter\(this, uid, plan\.after\)/.test(service),
    'отметка чата сохраняется без uid');
  assert.ok(/ShellSession\.setBugCursor\(this, uid, plan\.ms, plan\.id\)/.test(service),
    'отметка жалоб сохраняется без uid');

  // 5) Первый опрос определяется признаком успешного чтения, а не пустой
  // отметкой: пустой первый ответ иначе снова съедал бы следующее сообщение.
  assert.ok(/notify = known\.ready && foreign > 0/.test(marks),
    'чат: уведомление решается не по признаку успешного чтения');
  assert.ok(/notify = known\.ready && count > 0/.test(marks),
    'жалобы: уведомление решается не по признаку успешного чтения');
  assert.ok(!/after\.isEmpty\(\)/.test(service),
    'служба снова считает первый опрос по пустой отметке чата');
  assert.ok(!/sinceMs <= 0L/.test(service),
    'служба снова считает первый опрос по нулевой отметке жалоб');

  // 6) Логика чистая: JVM-тест гоняет её без Android.
  assert.ok(!/^import android\./m.test(marks) && !/^import androidx\./m.test(marks),
    'NotifyMarks зависит от android.*');

  // Отрицательные контроли в памяти: прежние условия не проходят проверки.
  const oldChatFirst = 'if (after.isEmpty()) return count > 0';
  assert.ok(/after\.isEmpty\(\)/.test(oldChatFirst), 'отрицательный контроль пустой отметки не сработал');
  const oldNoOwner = 'val chat = checkChat(token); val me = ShellSession.uid(this)';
  assert.ok(!/NotifyMarks\.owned\(uid, ShellSession\.uid\(this\)\)/.test(oldNoOwner),
    'отрицательный контроль владельца ответа не сработал');
  const oldKey = 'fun chatAfter(ctx: Context): String';
  assert.ok(!/fun chatAfter\(ctx: Context, uid: String\): String/.test(oldKey),
    'отрицательный контроль ключа без uid не сработал');
});

check('нажатие на уведомление ведёт туда, о чём оно (чат и жалоба)', () => {
  const activity = read('android/app/src/main/java/pro/iluxa/samosvaltest/MainActivity.kt');
  const notify = read('android/app/src/main/java/pro/iluxa/samosvaltest/NotifyService.kt');
  const chat = read('working-test/source/features/chat.js');
  const admin = read('working-test/source/features/bug-report-admin.js');
  // Оболочка обязана звать функции, которые в странице действительно есть:
  // раньше имена window.openChatWindow / window.openBugReport нигде не были
  // определены, и уведомление открывало приложение на прежнем экране
  // (замечание владельца 06.12.2026).
  assert.ok(/window\.openChatWindow/.test(activity), 'оболочка не открывает чат по уведомлению');
  assert.ok(/window\.openBugReport/.test(activity), 'оболочка не открывает карточку жалобы');
  assert.ok(/putExtra\("reportId"/.test(activity) || /getStringExtra\("reportId"\)/.test(activity),
    'оболочка не передаёт id жалобы из уведомления');
  assert.ok(/root\.openChatWindow\s*=/.test(chat), 'страница не определяет window.openChatWindow');
  assert.ok(/root\.openBugReport\s*=/.test(admin), 'страница не определяет window.openBugReport');
  // Номер жалобы берётся из события, иначе карточка не откроется.
  assert.ok(/textOf\(e, "reportId"\)/.test(notify), 'уведомление жалобы не несёт reportId');
});

check('обновление APK: адрес из version.json склеивается с сервером', () => {
  const updater = read('android/app/src/main/java/pro/iluxa/samosvaltest/ApkUpdater.kt');
  // Корневая причина 1.17.90: в version.json адрес файла относительный
  // («/apk/…»), а URL("/apk/…") падает с MalformedURLException. Ошибка уходила
  // в журнал, страница ничего не показывала — обновление «не приходило».
  assert.ok(/fun resolveUrl\(raw: String, base: String = Config\.BASE\)/.test(updater),
    'нет склейки относительного адреса обновления с адресом сервера');
  assert.ok(/val url = resolveUrl\(apk\.optString\("url", ""\)\)/.test(updater),
    'проверка обновления берёт адрес без склейки');
  assert.ok(!/download\(apk\.optString\("url"/.test(updater),
    'в загрузку уходит относительный адрес');
});

check('раздел «Приложение» видит состояние проверки и ошибку', () => {
  const updater = read('android/app/src/main/java/pro/iluxa/samosvaltest/ApkUpdater.kt');
  const bridge = read('android/app/src/main/java/pro/iluxa/samosvaltest/ShellBridge.kt');
  const prefs = read('android/app/src/main/java/pro/iluxa/samosvaltest/Prefs.kt');
  const pwa = read('working-test/source/src/pwa.js');
  // Состояние проверки хранится целиком: установлено, последнее на сервере,
  // скачано, ошибка. Иначе раздел показывает «ничего не происходит».
  assert.ok(/fun snapshot\(ctx: Context\): JSONObject/.test(updater), 'нет snapshot состояния обновления');
  assert.ok(/put\("installed"/.test(updater), 'snapshot не сообщает установленную версию');
  assert.ok(/put\("latest"/.test(updater), 'snapshot не сообщает последнюю версию с сервера');
  assert.ok(/put\("ready"/.test(updater), 'snapshot не сообщает о скачанном обновлении');
  assert.ok(/STATE_ERROR/.test(updater), 'нет состояния ошибки');
  assert.ok(/fun beginCheck\(ctx: Context\)/.test(updater), 'нет мгновенной пометки «проверяю»');
  assert.ok(/fun apkState\(/.test(prefs) && /fun setApkState\(/.test(prefs), 'состояние проверки не хранится');
  assert.ok(/fun appUpdateStatus\(\): String/.test(bridge), 'мост не отдаёт состояние обновления');
  assert.ok(/put\("apk", apk\)/.test(bridge), 'info() не отдаёт состояние обновления');
  // Страница обязана показать и последнюю версию, и ошибку, и отключить
  // установку, когда ставить нечего.
  assert.ok(/apk-shell-latest/.test(pwa), 'в разделе нет строки последней версии');
  assert.ok(/Не удалось проверить/.test(pwa), 'ошибка проверки не показывается');
  assert.ok(/appBtn\.disabled = play \|\| !ready/.test(pwa), 'кнопка установки не зависит от скачанного файла');
  assert.ok(/Последняя версия: /.test(pwa), 'не показывается последняя версия с сервера');
});

check('установка обновления: разрешение на установку из этого источника', () => {
  const updater = read('android/app/src/main/java/pro/iluxa/samosvaltest/ApkUpdater.kt');
  // Android 8+: без разрешения «Установка неизвестных приложений» системный
  // экран установки не откроется. Приложение обязано сказать это словами и
  // открыть нужный экран настроек, а не молчать.
  assert.ok(/fun canInstall\(ctx: Context\): Boolean/.test(updater), 'нет проверки разрешения на установку');
  assert.ok(/canRequestPackageInstalls\(\)/.test(updater), 'не проверяется canRequestPackageInstalls');
  assert.ok(/ACTION_MANAGE_UNKNOWN_APP_SOURCES/.test(updater), 'не открывается экран разрешения установки');
  assert.ok(/Разрешите установку приложений/.test(updater), 'нет понятного текста про разрешение');
  assert.ok(/fun install\(ctx: Context\): JSONObject/.test(updater), 'установка не возвращает состояние');
});

check('уведомление о новой версии ведёт к обновлению', () => {
  const updater = read('android/app/src/main/java/pro/iluxa/samosvaltest/ApkUpdater.kt');
  const activity = read('android/app/src/main/java/pro/iluxa/samosvaltest/MainActivity.kt');
  const pwa = read('working-test/source/src/pwa.js');
  // Решение владельца 06.12.2026: «Доступна новая версия такая-то, нажмите для
  // обновления» — прямо в уведомлении, а нажатие ведёт к установке.
  assert.ok(/setContentTitle\("Доступна новая версия \$version"\)/.test(updater),
    'в уведомлении нет заголовка «Доступна новая версия»');
  assert.ok(/Нажмите, чтобы обновить приложение/.test(updater),
    'в уведомлении нет приглашения нажать для обновления');
  assert.ok(/putExtra\("route", "update"\)/.test(updater),
    'нажатие на уведомление не передаёт маршрут обновления');
  assert.ok(/"update" -> openAppUpdate\(\)/.test(activity),
    'оболочка не обрабатывает маршрут обновления');
  assert.ok(/fun openAppUpdate\(\)/.test(activity),
    'нет перехода к обновлению из уведомления');
  assert.ok(/ACTION_MANAGE_UNKNOWN_APP_SOURCES/.test(activity),
    'оболочка не открывает экран разрешения установки');
  // Функция, которую зовёт оболочка, обязана существовать в странице.
  assert.ok(/window\.openAppUpdate = function/.test(pwa),
    'страница не определяет window.openAppUpdate');
});

check('публикация APK отдаёт полный адрес файла', () => {
  const publish = read('tools/publish-test-app.py');
  // Даже уже установленные старые версии должны суметь скачать обновление:
  // они берут адрес из version.json как есть, а относительный адрес ломался.
  assert.ok(/PUBLIC_BASE/.test(publish), 'нет публичного адреса канала');
  // Проверяем не текст функции, а её результат: адрес в version.json обязан
  // быть полным. Раньше здесь искали строку «{PUBLIC_BASE}/apk/», и любая
  // правка построения адреса (например, вынос базы в параметр) роняла проверку,
  // хотя адрес оставался полным (выпуск 1.17.97, 07.12.2026).
  const env = {...process.env};
  delete env.SAMOSVAL_TEST_BASE;
  const script = [
    'import importlib.util',
    'spec = importlib.util.spec_from_file_location("pub", ' + JSON.stringify(path.join(root, 'tools', 'publish-test-app.py')) + ')',
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'print(mod.decide_apk(None, {"code": 9, "file": "samosval-test-9.apk", "sha256": "aa"})["url"])',
  ].join('\n');
  const url = execFileSync('python3', ['-c', script], {cwd: root, encoding: 'utf8', env}).trim();
  assert.ok(/^https:\/\/[^/]+\/apk\/samosval-test-9\.apk$/.test(url),
    'в version.json уходит относительный адрес APK: ' + url);
});

check('оболочка просит право на вибрацию: иначе WebView глотает navigator.vibrate()', () => {
  // Жалоба №99 (09.12.2026): на «Линии» при удержании кнопок пропала длинная
  // вибрация. Код удержания (core/17-trip-actions.js) вибрирует через
  // navigator.vibrate, но Android WebView без android.permission.VIBRATE
  // возвращает true и молчит. В Chrome (PWA) право есть — потому там работало.
  const main = read('android/app/src/main/AndroidManifest.xml');
  assert.ok(/<uses-permission\s+android:name="android\.permission\.VIBRATE"\s*\/>/.test(main),
    'в основном манифесте нет android.permission.VIBRATE: вибрация в APK не работает');
  // Сборка Play не должна вырезать это право: вибрация — не самообновление.
  const play = read('android/app/src/play/AndroidManifest.xml');
  assert.ok(!/android\.permission\.VIBRATE[\s\S]{0,120}tools:node="remove"/.test(play),
    'сборка Play вырезает право на вибрацию');
});

check('сборка для Google Play: без самообновления и без права ставить APK', () => {
  const gradle = read('android/app/build.gradle.kts');
  const playManifest = read('android/app/src/play/AndroidManifest.xml');
  const updater = read('android/app/src/main/java/pro/iluxa/samosvaltest/ApkUpdater.kt');
  const bridge = read('android/app/src/main/java/pro/iluxa/samosvaltest/ShellBridge.kt');
  const pwa = read('working-test/source/src/pwa.js');
  const aab = read('tools/build-play-aab.sh');

  // Правило Play «Device and network abuse»: приложение из магазина не может
  // обновлять само себя иначе как через Play (решение владельца 06.12.2026).
  assert.ok(/create\("play"\)/.test(gradle), 'нет flavor play для магазина');
  assert.ok(/applicationId = "pro\.iluxa\.samosval"/.test(gradle), 'у сборки Play свой applicationId');
  assert.ok(/buildConfigField\("boolean", "PLAY_BUILD", "true"\)/.test(gradle), 'сборка Play не помечена PLAY_BUILD');
  assert.ok(/targetSdk = 36/.test(gradle), 'targetSdk не 36: Play не примет сборку с 31.08.2026');
  assert.ok(/compileSdk = 36/.test(gradle), 'compileSdk не 36');
  // Тестовая сборка — targetSdk 34. С 35 Android включает edge-to-edge
  // принудительно, и окно рисуется под шторкой и нижней панелью: приложение
  // «вылезает» за них (замечание владельца 06.12.2026). В Play тестовую
  // сборку не отдаём, поэтому требование магазина к ней не относится.
  const directBlock = gradle.slice(gradle.indexOf('create("direct")'), gradle.indexOf('create("play")'));
  assert.ok(/targetSdk = 34/.test(directBlock), 'у тестовой сборки targetSdk не 34: приложение уедет под шторку');
  // Право на установку APK убирается именно в сборке магазина.
  assert.ok(/tools:node="remove"/.test(playManifest), 'в манифесте Play не убрано право установки APK');
  assert.ok(/REQUEST_INSTALL_PACKAGES/.test(playManifest), 'манифест Play не упоминает REQUEST_INSTALL_PACKAGES');
  // И код не пытается обновлять себя в сборке магазина.
  assert.ok(/if \(BuildConfig\.PLAY_BUILD\) return snapshot\(ctx\)/.test(updater), 'проверка обновления не выключена в сборке Play');
  assert.ok(/STATE_PLAY/.test(updater), 'сборка Play не сообщает странице, что обновления приносит магазин');
  assert.ok(/if \(BuildConfig\.PLAY_BUILD\) return snapshot\(ctx\)/.test(updater), 'install не выключен в сборке Play');
  assert.ok(/put\("play", BuildConfig\.PLAY_BUILD\)/.test(bridge), 'страница не узнаёт, что это сборка из Play');
  assert.ok(/info\.play === true/.test(pwa), 'страница не скрывает кнопку обновления в сборке Play');
  // Отдельный инструмент сборки AAB: Play принимает только .aab.
  assert.ok(/bundlePlayRelease/.test(aab), 'build-play-aab.sh не собирает bundlePlayRelease');
  assert.ok(/REQUEST_INSTALL_PACKAGES/.test(aab), 'build-play-aab.sh не проверяет отсутствие права установки APK');
  assert.ok(/jarsigner/.test(aab), 'build-play-aab.sh не проверяет подпись');
});

// Последняя проверка: при падении check() обрывает прогон, поэтому новая
// проверка ставится в конец — тогда все прежние 25 выполняются и видно, что
// сломан именно новый случай, а не соседние.
check('неизвестный размер записанного файла — отказ, а не «ok»', () => {
  const bridge = read('android/app/src/main/java/pro/iluxa/samosvaltest/ShellBridge.kt');
  // Размер читается после записи через runCatching{...}.getOrNull(): null
  // получается и когда openFileDescriptor вернул null, и когда он бросил
  // исключение. Оба случая значат «запись не подтверждена», поэтому успех
  // допустим только при известном и совпавшем размере.
  assert.ok(/getOrNull\(\)/.test(bridge), 'размер читается через runCatching/getOrNull');
  assert.ok(
    /size == null \|\| size != bytes\.size\.toLong\(\)/.test(bridge)
    || /if \(size == null\)[\s\S]{0,200}errorJson\("io"/.test(bridge),
    'null или ошибка чтения размера ведёт к ok:true: файл мог не записаться');
});

// Пункт 7 плана (аудит 106): комплект оболочки переключается только после
// полной сборки и проверки SHA каждого файла. Gradle в CI не запускается,
// поэтому здесь закреплено статически, что решения вынесены в чистый
// BundlePlan (его гоняют JVM-тесты BundlePlanTest) и что обрыв загрузки,
// неполный манифест или чужая сборка не могут переключить комплект.
check('комплект: переключение только после проверки полноты', () => {
  const manager = read('android/app/src/main/java/pro/iluxa/samosvaltest/BundleManager.kt');
  const plan = read('android/app/src/main/java/pro/iluxa/samosvaltest/BundlePlan.kt');
  assert.ok(/BundlePlan\.apply\(/.test(manager), 'BundleManager собирает комплект мимо BundlePlan.apply');
  const verifyAt = plan.indexOf('fun verify(');
  const commitAt = plan.indexOf('fun commit(');
  const applyAt = plan.indexOf('fun apply(');
  assert.ok(verifyAt > 0 && commitAt > 0 && applyAt > 0, 'в BundlePlan нет plan/verify/commit');
  const applyBody = plan.slice(applyAt);
  assert.ok(applyBody.indexOf('verify(') > 0 && applyBody.indexOf('verify(') < applyBody.indexOf('commit('),
    'полнота комплекта проверяется не до переключения указателя');
  assert.ok(/REQUIRED_ENTRY\s*=\s*"index-working-test\.html"/.test(plan),
    'нет обязательного входного файла комплекта');
});

check('комплект: обрыв загрузки и неполный манифест — отказ', () => {
  const manager = read('android/app/src/main/java/pro/iluxa/samosvaltest/BundleManager.kt');
  const plan = read('android/app/src/main/java/pro/iluxa/samosvaltest/BundlePlan.kt');
  assert.ok(/invokeAll\(/.test(plan) && /\.get\(\)/.test(plan),
    'результат фоновых задач не читается: исключение загрузки потеряется');
  assert.ok(/Rejected\(/.test(plan) && /без SHA-256/.test(plan),
    'манифест без sha256 принимается как полный');
  assert.ok(!/if \(rel\.isEmpty\(\) \|\| want\.isEmpty\(\)\) continue/.test(manager),
    'запись манифеста без url/sha молча пропускается');
});

check('комплект: номер сборки манифеста сверяется с сервером', () => {
  const manager = read('android/app/src/main/java/pro/iluxa/samosvaltest/BundleManager.kt');
  const plan = read('android/app/src/main/java/pro/iluxa/samosvaltest/BundlePlan.kt');
  assert.ok(/optString\("version"\)/.test(manager), 'номер сборки манифеста не читается');
  assert.ok(/fun buildMismatch\(/.test(plan), 'нет сверки сборки манифеста с version.json');
});

check('комплект: указатель пишется атомарно, через временный файл', () => {
  const manager = read('android/app/src/main/java/pro/iluxa/samosvaltest/BundleManager.kt');
  const plan = read('android/app/src/main/java/pro/iluxa/samosvaltest/BundlePlan.kt');
  assert.ok(/fun writePointer\(/.test(plan) && /renameTo\(/.test(plan),
    'указатель пишется без временного файла и rename');
  assert.ok(!/pointerFile\(ctx\)\.writeText|pointer\.writeText\(/.test(manager),
    'указатель перезаписывается напрямую (writeText) — обрыв оставит пустой файл');
});

// Кэш активной сборки: после успешного обновления живой процесс обязан видеть
// новый комплект, а неудачная первичная установка не должна запоминаться как
// установленная сборка (иначе currentBuild возвращает несуществующий каталог).
check('комплект: активная сборка в кэше только после успеха', () => {
  const manager = read('android/app/src/main/java/pro/iluxa/samosvaltest/BundleManager.kt');
  const plan = read('android/app/src/main/java/pro/iluxa/samosvaltest/BundlePlan.kt');
  assert.ok(/BundlePlan\.ActiveCache/.test(manager), 'менеджер держит свой nullable-кэш вместо ActiveCache');
  assert.ok(/cache = activeCache/.test(manager), 'успешное обновление не обновляет кэш активной сборки');
  assert.ok(/BundlePlan\.resolveActive\(/.test(manager), 'первичная установка не идёт через resolveActive');
  assert.ok(/Install\.Failed -> Active\.None/.test(plan), 'сбой установки объявляется активной сборкой');
});

// Маркер полноты обязан не только писаться, но и читаться: иначе комплект,
// оставленный неполным прежней версией, навсегда остаётся «актуальным»
// (remote == current) и офлайн показывает пустой экран.
check('комплект: маркер полноты читается при выборе активного', () => {
  const manager = read('android/app/src/main/java/pro/iluxa/samosvaltest/BundleManager.kt');
  const plan = read('android/app/src/main/java/pro/iluxa/samosvaltest/BundlePlan.kt');
  assert.ok(/fun trust\(/.test(plan) && /markerName\(build\)\)\.isFile/.test(plan),
    'маркер полноты не проверяется при выборе комплекта');
  assert.ok(/fun currentDecision\(/.test(plan), 'нет решения по уже активному комплекту');
  assert.ok(/BundlePlan\.currentDecision\(/.test(manager), 'checkAndUpdate не сверяет активный комплект');
  assert.ok(/BundlePlan\.verify\(currentDirNow, assets/.test(manager),
    'старый комплект принимается без сверки с манифестом');
  assert.ok(/is BundlePlan\.Current\.Adopted/.test(manager) && /BundlePlan\.mark\(/.test(manager),
    'полный старый комплект не принимается и не помечается');
  // Быстрый UpToDate допустим только для комплекта, собранного этой версией.
  assert.ok(/currentTrust\.marked\) \{[\s\S]{0,200}Result\.UpToDate/.test(manager),
    'UpToDate выдаётся комплекту без маркера — неполный останется активным');
});

// Пересборка той же сборки не должна оставлять телефон без комплекта: старый
// каталог сохраняется до полного успеха, а любой отказ возвращает его на место.
check('комплект: неудачная пересборка возвращает прежний каталог', () => {
  const plan = read('android/app/src/main/java/pro/iluxa/samosvaltest/BundlePlan.kt');
  const commit = plan.slice(plan.indexOf('fun commit('), plan.indexOf('fun runParallel('));
  assert.ok(commit.length > 0, 'не найден commit в BundlePlan');
  assert.ok(/\.old/.test(commit) && /renameTo\(backup\)/.test(commit),
    'прежний каталог не сохраняется перед заменой');
  assert.ok(/fun rollback\(/.test(commit), 'нет общего отката при отказе пересборки');
  assert.ok(/backup\.deleteRecursively\(\)[\s\S]{0,40}return null/.test(commit),
    'резервная копия удаляется раньше полного успеха');
  assert.ok(!/target\.deleteRecursively\(\)\s*\n\s*if \(!tmp\.renameTo/.test(commit),
    'каталог удаляется до переименования нового комплекта');
});

// Пункт 20 плана (аудит 106): файлы переиспользуются по SHA-256 независимо от
// относительного пути (адрес сборки меняется каждый раз), скачанные байты
// считаются отдельно от взятых с телефона, а испорченная копия заменяется
// скачиванием, а не роняет всё обновление. Gradle в CI не запускается, поэтому
// правила закреплены здесь статически; поведение проверяют JVM-тесты.
check('комплект: повторное использование по SHA и байты сети', () => {
  const manager = read('android/app/src/main/java/pro/iluxa/samosvaltest/BundleManager.kt');
  const plan = read('android/app/src/main/java/pro/iluxa/samosvaltest/BundlePlan.kt');
  assert.ok(/const val INDEX_NAME = "files\.index"/.test(plan),
    'нет служебного индекса files.index для поиска кандидатов по SHA');
  assert.ok(/fun plan\(\s*assets: List<Asset>,\s*reuseRoots: List<File>/.test(plan),
    'план не принимает список комплектов-кандидатов');
  assert.ok(!/File\((previous|it), rel\)/.test(plan),
    'кандидат по-прежнему ищется только по тому же относительному пути');
  assert.ok(/fun writeIndex\(/.test(plan) && /BundlePlan\.writeIndex\(dir, assets\)/.test(manager),
    'индекс комплекта не пишется из уже проверенного манифеста в postWrite');
  assert.ok(/fun readIndex\(/.test(plan) && /readIndex\(root\)/.test(plan),
    'индекс не читается при поиске кандидатов');
  assert.ok(/fun invalidateIndex\(/.test(plan),
    'нет сброса индекса/кандидата, который соврал по SHA');
  const applyAt = plan.indexOf('fun apply(');
  const applyBody = plan.slice(applyAt);
  assert.ok(
    /copyTo\(out[\s\S]{0,900}?invalidateIndex\([\s\S]{0,600}?fetch\(job, out\)/.test(applyBody),
    'копия с неверной суммой не заменяется скачиванием этого файла');
  assert.ok(/class ByteCounter/.test(plan) && /val downloadedBytes: Long/.test(plan) && /val reusedBytes: Long/.test(plan),
    'скачанные и взятые с телефона байты считаются одной кучей или не считаются');
  assert.ok(/class Updated\([\s\S]{0,300}?downloadedBytes: Long[\s\S]{0,200}?reusedBytes: Long/.test(manager),
    'Result.Updated не несёт байты сети и байты с телефона');
  assert.ok(/тело HTTP-ответов \$\{bytes\.downloadedBytes\} Б/.test(manager) &&
    /взято с телефона \$\{bytes\.reusedBytes\} Б/.test(manager),
    'лог обновления не называет байты тела ответа и локальные байты явно');
  assert.ok(!/(?:сеть|сети|по сети|network|трафик) \$\{bytes\.downloadedBytes\}/i.test(manager),
    'счётчик тела ответа ошибочно подписан как полный сетевой трафик');
  assert.ok(/CountingStream\(conn\.inputStream\)/.test(manager) && /networkBytes = raw\.count/.test(manager),
    'байты сети не считаются по фактически прочитанному из сокета');
  assert.ok(/reuseRoots\(ctx, current\)/.test(manager),
    'менеджер не передаёт список сохранённых комплектов для повторного использования');
});

// Пункт 8: номер оболочки APK отделён от отката веб-содержимого.
// Раньше единственным носителем «одобренного APK» был current/version.json,
// поэтому откат содержимого на прошлый выпуск откатывал и оболочку (номер, URL,
// SHA). Проверки статические: они идут в CI, где Gradle не запускается.
check('APK: одобренная запись берётся из отдельного реестра, а не из current', () => {
  const script = read('tools/publish-test-app.py');
  assert.ok(/def read_approved\(/.test(script) && /def write_approved\(/.test(script),
    'нет отдельного реестра одобренного APK');
  assert.ok(/apk-approved\.json/.test(script),
    'реестр не хранится отдельным файлом apk-approved.json');
  assert.ok(/os\.replace\(tmp, target\)/.test(script),
    'реестр перезаписывается не атомарно (без временного файла и os.replace)');
  // Решение о записи собирается из обоих источников и подтверждается файлом.
  assert.ok(/approved_record\(published_apk\(\), read_approved\(DEST\), apk_dir\)/.test(script),
    'запись об APK по-прежнему берётся только из current/version.json');
  assert.ok(/def approved_record\(/.test(script) && /got = sha\(path\)/.test(script),
    'запись об APK не подтверждается файлом в apk/ и его SHA-256');
});

check('APK: копии в apk/ сверяются по SHA, публикация не рекламирует 404', () => {
  const script = read('tools/publish-test-app.py');
  // Обе копии обязаны пройти проверку суммы: ассеты сверялись, а APK — нет.
  assert.ok(/copy_verified\(apk_path, named, block\["sha256"\]\)/.test(script),
    'файл с номером копируется без сверки SHA-256');
  assert.ok(/copy_verified\(named, apk_dir \/ "samosval-test\.apk", block\["sha256"\]\)/.test(script),
    'общая копия samosval-test.apk не сверяется с записью');
  assert.ok(!/shutil\.copy2\(apk_path, apk_dir/.test(script),
    'APK копируется без проверки суммы');
  assert.ok(/нечем подтвердить/.test(script),
    'нет отказа, когда запись об APK нечем подтвердить файлом');
});

check('APK: решение о публикации файла одно, а не два независимых', () => {
  const script = read('tools/publish-test-app.py');
  // Раньше use_new_apk и decide_apk повторяли одно условие: расхождение
  // записывало новую запись в version.json, не обновляя файл в apk/.
  assert.ok(!/use_new_apk\s*=/.test(script),
    'признак публикации файла вычисляется отдельно от записи');
  assert.ok(/block, publish_file = decide_apk_file\(/.test(script),
    'запись и признак «публиковать файл» не приходят одним решением');
  assert.ok(/def decide_apk_file\(/.test(script), 'нет единой функции решения');
  // Тот же номер с другим файлом — отказ, а не молчаливая потеря оболочки.
  assert.ok(/номер оболочки не вырос/.test(script),
    'нет отказа на «тот же номер, другой файл»');
});

check('APK: откат содержимого сохраняет оболочку', () => {
  const script = read('tools/publish-test-app.py');
  assert.ok(/def rollback_release\(/.test(script), 'нет переключения current на прошлый выпуск');
  assert.ok(/--rollback/.test(script), 'у публикатора нет команды отката содержимого');
  const rollback = script.slice(script.indexOf('def rollback_release('),
    script.indexOf('def main()'));
  assert.ok(/approved_record\(published_apk\(dest\), read_approved\(dest\)/.test(rollback),
    'откат не берёт подтверждённую запись об APK из реестра');
  assert.ok(/published\["version"\] = data\.get\("version"\)/.test(rollback),
    'откат не берёт версию контента из откатываемого выпуска');
  assert.ok(/switch_current\(dest, release\)/.test(rollback),
    'откат не переключает current атомарно');
  // Ограничение честное: страница «Прошлые версии» этот путь не вызывает.
  const pages = read('tools/rollback-release.mjs');
  assert.ok(!/samosval-test-app/.test(pages),
    'в rollback-release.mjs появилось управление сервером — обновите запись в опыте ошибок');
});

check('APK: номер оболочки на телефоне не уменьшается', () => {
  const updater = read('android/app/src/main/java/pro/iluxa/samosvaltest/ApkUpdater.kt');
  const policy = read('android/app/src/main/java/pro/iluxa/samosvaltest/ApkPolicy.kt');
  assert.ok(/fun approvedCode\(/.test(policy) && /maxOf\(stored, remote\)/.test(policy),
    'нет монотонности номера оболочки');
  assert.ok(/Prefs\.setApkLatest\(ctx, ApkPolicy\.approvedCode\(/.test(updater),
    'последняя версия перезаписывается безусловно (номер может уменьшиться)');
  assert.ok(!/Prefs\.setApkLatest\(ctx, code\)/.test(updater),
    'номер оболочки по-прежнему записывается как есть');
});

check('APK: подпись версии из записи, готовый файл только для одобренного', () => {
  const updater = read('android/app/src/main/java/pro/iluxa/samosvaltest/ApkUpdater.kt');
  const policy = read('android/app/src/main/java/pro/iluxa/samosvaltest/ApkPolicy.kt');
  const code = updater.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  // «1.0.<код>» синтезировался и в снимке, и в уведомлении.
  assert.ok(!/"1\.0\.\$/.test(code), 'подпись версии по-прежнему синтезируется как «1.0.<код>»');
  assert.ok(/fun versionLabel\(/.test(policy) && /ApkPolicy\.versionLabel\(/.test(updater),
    'подпись версии не берётся из записи об APK');
  // Скачанный файл принимается только при совпадении номера и SHA.
  assert.ok(/ready\.code == record\.code/.test(policy) && /ready\.sha256\.equals\(record\.sha256/.test(policy),
    'готовый файл не сверяется с одобренной записью по номеру и SHA-256');
  // Устаревший файл удаляется, а не остаётся предлагаться.
  assert.ok(/decision\.discard\?\.let \{ stale ->/.test(updater)
    && /apkFile\(ctx, stale\.code\)\.delete\(\)/.test(updater),
    'скачанный файл прошлой версии не удаляется');
  // Номер оболочки и версия содержимого — раздельно.
  assert.ok(/put\("content"/.test(updater) && /contentVersion/.test(policy),
    'снимок не различает номер оболочки и версию содержимого');
});

check('№33: Назад закрывает ровно верхний слой штатным путём, без двойного действия', () => {
  const activity = read('android/app/src/main/java/pro/iluxa/samosvaltest/MainActivity.kt');
  const policy = read('android/app/src/main/java/pro/iluxa/samosvaltest/BackPolicy.kt');
  const policyTest = read('android/app/src/test/java/pro/iluxa/samosvaltest/BackPolicyTest.kt');
  const layer = read('working-test/source/features/back-layer.js');
  const modules = JSON.parse(read('working-test/modules.json'));
  const shell = read('working-test/source/shell.html');
  const report = read('working-test/source/features/bug-report.js');
  const code = activity.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

  // Чистая JVM-политика и её таблица «результат страницы × история».
  assert.ok(/class BackPolicy\b/.test(policy), 'нет чистой политики BackPolicy');
  assert.ok(/enum class Answer\b/.test(policy) && /CLOSED/.test(policy) && /NOTHING/.test(policy) && /UNAVAILABLE/.test(policy),
    'BackPolicy не различает закрытый слой, отсутствие слоя и недоступность страницы');
  assert.ok(/fun press\(\)/.test(policy) && /fun resolve\(/.test(policy) && /fun parse\(/.test(policy),
    'у BackPolicy нет press/resolve/parse');
  // Быстрый повтор: пока ответ не пришёл, второе нажатие не создаёт запрос.
  assert.ok(/pending\s*!=\s*null\)\s*return\s+null/.test(policy),
    'BackPolicy не игнорирует повторное нажатие во время ожидания ответа');
  assert.ok(/onLoadStarted/.test(policy) && /onWebViewCreated/.test(policy) && /onPause/.test(policy)
    && /onResume/.test(policy) && /onNewIntent/.test(policy) && /onDestroy/.test(policy),
    'BackPolicy не сбрасывает ожидающий ответ на границах загрузки/замены/паузы/уведомления/уничтожения');
  const testCount = (policyTest.match(/@Test\b/g) || []).length;
  assert.ok(testCount >= 14, `в BackPolicyTest меньше 14 проверок: ${testCount}`);
  assert.ok(/rapid repeat while pending is ignored/.test(policyTest)
    && /rapid repeat during pending does not turn first press into exit/.test(policyTest),
    'BackPolicyTest не покрывает быстрый повтор Назад');

  // Назад идёт через страницу, а не сразу в историю/выход.
  assert.ok(!/if\s*\(\s*web\.canGoBack\(\)\s*\)\s*web\.goBack\(\)/.test(code),
    'onBackPressed по-прежнему сразу уходит в историю WebView');
  assert.ok(/backPolicy\.press\(\)/.test(code), 'MainActivity не спрашивает политику нажатия');
  assert.ok(/__wtCloseTopLayer/.test(code) && /evaluateJavascript/.test(code),
    'MainActivity не вызывает window.__wtCloseTopLayer через evaluateJavascript');
  assert.ok(/BackPolicy\.parse\(/.test(code) && /backPolicy\.resolve\(/.test(code),
    'ответ страницы не разбирается и не проходит через BackPolicy');
  assert.ok(/Decision\.CLOSE_LAYER/.test(code) && /Decision\.GO_BACK/.test(code) && /Decision\.FINISH/.test(code),
    'MainActivity не обрабатывает все три решения BackPolicy');
  assert.ok(/fun legacyExit\(\)/.test(code) && /super\.onBackPressed\(\)/.test(code),
    'нет прежнего выхода через super.onBackPressed()');
  assert.ok(/generationOf\(target\)\s*!=\s*generation/.test(code) && /target\s*!==\s*web/.test(code),
    'запоздалый ответ не проверяет, что WebView всё ещё текущий');
  assert.ok(/canGoBack\(\)/.test(code), 'решение по истории не использует canGoBack()');

  // Границы ожидающего ответа подключены в реальных точках жизненного цикла.
  assert.ok(/backPolicy\.onLoadStarted\(\)/.test(code), 'загрузка страницы не сбрасывает старый ответ');
  assert.ok(/onPageStarted/.test(code), 'нет хука onPageStarted для повторной загрузки того же адреса');
  assert.ok(/backPolicy\.onWebViewCreated\(\)/.test(code), 'замена WebView не сбрасывает старый ответ');
  assert.ok(/backPolicy\.onPause\(\)/.test(code) && /backPolicy\.onResume\(\)/.test(code),
    'пауза/возобновление не сбрасывают старый ответ');
  assert.ok(/backPolicy\.onNewIntent\(\)/.test(code), 'новое уведомление не сбрасывает старый ответ');
  assert.ok(/backPolicy\.onDestroy\(\)/.test(code), 'уничтожение activity не сбрасывает старый ответ');

  // Не добавляем новый JS-мост и не меняем потребление маршрута.
  const bridges = (code.match(/addJavascriptInterface\(/g) || []).length;
  assert.ok(bridges === 1 && /addJavascriptInterface\(ShellBridge\(this, view\), "SamosvalShell"\)/.test(code),
    'добавлен лишний addJavascriptInterface или изменён существующий мост');
  assert.ok(/handleRoute\(intent\)/.test(code) && /intent\?\.removeExtra\("route"\)/.test(code)
    && /intent\?\.removeExtra\("reportId"\)/.test(code), 'изменено потребление маршрута handleRoute');

  // Веб-путь закрывает верхний слой штатными кнопками, а не скрытием DOM.
  assert.ok(/__wtCloseTopLayer\s*=\s*function/.test(layer), 'нет window.__wtCloseTopLayer');
  assert.ok(/__closeActiveConfirmation\(false\)/.test(layer) && !/__closeActiveConfirmation\(true\)/.test(layer),
    'подтверждение закрывается не через __closeActiveConfirmation(false)');
  assert.ok(!/\.style\.display\s*=\s*['"]none['"]/.test(layer) && !/\.hidden\s*=\s*true/.test(layer),
    'слой скрывается прямым изменением DOM');
  assert.ok(/return true/.test(layer) && /return false/.test(layer), 'функция не сообщает true/false');
  assert.ok(/\.bug-bulk-modal/.test(layer) && /data-bug-bulk-reason-cancel/.test(layer),
    'back-layer не закрывает .bug-bulk-modal штатной отменой');
  assert.ok(/\.error-panel\.open/.test(layer) && /\.error-panel-close/.test(layer),
    'back-layer не закрывает .error-panel.open штатной кнопкой');
  assert.ok(/pcm-overlay:not\(\.pcm-open\)/.test(layer) && /chat-window-out/.test(layer)
    && /wtDiagOverlay:not\(\.is-open\)/.test(layer) && /error-panel:not\(\.open\)/.test(layer),
    'back-layer не поглощает повтор во время закрывающей анимации');
  const backModule = (modules.modules || []).find(m => m.name === 'back-layer');
  assert.ok(backModule && Array.isArray(backModule.sources) && backModule.sources.includes('features/back-layer.js'),
    'back-layer не подключён в working-test/modules.json');
  const hub = shell.indexOf('<!-- TEST-MODULE:settings-hub -->');
  const back = shell.indexOf('<!-- TEST-MODULE:back-layer -->');
  assert.ok(hub > 0 && back > hub, 'back-layer не подключён в shell.html после settings-hub');

  // Отмена разметки — штатный исход, а не ошибка подготовки снимка.
  assert.ok(/resolve\(null\)/.test(report), 'отмена разметки не отделена от сбоя');
  assert.ok(/dataUrl\s*===\s*null/.test(report), 'takeShot не отличает отмену от пустого снимка');
});

console.log(`\nвсего проверок: ${passed}`);