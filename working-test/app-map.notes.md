# Карта приложения «Самосвал» для разбора жалоб

Живой справочник: экраны, ключевые элементы и модули, которые их рисуют. По нему
служба проверки жалоб понимает, **где именно** в приложении находится то, о чём
написал человек, — вместо поиска по словам и подсчёта совпадений.

Формат: раздел `## Экран <id>` или `## Элемент <id>`, дальше строки `поле: значение`.
Списки файлов — через запятую, пути от корня репозитория. Правь этот файл в том же
коммите, где меняешь интерфейс: добавил вкладку или элемент — добавь строку сюда.
`tools/app-map.mjs` соберёт из него `working-test/app-map.json`.

Правило для файлов элемента: указывать **настоящий модуль, который рисует или считает
этот элемент**, а не файл, где просто встречается слово. Журнал изменений
(`release-history.js`) — не место элемента, он только перечисляет прошлые правки.

---

## Экран line

title: Линия
purpose: Главная лента смены: карточки машин и рейсов, старт и ход смены, счётчики объёма
modules: core, direction-ui, ticker-name, line-card-layers

## Экран report

title: Сводка
purpose: Бумажный отчёт и матричная таблица за смену, импорт/экспорт Excel и PDF, журнал событий смены
modules: core, paper-viewer, analytics-v2

## Экран archive

title: Архив
purpose: Прошлые смены и записи: поиск, просмотр, восстановление
modules: core

## Экран trucks

title: База
purpose: Справочники: машины, водители, объекты, настройки объекта и приложения
modules: core, settings-hub

## Экран analytics

title: Аналитика
purpose: Сводка по рейсам, объёмам и работе за период, графики
modules: core, analytics-v2

## Экран chat

title: Чат
purpose: Общий чат бригады — окно поверх экрана, открывается из плавающей иконки
modules: chat, chat-window, chat-push, chat-bubble

## Экран admin

title: Админ
purpose: Пользователи и права, заявки на доступ, жалобы, управление сменами
modules: core, bug-report-admin, debug-accounts

## Экран backup

title: Резерв
purpose: Резервные копии данных, выгрузка и восстановление
modules: core, auto-backup

## Экран tabel

title: Табель
purpose: Электронная таблица объекта (tabel-v2): ячейки, формулы, материалы, импорт и экспорт
modules: tabel-v2

## Экран online

title: Кто сейчас онлайн
purpose: Лист поверх экрана: кто в приложении, кто в какой смене, кто вышел
modules: core

---

## Элемент presence-online-counter

name: Счётчик «Люди онлайн»
screens: line, report, archive, analytics, admin
modules: core
files: working-test/source/core/19-navigation.js, working-test/source/core/51-online.js, working-test/source/core/41-v2-transport.js
data_source: GET /api/v2/presence/overview и POST /api/v2/presence/heartbeat — считает сервер, приложение своего счёта не ведёт
note: Число людей онлайн в значке связи в шапке и список «Кто сейчас онлайн». Виден на любой вкладке. Если число не совпадает с реальным количеством людей — искать здесь, а не в экране, с которого пришла жалоба.

## Элемент header-connection

name: Значок связи в шапке
screens: line, report, archive, analytics, admin
modules: core
files: working-test/source/core/19-navigation.js, working-test/source/core/31-nas-connection.js, working-test/source/core/28-nas-activity.js
data_source: состояние соединения с сервером (NAS/облако) и присутствие людей
note: Обводка показывает связь, внутри человечки и число онлайн, красный кружок — заявки в мои смены. Нажатие открывает «Кто сейчас онлайн».

## Элемент tabel-view-mode

name: Переключатель вида таблицы «числа / полный»
screens: tabel
modules: tabel-v2
files: working-test/tabel-v2/grid.mjs, working-test/tabel-v2/workspace.mjs
data_source: настройка config.tableMode в таблице объекта
note: Кнопка «Вид: числа» / «Вид: полный» в строке с импортом, экспортом и PDF. Числа — ввод только чисел, полный — формулы и оформление.

## Элемент tabel-import-export

name: Импорт и экспорт таблицы (Excel, PDF)
screens: tabel
modules: tabel-v2
files: working-test/tabel-v2/grid.mjs, working-test/tabel-v2/file-transfer.mjs, working-test/tabel-v2/pdf-transfer.mjs
data_source: файлы Excel и PDF, выбранные человеком
note: Кнопки «Импорт Excel», «Экспорт Excel», «Поделиться PDF» в таблице объекта.

## Элемент tabel-cells

