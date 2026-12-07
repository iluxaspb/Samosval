# Безопасное восстановление APK WebView — план реализации

> **Для исполнителей:** выполнять задачи последовательно, отмечая шаги. Реализацию делегировать отдельным исполнителям; независимую проверку выполнять до перехода к следующему этапу.

**Цель:** безопасно восстанавливать экран APK после падения или достоверного зависания WebView, не удаляя IndexedDB и очередь табеля.

**Архитектура:** чистая политика восстановления отделена от Android Activity. Android bridge передаёт heartbeat, Activity контролирует watchdog и renderer crash. Сетевые повторы остаются на уровне сетевой операции; watchdog не отправляет запросы и не создаёт второй retry-цикл. Автовосстановление ограничено; повторный сбой показывает ручное действие.

**Стек:** Kotlin, Android WebView/AndroidX WebKit, JUnit 4, существующий JS-мост `SamosvalShell`.

**Спецификация:** `docs/superpowers/specs/2026-12-07-apk-resilient-webview-design.md`.

## Глобальные ограничения

- Обычный офлайн, `navigator.onLine=false`, сетевой тайм-аут или недоступный сервер сами не запускают reload.
- Не очищать WebView storage, IndexedDB, cookies, вход, кэш данных табеля или очередь.
- Не создавать новый ID уже поставленной операции при повторе.
- Renderer после `onRenderProcessGone` не переиспользовать; пересоздавать только затронутый WebView.
- Не более одного автоматического перезапуска в окне ограничения; повторный сбой ведёт к экрану ручного восстановления.
- Не логировать токены, содержимое табеля и персональные данные.
- Frontend working-test не менять и версию PWA не повышать, если heartbeat реализуем в APK-only bridge.
- Выпускать тестовый APK через `tools/build-apk.sh` и `tools/publish-test-app.py`; production не трогать.

## Review Focus

1. Обычный офлайн не вызывает reload — тест чистой политики.
2. Неактивная Activity не вызывает reload по устаревшему heartbeat — тест foreground/background переходов.
3. Повторные renderer crash не создают цикл и не используют старый WebView — тест политики плюс проверка оболочки.
4. Задержанный callback старого WebView не меняет состояние нового — проверка generation/identity.
5. Reload сохраняет IndexedDB queue/job ID — тест табеля и APK-проверка без очистки storage.

---

## Структура файлов

- `android/app/src/main/java/pro/iluxa/samosvaltest/WebViewRecoveryPolicy.kt` — чистая политика порогов, watchdog и ограничения циклов.
- `android/app/src/main/java/pro/iluxa/samosvaltest/MainActivity.kt` — создание/удаление WebView, heartbeat/watchdog, renderer crash, recovery screen.
- `android/app/src/main/java/pro/iluxa/samosvaltest/ShellBridge.kt` — Android-only интерфейс heartbeat при необходимости.
- `android/app/src/test/java/pro/iluxa/samosvaltest/WebViewRecoveryPolicyTest.kt` — unit-тесты политики.
- `working-test/source/src/pwa.js` — запуск heartbeat в APK-only shell ветке; обычная PWA не должна менять поведение.
- `tests/android/shell.cjs` — контракты оболочки и гарантии отсутствия очистки storage.
- `docs/opyt-oshibok.md` — урок о reload vs network retry и запрете очистки storage.

## Task 1: Политика watchdog и лимиты

**Интерфейс:** `WebViewRecoveryPolicy` — чистый Kotlin-класс. Функции принимают монотонный timestamp и признаки состояния (страница загружена, Activity foreground, время последнего heartbeat, время последнего автоперезапуска) и возвращают `WAIT`, `RELOAD` либо `SHOW_RECOVERY`. Пороговые значения подобрать как builder-call и покрыть граничными тестами.

- [ ] В `WebViewRecoveryPolicyTest.kt` написать тесты: свежий heartbeat → `WAIT`; offline не меняет решение; stale heartbeat в background → `WAIT`; stale heartbeat в foreground за допустимым порогом → один `RELOAD`; повтор в cooldown → `SHOW_RECOVERY`; после cooldown разрешается новый цикл.
- [ ] Запустить `cd android && ./gradlew testDirectDebugUnitTest`; зафиксировать ожидаемое падение из-за отсутствующего класса.
- [ ] Реализовать чистый `WebViewRecoveryPolicy.kt` с монотонными временем/именованными константами и проверить тесты.
- [x] Прогнать весь Android JVM-набор: `cd android && ./gradlew testDirectDebugUnitTest` — прошёл 07.12.2026, 25 tasks, BUILD SUCCESSFUL.

## Task 2: Heartbeat и watchdog APK

**Контракт:** JS heartbeat вызывает только существующий `window.SamosvalShell` bridge; сайт/PWA без моста не меняет поведение. Android принимает heartbeat только от текущего WebView, только после завершённой загрузки. Watchdog активен только при resumed Activity и загруженной странице. Он ничего не запрашивает у сервера.

