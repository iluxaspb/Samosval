# Android-оболочка «Самосвал Тест»

APK для Android, который показывает тестовое приложение без Chrome и работает офлайн.
Код приложения не дублируется: внутрь APK кладётся та же сборка, что уходит на сайт.

## Что где лежит

| Путь | Что это |
|---|---|
| `android/` | Проект Gradle: Kotlin, `minSdk 26`, `targetSdk 34` |
| `android/app/src/main/java/pro/iluxa/samosvaltest/` | Исходники оболочки |
| `android/app/src/main/assets/www/` | Вшитый комплект (собирается, в git не хранится) |
| `tools/pack-android-assets.py` | Собрать комплект в `assets/www` из готовой сборки сайта |
| `tools/build-apk.sh` | Собрать и подписать APK, положить в `dist/apk` |
| `tools/publish-test-app.py` | Опубликовать сборку на свой сервер (`/srv/samosval-test-app`) |
| `tests/android/site-browser.py` | Проверка сайта и офлайн-копии в Chromium 393×852 |

## Как устроено

- Оболочка — системный `WebView` (не TWA), поэтому Chrome на телефоне не нужен.
- Файлы комплекта отдаются через `WebViewAssetLoader` по адресу
  `https://samosval-test.iluxa.pro/...` — тот же origin, что у API: вход, токены,
  синхронизация и проверка конфликтов работают без правок сервера.
- Service worker внутри APK не регистрируется: странице передаётся
  `window.SAMOSVAL_SHELL='apk'`, и `pwa.js` показывает состояние оболочки вместо PWA-блока.
- Обновления содержимого — по воздуху: `version.json` + `working-test/build-manifest.json`,
  скачиваются только изменившиеся файлы, каждый проверяется по SHA-256, переключение
  атомарное, прошлая версия остаётся для отката.
- Обновление самой оболочки — `version.json` → поле `apk` (`code`, `url`, `sha256`),
  скачивание, проверка и системный экран установки (одно нажатие).
- PNG/CSV: `window.SamosvalShell.saveFile(name, base64, mime)` — файл попадает в
  «Картинки/Самосвал» или «Загрузки/Самосвал», плюс «Поделиться». На сайте моста нет,
  поведение прежнее.
- Уведомления без Firebase: `NotifyService` (foreground, `dataSync`) опрашивает
  `/api/v1/chat` и `/api/v1/bugs/events` токеном пользователя, который страница
  передаёт через `SamosvalShell.setSession`. Тап открывает нужный экран.

## Сборка

```bash
python3 tools/build-working-test.py      # сборка сайта (как обычно)
tools/build-apk.sh                       # комплект + APK + подпись (если оболочка менялась)
tools/publish-test-app.py                # статика и (если новый) APK на сервер
```

Ключ подписи — `/home/iluxa/samosval-secrets/android/samosval-test.jks`
(пароли в `keystore.properties` рядом). В репозиторий не попадает.
Потеря ключа = установленный APK больше не обновить.

`versionCode` APK = число коммитов в ветке, поэтому он всегда растёт и
обновление поверх установленного проходит.

**Новый APK — только при правке оболочки.** `tools/build-apk.sh` считает
отпечаток `android/` (код, манифест, ресурсы, настройки сборки; без
`assets/www` и без `.md`) и при неизменном отпечатке APK не пересобирает.
Правка содержимого — музыка, экраны, отчёты — приходит по воздуху, и телефон
не показывает «Обновление приложения». Принудительно: `tools/build-apk.sh --force`
(решение владельца 07.12.2026, `docs/opyt-oshibok.md` № 181).

## Проверки

```bash
python3 tests/android/site-browser.py     # сайт + офлайн-копия в Chromium
python3 tests/android/apk-content-only.py # новый APK только при правке оболочки
python3 tools/pack-android-assets.py --check   # комплект в APK совпадает со сборкой
```

## Сервер

`/srv/samosval-test-app/`:

- `releases/<build>/` — опубликованные комплекты (не удаляются, это откат);
- `current` → симлинк на активный выпуск, переключается атомарно;
- `apk/` — `samosval-test.apk`, файл с номером сборки и `index.html` с инструкцией.

Caddy (`/etc/caddy/Caddyfile`, домен `samosval-test.iluxa.pro`) отдаёт `/api/*` и
`/health/*` в контейнер `127.0.0.1:18091`, `/version.json` — без кэша, `/apk/*` — из
каталога APK, всё остальное — из `current`. Резервная копия конфигурации:
`/etc/caddy/Caddyfile.bak-2026-12-06-android`.

GitHub Pages остаётся зеркалом для отката.