name: Ячейки и формулы таблицы
screens: tabel
modules: tabel-v2
files: working-test/tabel-v2/grid.mjs, working-test/tabel-v2/formula-engine.mjs, working-test/tabel-v2/domain.mjs
data_source: значения ячеек и формулы таблицы объекта
note: Ввод чисел, формулы, пересчёт, объединение ячеек. Ошибки формул и пропавшие числа — здесь.

## Элемент tabel-status-line

name: Строка состояния табеля (связь, очередь, конфликты)
screens: tabel
modules: tabel-v2
files: working-test/tabel-v2/workspace.mjs, working-test/tabel-v2/workspace.css, working-test/tabel-v2/conflict-view.mjs
data_source: очередь отправки, ошибки синхронизации, конфликты записей, наличие сети
note: Тонкая строка 14 px в самом верху табеля с бегущим текстом. Показывается только когда есть проблема (ошибка отправки, нет сети, ждёт отправки, конфликты); когда всё в порядке — строки нет. Кнопки «↻» и «Конфликты» — в шапке табеля рядом с выбором объекта. Жалобы про «строку снизу» и про то, что состояние связи занимает пол-экрана, — здесь.

## Элемент shift-selector

name: Выбор и вход в смену
screens: line, lobby
modules: core
files: working-test/source/core/43-shift-selector.js, working-test/source/core/15-shifts.js, working-test/source/core/50-lobby.js
data_source: открытые смены и участники смены
note: Экран «Смена» и выбор смены перед началом работы. Ошибки входа, чужая смена, права участника — здесь.

## Элемент shift-management

name: Управление сменами и закрытие
screens: line, admin
modules: core
files: working-test/source/core/44-shift-management.js, working-test/source/features/closed-shift-duplicates.js, working-test/source/core/47-shift-transfer-ui.js
data_source: смены, рейсы, материалы смены
note: Передача и закрытие смены, дубли материалов при закрытии, перенос рейсов. Потеря материалов при закрытии — здесь.

## Элемент line-card

name: Карточка машины и рейса на Линии
screens: line
modules: core
files: working-test/source/core/18-line-ui.js, working-test/source/features/line-card-layers.js, working-test/source/features/ticker-name.js
data_source: список машин смены и их рейсы
note: Карточки машин, кнопки рейса, счётчики объёма, имя машины на бегущей строке.

## Элемент trip-actions

name: Действия с рейсом (начать, закончить, отменить)
screens: line
modules: core
files: working-test/source/core/17-trip-actions.js, working-test/source/core/16-offline-replay.js
data_source: рейсы смены, очередь неотправленных действий
note: Нажатие кнопок рейса, сохранение без сети, повтор отправки. Рейс не сохранился или задвоился — здесь.

## Элемент analytics-reports

name: Аналитика и сводки
screens: analytics, report
modules: core, analytics-v2
files: working-test/source/core/13-analytics.js, working-test/source/features/analytics-v2.js, working-test/source/features/paper-viewer.js
data_source: рейсы и объёмы за период
note: Графики, итоги по объёму и рейсам, бумажный отчёт. Неверные цифры в сводке — здесь.

## Элемент bug-report-button

name: Кнопка жалобы 🐞 и окно жалобы
screens: line, report, archive, trucks, analytics, admin, backup, tabel
modules: bug-report
files: working-test/source/features/bug-report.js, working-test/source/features/bug-report-admin.js
data_source: текст жалобы, технические данные страницы
note: Сама отправка жалобы, окно «Что не так», раздел «Жалобы» в админке. Ошибки отправки жалобы — здесь.

## Элемент release-history

name: Журнал изменений (История релизов)
screens: admin, line
modules: release-history
files: working-test/source/features/release-history.js
data_source: список выпусков приложения
note: История версий, открывается нажатием на номер версии. Здесь только тексты выпусков — ошибки других экранов сюда не относятся, даже если слово встречается в описании.

## Элемент permissions-admin

name: Пользователи и права
screens: admin
modules: core, debug-accounts
files: working-test/source/core/02-permissions.js, working-test/source/features/debug-accounts.js
data_source: пользователи, роли, матрица прав
note: Кто что видит и может, выдача и снятие прав, заявки на доступ.

## Элемент change-feed

name: Лента изменений смены
screens: line, report
modules: core
files: working-test/source/core/49-change-feed.js, working-test/source/features/history-recorder.js
data_source: поток изменений смены с сервера
note: Живая лента событий смены. Не обновляется или показывает лишнее — здесь.

## Элемент chat-feed