- [x] Добавить в `tests/android/shell.cjs` проверки наличия heartbeat только в APK bridge-ветке, отсутствия вызовов очистки storage и отсутствия произвольной навигации из bridge.
- [ ] Выполнить тест, подтвердить красный результат до production-правок.
- [ ] Добавить минимальный heartbeat-метод в `ShellBridge` и APK-only запуск сигнала; PWA runtime не трогать.
- [ ] Встроить foreground watchdog в Activity; решения только через `WebViewRecoveryPolicy`, таймер отменяется в `onPause` и сбрасывается при `onResume`.
- [ ] При `RELOAD` загружать только фиксированный `Config.BASE + Config.START_PATH`; обновлять splash и не вызывать очистку данных/кэшей.
- [x] Прогнать JVM-тесты и `node tests/android/shell.cjs` — JVM BUILD SUCCESSFUL; shell.cjs 18/18. Устройство не запускалось.

## Task 3: Renderer crash и экран ручного восстановления

- [ ] Покрыть политикой renderer-crash: первый сбой → ограниченное восстановление; повтор в пределах окна → `SHOW_RECOVERY`.
- [ ] Реализовать `onRenderProcessGone`: проверить, что callback касается текущего WebView; отменить `filePathCallback` значением `null`; удалить старый WebView из родителя, уничтожить его и создать новый с теми же безопасными настройками/bridge/client/listener. **Заблокировано:** обработчик не реализован, эмулятор не запускается в этой среде (KVM требует VMX/SVM, нет аппаратной виртуализации); выпуск запрещён без установки и проверки APK.
- [ ] Сделать callback-и `onPageFinished`/progress инстанс-безопасными, чтобы старый объект не скрывал splash нового.
- [ ] Создать компактный аварийный экран с объяснением и кнопкой «Повторить запуск»; ручное действие не запускает циклический таймер.
- [ ] Запустить Android unit-тесты и проверки оболочки.
- [ ] На эмуляторе/устройстве проверить старт, renderer termination (если невозможно симулировать — документировать ручной сценарий), кнопку восстановления и отсутствие Activity crash.

## Task 4: Сохранность очереди и тесты

- [x] Исправлена причина задержки PWA→APK: feed-фильтр сверял `objectId` события с объектом активной смены, а не выбранным объектом табеля. Интерфейс `selectedObjectId()` добавлен в runtime/entry и используется фильтром. Регрессия: активная смена A, табель открыт на B.
- [x] Целевой регрессионный тест прошёл; полный `working-test/source/core/32-tabel-live-sync.test.mjs` прошёл с `--experimental-global-webcrypto` (6/6); `tests/changefeed/change-stream.test.mjs` (12/12); `tests/android/shell.cjs` (18/18); `git diff --check`.
- [ ] APK recovery Task 3, сборка/установка и все обязательные browser/CI gates не пройдены. Публикация запрещена. Тестовая VM отсутствует; `emulator -accel-check` сообщает отсутствие VMX/SVM.

- [ ] Прогнать `node --test tests/tabel-v2/*.test.mjs`; pending операция после reload остаётся с тем же ID и не снимается до ack.
- [ ] Проверить, что нет второго retry-loop в `store.mjs`/сетевом клиенте; watchdog сам не делает запросов.
- [ ] Проверить безопасные логи: только тип события, счётчик попыток и результат; без токенов, персональных данных и табельных значений.
- [ ] Добавить урок в `docs/opyt-oshibok.md`.
- [ ] Запустить `node tests/android/shell.cjs`, `python3 tests/android/apk-content-only.py`, `python3 tests/android/update-source.py --help` для проверки локального контракта и `cd android && ./gradlew testDirectDebugUnitTest assembleDirectRelease --no-daemon`.

## Task 5: Публикация тестового APK

- [ ] Проверить fingerprint-логику `tools/build-apk.sh`; собрать подписанный APK штатно, не выводить секреты. Сверить applicationId, versionCode/versionName, подпись `CN=Samosval Test`, SHA-256 и размер.
- [ ] Установить APK на эмулятор/тестовое устройство поверх предыдущей тестовой APK; проверить онлайн/офлайн/renderer recovery, повторный сбой и сохранность входа и queued job на тестовой учётной записи. Не использовать рабочий профиль и не очищать данные.
- [ ] Пройти все обязательные тесты/CI для изменённых частей; красное блокирует публикацию.
- [ ] Влить проверенный feature-коммит в `release/working-test` только штатным последовательным порядком. Выполнить `tools/publish-test-app.py` после проверок.
- [ ] Сверить живые `version.json`, `working-test/build-manifest.json`, `tests/android/update-source.py` (APK SHA и все assets), страницу установки и фактическую доступность нового APK.
- [ ] Освободить аренду team-board. Production не менять.

## Порядок

Задачи 1 → 2 → 3 → 4 → 5. Никакой релиз только по unit-тестам: требуется установка собранного APK и проверка сохранности IndexedDB/очереди. Тестовый APK выпустить без повторного подтверждения согласно прямому поручению владельца; production не входит в объём.
