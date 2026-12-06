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

console.log(`\nвсего проверок: ${passed}`);