name: Лента общего чата и поле ввода
screens: chat
modules: chat
files: working-test/source/features/chat.js, working-test/source/styles/chat.css
data_source: сообщения и файлы общего чата с сервера
note: Окно «Чат»: свои сообщения справа, чужие слева, фото превью, файлы до 50 МБ. Сообщения не подтягиваются, вложение не отправляется — здесь.

## Элемент chat-window

name: Окно чата и плавающая иконка
screens: chat
modules: chat-window, chat-bubble
files: working-test/source/features/chat-window.js, working-test/source/features/chat-bubble.js, working-test/source/styles/chat.css
data_source: состояние окна в браузере (без сервера)
note: Окно поверх экрана: открывается из плавающей иконки, закрывается кнопкой «Выход» и сворачивается обратно. Окно не открывается или сразу закрывается, кнопки «Выход» нет, в нижнем меню лишняя кнопка «Чат» — здесь.

## Элемент chat-push-notifications

name: Уведомления чата о новых сообщениях
screens: chat
modules: chat-push
files: working-test/source/features/chat-push.js, working-test/source/service-worker.js, server/src/chat-push.mjs
data_source: push-подписка браузера и серверная рассылка уведомлений
note: Кнопка «🔔 Уведомления» в шапке чата. «Уведомления включены, но не приходят» — здесь: приложение проверяет ключ подписки и пересоздаёт отвергнутую, сервер хранит dead_at.

## Элемент bug-report-window

name: Окно подачи жалобы 🐞 (техданные, скриншот, «Указать на объект»)
screens: line, report, archive, trucks, analytics, admin, backup, tabel
modules: bug-report
files: working-test/source/features/bug-report.js, working-test/source/core/02-permissions.js
data_source: текст жалобы, технические данные страницы (экран, версия, сборка, журнал), снимок экрана
note: Окно «Что не так» открывается кнопкой 🐞 (право даёт core/02-permissions.js): поле текста, чекбокс техданных, кнопки «Скриншот» и «✏️ Указать на объект» (снимок с обводкой). Окно не открывается, скриншот не снимается, жалоба не уходит — здесь. Тест: tests/global/bug-report-browser.py.

## Элемент bug-admin-card

name: Карточка жалобы в админке (категория, вердикт, «Подробнее», действия)
screens: admin
modules: core, bug-report-admin
files: working-test/source/features/bug-report-admin.js
data_source: GET /api/v1/bugs — список жалоб с категорией, вердиктом проверки, шагами и действиями
note: Карточка в разделе «🐞 Жалобы»: метка категории, вердикт проверки и причина, спойлер «Подробнее» с журналом и шагами, кнопки действий (Запустить / Выпустить / Доработать / Отменить). Раскладка карточки, повтор чисел, «Подробнее» не раскрывается — здесь. Тесты: tests/global/bug-admin-layout-browser.py, bug-admin-transparency-browser.py, bug-cancel-button-browser.py.

## Элемент bug-admin-stages-feed

name: Строка статусов жалобы и лента «Ход работы»
screens: admin
modules: core, bug-report-admin, bug-events-view
files: working-test/source/features/bug-report-admin.js, working-test/source/features/bug-events-view.js
data_source: статус жалобы и GET /api/v1/bugs/events — события хода работы
note: Этапы жалобы (новая → проверяется → в работе → ждёт решения → выпущено) и лента «Ход работы» с последними событиями. Карточка группы не должна обещать кнопку, которую сервер отвергнет; анимация статусов. «Статус не тот», «стадии группы», «лента пустая» — здесь. Тесты: tests/global/bug-admin-group-stages-browser.py, bug-admin-transparency-browser.py.

## Элемент bug-admin-filters

name: Фильтры и компактный список жалоб
screens: admin
modules: core, bug-report-admin
files: working-test/source/features/bug-report-admin.js
data_source: выбранный статус/категория и счётчики из ответа списка жалоб
note: Один компактный список статусов (Все, Новое, Проверяется, В работе, Ждёт решения …) и ряд категорий, счётчики в подписях пунктов. Фильтр занимает много места, выбор сбрасывается после перерисовки, лишний ряд кнопок — здесь. Тест: tests/global/bug-admin-filter-compact-browser.py.

## Элемент bug-admin-summary

name: Сводка жалоб
screens: admin
modules: core, bug-report-admin
files: working-test/source/features/bug-report-admin.js
data_source: счётчики статусов и категорий из ответа списка жалоб
note: Блок «Сводка жалоб»: заголовок, число «всего», чипы счётчиков (уникальных, от людей, авто, новые, план, в работе, ждут решения, выпущено, ждёт выпуска, в архиве) и ссылки «Все жалобы и фильтры» / «Архив». Стоит НИЖЕ списка карточек, сразу под последней жалобой (жалоба №73, 05.12.2026). Неверные числа, сводка не на месте, дубли счётчиков — здесь. Тест: tests/global/bug-admin-layout-browser.py.

