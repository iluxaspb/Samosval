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
  assert.ok(/function saveBlobFile\(blob, filename\)/.test(png), 'нет saveBlobFile');
  assert.ok(/window\.__saveBlobFile = saveBlobFile/.test(png), 'saveBlobFile не опубликован');
  assert.ok(/link\.download = filename/.test(png), 'пропало обычное скачивание в браузере');
  const csv = read('working-test/source/core/09-reports.js');
  assert.ok(/window\.__saveBlobFile\(csvBlob, csvName\)/.test(csv), 'CSV не использует мост');
  const paper = read('working-test/source/features/paper-viewer.js');
  assert.ok(/window\.__saveBlobFile\(blob,pngName\)/.test(paper), 'архивный PNG не использует мост');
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
  const session = read('android/app/src/main/java/pro/iluxa/samosvaltest/ShellSession.kt');
  const sessionCode = session.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.ok(/bug_since_ms/.test(sessionCode) && /bug_since_id/.test(sessionCode), 'курсор жалоб не хранит время и номер');
  assert.ok(!/K_BUG_SINCE\b/.test(sessionCode), 'старый строковый курсор жалоб остался');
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

check('обновление APK видно: предложение не глушится навсегда', () => {
  const updater = read('android/app/src/main/java/pro/iluxa/samosvaltest/ApkUpdater.kt');
  const code = updater.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  // Прежнее «уже предлагали — не навязываемся» навсегда прятало обновление
  // после одного показа (замечание владельца 06.12.2026).
  assert.ok(!/code <= Prefs\.apkCodeSeen\(ctx\)\) return/.test(code),
    'обновление по-прежнему глушится через apkCodeSeen');
  assert.ok(/fun availableUpdate\(/.test(code), 'нет сведений о скачанном обновлении для страницы');
  assert.ok(/fun install\(/.test(code), 'нет установки обновления из приложения');
  const bridge = read('android/app/src/main/java/pro/iluxa/samosvaltest/ShellBridge.kt');
  assert.ok(/apkUpdate/.test(bridge), 'ShellBridge.info не отдаёт apkUpdate');
  assert.ok(/installAppUpdate/.test(bridge), 'нет моста установки обновления');
  const pwa = read('working-test/source/src/pwa.js');
  assert.ok(/offerApkUpdate/.test(pwa), 'страница не предлагает обновление приложения');
  assert.ok(/showConfirmModal/.test(pwa), 'предложение обновления не показывается окном');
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
  // Право на установку APK убирается именно в сборке магазина.
  assert.ok(/tools:node="remove"/.test(playManifest), 'в манифесте Play не убрано право установки APK');
  assert.ok(/REQUEST_INSTALL_PACKAGES/.test(playManifest), 'манифест Play не упоминает REQUEST_INSTALL_PACKAGES');
  // И код не пытается обновлять себя в сборке магазина.
  assert.ok(/if \(BuildConfig\.PLAY_BUILD\) return state\("none"\)/.test(updater), 'проверка обновления не выключена в сборке Play');
  assert.ok(/if \(BuildConfig\.PLAY_BUILD\) return null/.test(updater), 'availableUpdate не выключен в сборке Play');
  assert.ok(/if \(BuildConfig\.PLAY_BUILD\) return false/.test(updater), 'install не выключен в сборке Play');
  assert.ok(/put\("play", BuildConfig\.PLAY_BUILD\)/.test(bridge), 'страница не узнаёт, что это сборка из Play');
  assert.ok(/info\.play === true/.test(pwa), 'страница не скрывает кнопку обновления в сборке Play');
  // Отдельный инструмент сборки AAB: Play принимает только .aab.
  assert.ok(/bundlePlayRelease/.test(aab), 'build-play-aab.sh не собирает bundlePlayRelease');
  assert.ok(/REQUEST_INSTALL_PACKAGES/.test(aab), 'build-play-aab.sh не проверяет отсутствие права установки APK');
  assert.ok(/jarsigner/.test(aab), 'build-play-aab.sh не проверяет подпись');
});

console.log(`\nвсего проверок: ${passed}`);