## Элемент bug-admin-launch

name: Запуск жалоб в работу и очередь пачек
screens: admin
modules: core, bug-report-admin
files: working-test/source/features/bug-report-admin.js, server/src/bug-runs.mjs
data_source: POST /api/v1/bugs/runs — заявка на ручной запуск пачки (таблица bug_runs)
note: Кнопка «▶ Запустить работу» / «⏳ В очередь» и галочка «сразу выпустить». Сервер только пишет заявку, служба на хосте поднимает одну сессию. Запуск не срабатывает, кнопка обещает недоступную стадию, пачка не стартует — здесь. Тесты: tests/global/bug-pack-browser.py, tests/global/bug-batch-browser.py.

## Элемент bug-admin-service-pause

name: Пауза службы жалоб (▶ / ⏸)
screens: admin
modules: core, bug-report-admin
files: working-test/source/features/bug-report-admin.js, server/src/bug-service-state.mjs
data_source: GET/POST /api/v1/bugs/service — состояние паузы (таблица bug_service_state)
note: Квадратик Play/Пауза в строке службы. Состояние берётся только с сервера, локально не выдумывается; на паузе запуск отвечает «сначала нажмите Play». Пауза не держится, служба работает при паузе — здесь. Тест: tools/bug-service-pause.test.mjs.

## Элемент bug-admin-rollback

name: «Прошлые версии» и откат тестовой версии
screens: admin
modules: core, bug-report-admin
files: working-test/source/features/bug-report-admin.js, tools/rollback-release.mjs
data_source: история выпусков, заявка release_rollbacks и живой version.json канала
note: Кнопка «↩ Прошлые версии» внизу сводки, окно со списком версий и «Вернуть». Откат идёт службой пачек и сверяется с живым каналом. Кнопки нет, откат не начинается, версия не вернулась — здесь. Тест: tests/global/bug-status-rollback-browser.py.

## Элемент bug-plan

name: План на будущее (галочка «это не жалоба, а план»)
screens: line, report, archive, trucks, analytics, admin, backup, tabel
modules: bug-report, bug-report-admin
files: working-test/source/features/bug-report.js, tools/bug-plan.mjs
data_source: bug_reports kind='plan' и растущий список пунктов bug_plan_items
note: Галочка «Это не жалоба, а план на будущее» в окне 🐞: сообщение уходит видом kind='plan' без журнала, в админке — одна растущая карточка пунктов с «Приступить». Галочка не переключает окно, план не появляется в админке — здесь. Тест: tests/global/bug-plan-browser.py.

## Элемент error-panel

name: Окно ошибки с подсказкой «Сообщить о проблеме»
screens: line, report, archive, trucks, analytics, admin, backup, tabel
modules: core
files: working-test/source/core/18-line-ui.js, working-test/source/styles/style-04.css
data_source: текст ошибки и технические подробности сбоя
note: Всплывающее окно длинной ошибки и отказа действия. Внутри: текст ошибки, подсказка «Нажмите кнопку «Сообщить о проблеме», и разработчик исправит эту проблему», кнопки «Подробнее», «Сообщить о проблеме» и «Понятно» стоят в один ряд и делят ширину. Жалоба №79 (05.12.2026): раньше кнопка называлась «Отправить разработчику» и кнопки разъезжались по строкам. Неверная подпись, кнопки в два ряда, нет подсказки, окно не закрывается — здесь. Тест: working-test/source/core/error-panel.test.mjs, tests/global/bug-report-browser.py.

## Элемент archive-trash

name: Корзина архива и удаление смен
screens: archive
modules: core
files: working-test/source/core/10-archive.js, server/src/archive-store.mjs
data_source: GET /api/v1/archive/snapshot (архив и корзина), операция archive.trash.purge
note: Нижний блок вкладки «Архив» с удалёнными сменами и кнопкой удаления навсегда. Жалоба №96 (07.12.2026): вместо крестика стоял замочек, и смены не удалялись из корзины — искать здесь, а не в управлении сменами. Замок остаётся только без права удаления архива; удаление убирает смену из каталога, а ревизии и аудит сохраняются. Тесты: working-test/source/core/45-restored-archive.test.mjs, server/tests/archive-consumers-latest.test.mjs.
