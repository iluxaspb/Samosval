#!/usr/bin/env python3
"""Независимый аудит релиза «working test» (working-test).

Только чтение: сеть не используется, Firebase-модули не загружаются, файлы
проекта не изменяются, сборка не запускается. Временные файлы для разбора
синтаксиса создаются только в /tmp/opencode.

Проверяется: вход и версия 1.0.0, модуль релиза и история, состав и порядок
модулей (точное совпадение сгенерированного HTML и тел модулей), SHA-256 всех
ресурсов и build-manifest, Firebase samosval-test без ubuntu-candidate,
именованное приложение Firebase для изоляции persistence, собственные
PREFIX/PAGE/ALLOWED/scope service worker, собственные manifest/pwa/icons,
изоляция от тестового релиза (кроме неизменяемых vendor-библиотек с хешем),
разделение ключей хранилища и sessionCacheKey с projectId+pathname, документ
полномочий backendAuthority без маскировки permission-denied, статические
проверки полномочий, разбор inline-eval полезной нагрузки патчей без
исполнения, синтаксис всех сгенерированных модулей, доступные локальные
node-проверки и отрицательные сценарии, а также защищённый git-базис с
заранее известными чужими изменениями.

Запуск: python3 tools/verify-working-test.py
Самопроверка без браузера (отчёт замера и правила git-базиса):
    python3 tools/verify-working-test.py --self-test
Коды выхода: 0 — пройдено, 1 — дефект, 2 — артефакты ещё не готовы.
"""
import copy
import hashlib
import json
import os
import re
import math
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
ENTRY = ROOT / 'index-working-test.html'
SW = ROOT / 'sw-working-test.js'
WEBMANIFEST = ROOT / 'manifest-working-test.webmanifest'
BUILD_TOOL = ROOT / 'tools' / 'build-working-test.py'
WT = ROOT / 'working-test'
TEMP = Path('/tmp/opencode')

# Строго известные места артефактов: никакого поиска «похожего» файла.
MODULES_JSON = WT / 'modules.json'
SOURCE_DIR = WT / 'source'
SHELL = SOURCE_DIR / 'shell.html'
BUILD_MANIFEST = WT / 'build-manifest.json'
RELEASE_MODULE = SOURCE_DIR / 'features' / 'working-test-release.js'
HISTORY_MODULE = SOURCE_DIR / 'features' / 'release-history.js'
REFERENCE_MODEL = ROOT / 'test-app' / 'modules.json'

REQUIRED_VERSION = '1.17.107'
REQUIRED_HEADER = 'Рабочая тестовая версия'
FIREBASE_PROJECT = 'samosval-test'
FIREBASE_APP_NAME = 'working-test'
AUTHORITY_DOC = 'backendAuthority'
TEST_RELEASE_FILES = ('index-test.html', 'sw-test.js', 'manifest-test.webmanifest')
OLD_TEST_PREFIX = 'samosval-test-shell-'

# Ключи хранилища тестового релиза. Снимок working-test обязан их переименовать:
# иначе два релиза на одном origin делят настройки, кэш сеанса и очередь.
OLD_STORAGE_KEYS = (
    'dt_settings_test347',
    'dt_cache_v14',
    'dt_nav_order_v2',
    'dt_anim_speeds_v1',
    'dt_max_last_success_test347',
    'dt_max_last_warmup',
    'dt_backend_mode_test',
    'tabel-v2-last-closed:',
    'samosval-road-jokes-v1',
    'samosval-arcade-prefs-v1',
    'samosval-road-theme-v1',
    'samosval-season-effects-v1',
    'samosval:rank-celebration:v1',
    'samosval:penalty-read:',
    'samosval-arcade-spin-v1',
    'samosval_offline_v1_',
)

# Заранее существующие чужие изменения. Подтверждены ГЛАВНЫМ агентом и
# владельцем в переписке; это НЕ результаты текущей задачи и они не должны
# попадать в git add/commit.
BASELINE_CHANGES = {
    'M': {'AGENTS.md', 'index.html'},
    '??': {
        'PROJECT_STATE.md',
        'dino',
        'test-app/build/5ab92636ab99a012',
        'tests/tabel-v2/presence-session.test.mjs',
        # Проект уведомлений (02.12.2026): чужая работа, появилась до задачи по
        # жалобе №6, к счётчику онлайна отношения не имеет — в коммит не берём.
        'docs/superpowers/specs/2026-12-02-push-notifications-design.md',
    },
}
# Новые файлы самой задачи. Каталоги кэшей сюда не входят: их не должно быть.
ALLOWED_NEW_FILES = {
    # 1.17.0: шапка переделана по решению владельца 01.12.2026 (нулевая строка
    # состояния, объединённый значок связи и онлайна, две строки вместо трёх).
    # Проверки шапки и версии описывают именно старую разметку, поэтому они
    # обновлены вместе с кодом — это видно в diff и не скрывает регрессию.
    # 1.17.88 (жалоба №89, 06.12.2026): в APK клавиатура поднимала нижнее
    # меню и закрывала пол-экрана. Браузерная проверка собранной страницы:
    # при клавиатуре меню прячется, после неё возвращается.
    'tests/global/keyboard-dock-browser.py',
    # 1.17.89 (замечание владельца 06.12.2026): нажатие на пуш-уведомление
    # ведёт в чат или карточку жалобы, а не просто открывает приложение;
    # обновление APK показывается само окном с кнопкой «Установить».
    'tests/global/push-route-browser.py',
    'tests/global/apk-update-offer-browser.py',
    'tests/global/header-compact-browser.py',
    # 1.17.1: шестерёнка «Настройки линии» больше не открывает Табель —
    # браузерная проверка именно этого сценария (замечание владельца 01.12.2026).
    'tests/tabel-v2/line-settings-browser.py',
    # 1.17.2: вибрация на имени пользователя (бейдж стал кнопкой) — браузерная
    # проверка доверенными нажатиями (замечание владельца 01.12.2026).
    'tests/global/badge-haptics-browser.py',
    # 1.17.3: не-участник смены видит спокойную шапку вместо «Ошибка загрузки:
    # nas-shifts» — браузерная проверка собранной страницы (замечание
    # владельца 01.12.2026, аккаунты мастера и лопатаря).
    'tests/global/non-member-calm-browser.py',
    # 1.17.4: одна карточка заявки, заявки сверху «Кто онлайн» и открытие
    # своей смены мастером — браузерная проверка собранной страницы
    # (замечания владельца 01.12.2026).
    'tests/global/lobby-requests-browser.py',
    # 1.17.6: один отказ — одно окно с «Понятно» и «Подробнее», прочтение
    # снимает ошибку сразу (замечание владельца 01.12.2026 о трёх экранах на
    # одну ошибку). Браузерная проверка собранной страницы.
    'tests/global/rejection-window-browser.py',
    # 1.17.7: хозяин смены — матрица «Хозяин смены» у админа и шестерёнка на
    # своём чипе (решения владельца 01.12.2026). Проверка собранной страницы.
    'tests/global/shift-owner-rights-browser.py',
    # 1.17.8: монеты за подтверждённое действие линии видны сразу, без
    # перезагрузки (замечание владельца 01.12.2026) — тест повтора очереди и
    # браузерная проверка, что кошелёк прибавляет по одной монетке.
    'working-test/source/core/21-nas-runtime-coins.test.mjs',
    'tests/global/coin-tick-browser.py',
    # 1.17.9: админ в чужой смене смотрит всё, но меняет только после «Войти в
    # смену» (решение владельца 01.12.2026) — правило, развилка очереди и
    # браузерная проверка окна входа.
    'working-test/source/core/40-shift-needs-join.test.mjs',
    'working-test/source/core/16-shift-join-gate.test.mjs',
    'tests/global/admin-join-shift-browser.py',
    # 1.17.10: люди в смене (добавить, убрать, передать) прямо в листе «Кто
    # сейчас онлайн»; правило входа распространено на все правки линии; смена
    # закрывается до конца даже после брошенного черновика старого закрытия
    # (замечания владельца 01.12.2026) — новые тесты и браузерные проверки.
    'working-test/source/core/51-online-people.test.mjs',
    'working-test/source/core/55-close-target.js',
    'working-test/source/core/55-close-target.test.mjs',
    'tests/global/online-people-browser.py',
    'tests/global/admin-join-line-browser.py',
    # 1.17.10: серверный путь закрытия — брошенный черновик старого закрытия
    # снимается отменой, а закрытие получает доказательство (state/closedByUid).
    'server/src/shift-close-v2.mjs',
    'server/src/shift-close.mjs',
    'server/tests/v2-shift-close-db.test.mjs',
    # 1.17.9: сервер отдаёт в списке смен `isMember` (в том числе админу) —
    # без него клиент не отличил бы «смотрит» от «участвует».
    'server/src/shift-read-v2.mjs',
    'server/tests/v2-shift-join-db.test.mjs',
    # 1.17.11: жалобы об ошибке (кнопка 🐞) — договор, миграция 039, правила и
    # хранилище жалоб, служба автопроверки, админский раздел и браузерная
    # проверка (решение владельца 01.12.2026).
    'docs/bug-report-20261201.md',
    'server/sql/039_bug_reports.sql',
    'server/src/bug-rules.mjs',
    'server/src/bug-store.mjs',
    'server/tests/bug-rules.test.mjs',
    'tools/bug-diagnose.mjs',
    'tools/bug-diagnose.test.mjs',
    'tools/systemd/samosval-bug-diagnose.service',
    'tools/systemd/samosval-bug-diagnose.timer',
    'working-test/source/features/bug-report.js',
    'working-test/source/features/bug-report-admin.js',
    'working-test/source/styles/bug-report.css',
    'working-test/source/core/bug-report.test.mjs',
    'tests/global/bug-report-browser.py',
    # 1.17.14: прозрачная админка жалоб — шаги работы, честный выпуск и лента
    # событий «Ход работы» (решение владельца 02.12.2026).
    'working-test/source/features/bug-events-view.js',
    'tests/global/bug-admin-transparency-browser.py',
    # 1.17.12: категории жалоб (баг / предложение / критично) — миграция 040,
    # и кнопка 🐞 поверх слоя табеля (жалоба владельца 02.12.2026).
    'server/sql/040_bug_categories.sql',
    'server/scripts/isolated-db/legacy-guards.mjs',
    'tests/global/bug-report-fab-tabel-browser.py',
    # 1.17.13: работа по жалобе вместо «зачесть» — путь статусов, архив на
    # 7 дней, служба запуска сессий OpenCode, строка состояния табеля только
    # по нужде (решение владельца 02.12.2026).
    'server/sql/041_bug_workflow.sql',
    'tools/bug-work.mjs',
    'tools/bug-work.test.mjs',
    'tools/systemd/samosval-bug-work.service',
    'tools/systemd/samosval-bug-work.timer',
    'tests/tabel-v2/workspace-status-alert.test.mjs',
    'tests/global/tabel-status-alert-browser.py',
    # Жалоба №4 (02.12.2026): переключатель «только числа / полный вид» в строке
    # импорта, экспорта и PDF — проверка исходника и браузерная проверка канала.
    'tests/tabel-v2/table-mode-toggle.test.mjs',
    'tests/tabel-v2/table-mode-toggle-browser.py',
    # Жалоба №13 (02.12.2026): «Вид: числа» снова уезжал на отдельную строку на
    # телефонах 412–430 px и при крупном системном шрифте. Строка обмена больше
    # не переносится (flex-wrap:nowrap), кнопки ужимаются и обрезают надпись
    # многоточием, компактный вариант работает до 480 px, а с 340 px — ещё мельче.
    'working-test/tabel-v2/workspace.css',
    # Жалоба №2 (02.12.2026): администратор не мог войти в чужую смену —
    # миграция 044 пропускает admin в участники (номер 042 занят лентой событий,
    # 043 — шагом работы), маршрут чтения сменных прав отвечает без тела, и тест
    # HTTP-контракта закрепляет оба случая.
    'server/sql/044_admin_shift_member.sql',
    'server/tests/v2-router.test.mjs',
    # Жалоба №5 (02.12.2026): один человек в двух открытых сменах удваивал
    # число «Люди онлайн» в значке связи — браузерная проверка собранной
    # страницы, что значок считает людей, а счётчик внутри группы смены
    # остаётся посменным.
    'tests/global/online-count-unique-browser.py',
    # Жалоба №8 (02.12.2026): метка категории «предложение» и статус «на
    # анализе» стояли в одной шапке карточки одним синим цветом — браузерная
    # проверка собранной страницы, что цвета различаются и берутся из темы.
    'tests/global/bug-admin-category-colors-browser.py',
    # Жалоба №9 (02.12.2026): десять кнопок статусов занимали четыре строки и
    # отодвигали список — браузерная проверка собранной страницы, что статус
    # выбирается одним компактным списком со счётчиками.
    'tests/global/bug-admin-filter-compact-browser.py',
    # Жалоба №10 (02.12.2026): карточка группы строила кнопки по одной ведущей
    # жалобе и предлагала «Доработать», хотя №6 и №7 ещё «в работе», — сервер
    # отвечал «жалоба на другой стадии». Браузерная проверка собранной
    # страницы: у группы с разными стадиями общих кнопок нет, есть объяснение
    # и «Разделить»; у группы в одной стадии кнопки на месте.
    'tests/global/bug-admin-group-stages-browser.py',
    # Жалоба №10, продолжение (решение владельца 02.12.2026): понятная кнопка
    # «✕ Отменить жалобу» — отменяет жалобу с любой живой стадии и убирает в
    # архив. Браузерная проверка собранной страницы: кнопка есть у живой и у
    # группы (с подписью «(2 жалобы)»), нет у архивной, причина необязательна,
    # подтверждение честное, уходит операция bug.cancel.
    'tests/global/bug-cancel-button-browser.py',
    # Жалоба №10, продолжение (решение владельца 02.12.2026): кнопка «✕ Отменить
    # жалобу» вместо «Отклонить». Сервер принимает новую операцию bug.cancel и
    # кладёт жалобу в архив с причиной cancelled; проверки — правила операции,
    # групповая отмена на живой тестовой базе и обновлённая карточка группы.
    'server/src/bug-rules.mjs',
    'server/src/bug-store.mjs',
    'server/tests/bug-rules.test.mjs',
    'server/tests/bug-group-actions.test.mjs',
    'tests/global/bug-group-card-browser.py',
    'working-test/source/features/bug-report-admin.js',
    'working-test/source/core/bug-report.test.mjs',
    'working-test/source/features/release-history.js',
    'working-test/source/features/working-test-release.js',
    'working-test/source/shell.html',
    # 1.17.1: тот же случай закреплён проверкой исходников — режим «только
    # настройки» не выводит табель и не переключает вкладки.
    'tests/tabel-v2/line-sync-entry.test.mjs',
    'tests/tabel-v2/parallel-shifts-release.test.mjs',
    # 1.17.0: правило проекта о скриншотах картинкой прямо в чат (решение
    # владельца 01.12.2026) записано в AGENTS.md этого репозитория.
    'AGENTS.md',
    'index-working-test.html',
    'manifest-working-test.webmanifest',
    'sw-working-test.js',
    'version.json',
    'tools/build-working-test.py',
    'tools/verify-working-test.py',
    # Пачечная обработка жалоб (решение владельца 02.12.2026): срез раз в
    # 15 минут, параллельные агенты в отдельных worktree, интегратор и лента
    # итераций в админке. Новые файлы задачи и их проверки.
    'server/sql/048_bug_batches.sql',
    'server/tests/bug-batch.test.mjs',
    'tools/bug-batch.mjs',
    'tools/bug-batch.test.mjs',
    'tools/bug-slice.mjs',
    'tools/systemd/samosval-bug-slice.service',
    'tools/systemd/samosval-bug-slice.timer',
    'tools/systemd/samosval-bug-cycle.service',
    'tools/systemd/samosval-bug-cycle.timer',
    'tests/global/bug-batch-browser.py',
    # 1.17.18: разбор жалоб по карте приложения и буфер обдумывания (решение
    # владельца 02.12.2026) — карта, два прохода понимания, склейка без
    # барьера экрана. Новые модули и их тесты.
    'tools/app-map.mjs',
    'tools/app-map.test.mjs',
    'tools/bug-understand.mjs',
    'tools/bug-understand.test.mjs',
    'tools/bug-groups.mjs',
    'tools/bug-groups.test.mjs',
    'update-working-test.html',
    'server/sql/017_replica_stream.sql',
    'server/src/replica-store.mjs',
    'server/src/replica-materialize.mjs',
    'server/tests/replica-store.test.mjs',
    'server/tests/replica-materialize.test.mjs',
    'server/src/arcade-rules.mjs',
    'server/src/game-store.mjs',
    'server/src/shift-start.mjs',
    # Ускорение синхронизации (версия 1.9.0): снимки журнала и игр собираются
    # один раз на версию данных, ответы сжимаются на прокси.
    'server/src/snapshot-cache.mjs',
    'server/src/auxiliary-store.mjs',
    'server/src/service-command.mjs',
    'server/src/index.mjs',
    'server/tests/snapshot-cache.test.mjs',
    'server/tests/snapshot-text.test.mjs',
    'server/tests/db-test-manifest.mjs',
    # 1.9.1: московское время считается готовым форматтером (журнал и карточки
    # на каждый запрос пересобирали 3,5 МБ), плюс обновлённый счётчик корней тестов.
    'server/src/moscow-time.mjs',
    'server/tests/moscow-time.test.mjs',
    'server/tests/db-test-discovery.test.mjs',
    # 1.10.0: нормализованные ревизии статуса машины всегда совпадают с payload.
    # Без этого v1-запись оставляла старый cycle_revision, и v2-клиент получал
    # 409 «Погрузка уже учтена» на ровном месте.
    'server/sql/030_line_status_payload_mirror.sql',
    'server/tests/line-status-mirror-db.test.mjs',
    'server/tests/migration-registry.test.mjs',
    # 1.10.6: кнопка «Дубликат» — операция линии no-return и право action_no_return.
    'server/sql/031_no_return_permission.sql',
    # 1.10.13: роль master становится участником смены (миграция 032) и
    # тексты отказов участников/права человекопонятны.
    'server/sql/032_master_shift_member.sql',
    # Серверная часть обмена: свой журнал изменений и поток событий вместо
    # опроса всего состояния каждые 4–5 секунд.
    'server/sql/033_change_feed.sql',
    # 1.10.21: сброс таймера ходки — право мастеру, прорабу и старшему прорабу.
    'server/sql/034_line_timer_reset_foreman_master.sql',
    'server/tests/senior-foreman.test.mjs',
    'server/src/change-feed.mjs',
    'server/tests/change-feed.test.mjs',
    'server/tests/change-feed-db.test.mjs',
    'server/src/shift-members-v2.mjs',
    'server/tests/v2-shift-members-db.test.mjs',
    'server/tests/v2-shift-access.test.mjs',
    'server/tests/db-test-manifest.mjs',
    'working-test/source/core/21-nas-runtime.js',
    'working-test/source/core/44-shift-management.js',
    'working-test/source/core/44-shift-management.test.mjs',
    'working-test/source/core/39-line-calm.test.mjs',
    'docs/superpowers/specs/2026-11-23-parallel-shifts-design.md',
    'server/src/line-rules.mjs',
    'server/src/line-store.mjs',
    'server/src/line-store-v2.mjs',
    'server/src/shift-access-v2.mjs',
    'server/src/identity-rules.mjs',
    'server/src/shift-trucks-v2.mjs',
    'server/src/auxiliary-store.mjs',
    'server/tests/line-rules.test.mjs',
    'docs/opyt-oshibok.md',
    # 1.10.19: перенос материала с Линии по направлениям рейсов (тест домена).
    'tests/tabel-v2/direction-materials.test.mjs',
    # 1.10.20: клиент доставки изменений — разбор SSE, since, переподключение,
    # сторож тишины, объединение пачки и откат по флагу (без браузера).
    'tests/changefeed',
    'tests/changefeed/change-stream.test.mjs',
    # 1.10.21: предупреждение о смене материала/направления при охвате
    # «Все за сегодня» — список уже сделанных рейсов и подтверждение.
    'tests/direction/material-change-warning.test.mjs',
    'tests/global/button-no-select-browser.py',
    # 1.10.22: закрытие смены — материалы с Линии не теряются (маркер live без
    # ячеек не блокирует закрытие; перенос восстанавливается из архива).
    'tests/tabel-v2/line-close.test.mjs',
    # 1.11.0: приветственный экран «Лобби» и заявки на вход в смену,
    # передача хозяина смены, серверные модули и миграция 035.
    'working-test/source/core/50-lobby.js',
    'working-test/source/core/50-lobby.test.mjs',
    'server/sql/035_shift_join_requests.sql',
    'server/src/shift-join-v2.mjs',
    'server/src/shift-lobby-rules.mjs',
    'server/src/shift-owner-columns.mjs',
    'server/tests/shift-lobby-rules.test.mjs',
    'server/tests/v2-shift-join-db.test.mjs',
    # Этап 2 «Кто сейчас онлайн»: миграция 036, правила присутствия и серверный
    # фильтр наблюдателя в играх (решение владельца 30.11.2026).
    'server/sql/036_user_presence.sql',
    'server/src/presence-rules.mjs',
    'server/src/presence-v2.mjs',
    'server/src/game-visibility.mjs',
    'server/sql/037_lobby_sections.sql',
    'server/src/lobby-sections-rules.mjs',
    'server/src/lobby-sections-v2.mjs',
    'server/tests/presence-rules.test.mjs',
    'server/tests/game-visibility.test.mjs',
    'server/tests/v2-presence-db.test.mjs',
    'server/tests/lobby-sections-rules.test.mjs',
    'server/tests/v2-lobby-sections-db.test.mjs',
    # 1.17.7: права хозяина смены (решения владельца 01.12.2026) — набор
    # `shift_owner` только в своей смене, личные права участника, передача
    # хозяйства и пустой листочек ГАИ для чужой смены.
    'server/sql/038_shift_owner_rights.sql',
    'server/src/shift-member-rights-v2.mjs',
    'server/src/archive-gai-mask.mjs',
    'server/tests/v2-shift-member-rights-db.test.mjs',
    'server/tests/archive-gai-mask.test.mjs',
    # 1.17.7: изменённые серверные файлы этой задачи — сессия отдаёт набор
    # хозяина, архив маскирует чужие ГАИ, чтение линии/присутствия знает
    # хозяина, права считаются по смене, новый отказ `member-not-found`.
    'server/src/identity-store.mjs',
    'server/src/identity-rules.mjs',
    'server/src/shift-access-v2.mjs',
    'server/src/archive-read.mjs',
    'server/src/archive-store.mjs',
    'server/src/line-read.mjs',
    'server/src/presence-rules.mjs',
    'server/src/presence-v2.mjs',
    'server/src/v2-errors.mjs',
    'server/src/v2-router.mjs',
    'server/tests/db-test-manifest.mjs',
    'server/tests/db-test-discovery.test.mjs',
    # 1.12.0: лобби — первый экран, экран «Кто сейчас онлайн», единый вид окон.
    'working-test/source/core/51-online.js',
    'working-test/source/core/51-online.test.mjs',
    'working-test/source/core/50-lobby-first-screen.test.mjs',
    'working-test/source/core/modal-style.test.mjs',
    # 1.13.0: настройка лобби «раздел × роль», свои цепочки плиток, «← Лобби».
    'working-test/source/core/52-lobby-settings.js',
    'working-test/source/core/52-lobby-settings.test.mjs',
    'working-test/source/core/53-lobby-routes.js',
    'working-test/source/core/53-lobby-routes.test.mjs',
    # 1.17.19: строка состояния табеля (жалоба №3) и комментарий владельца к
    # жалобе — миграция 047, операция bug.comment и её серверный тест. Файлы
    # working-test/ разрешены префиксом, здесь только серверные.
    'server/sql/047_bug_owner_notes.sql',
    'server/tests/bug-comment.test.mjs',
    'server/src/bug-events.mjs',
    # 1.17.24: скачанная сборка включается сама (жалоба №13) — браузерная
    # проверка в настоящем Chromium: старая сборка открыта, сайт подменяется
    # новой, приложение обязано перейти на неё без действий пользователя.
    'tests/pwa/working-test-auto-apply-browser.py',
    # 1.17.25: поле ввода чата уходило под полосу открытых смен (найдено на
    # живом канале 1.17.24: с телефона нельзя было нажать «Отправить»).
    # Браузерная проверка чата дополнена этим сценарием, модульный тест
    # раскладки стережёт правило CSS — оба про сам дефект, не про новую функцию.
    'tests/chat/chat-browser.py',
    # 1.17.25–1.17.26: описание проекта дополнено тем, как теперь проверяется
    # раскладка чата (полоса смен и выросшая шапка).
    'docs/project-context.md',
    # 1.17.27: уведомления чата на Android не приходили, хотя кнопка показывала
    # «включено»: подписка на сервере терялась, а клиент её не восстанавливал.
    # Правка серверной рассылки (removed в ответе, хост push-сервиса в журнале)
    # и её теста — это исправление дефекта, а не новая функция.
    'server/src/chat-push.mjs',
    'server/tests/chat-push.test.mjs',
    # Миграция «мёртвая подписка»: аддитивная колонка dead_at, чтобы сервер не
    # прятал отвергнутую подписку, а клиент мог её пересоздать.
    'server/sql/050_chat_push_dead.sql',
    'server/tests/migration-registry.test.mjs',
    # Браузерная проверка чата: ждала несуществующий флаг permsReady и держала
    # три assert-а в скобках (Python считал их кортежем — проверка не работала).
    'tests/chat/chat-browser.py',
    # Тесты хранилища и маршрутов чата теперь доводят схему до 050 и проверяют
    # регистр миграций с новой записью.
    'server/tests/chat-store.test.mjs',
    'server/tests/chat-http.test.mjs',
    # Симлинк на общий node_modules для локальных прогонов серверных тестов:
    # шаблон node_modules/ ловит только настоящие каталоги.
    '.gitignore',
    # Окно чата (решение владельца 02.12.2026): вкладка чата стала окном,
    # которое вылетает из плавающей иконки. Модуль окна и его тесты, плюс
    # тесты открытия и раскладки чата из этой же задачи, дизайн и план.
    'working-test/source/features/chat-window.js',
    'working-test/source/features/chat-window.test.mjs',
    'working-test/source/features/chat-open.test.mjs',
    'working-test/source/features/chat-layout.test.mjs',
    'docs/superpowers/specs/2026-12-02-chat-window-design.md',
    'docs/superpowers/plans/2026-12-02-chat-window.md',
    # Автоловля ошибок, уведомление о выпуске и счётчик задач на кнопке 🐞
    # (задача 2026-12-02). Новые файлы: миграция 051 (отпечатки ошибок и очередь
    # push), серверный sink ошибок, очередь уведомлений, их юнит-корни и
    # браузерная проверка. Изменённые серверные и служебные файлы: правка
    # маршрутов, ленты событий, разборщика и интегратора пачек, реестра
    # миграций и двух тестов реестра/обнаружения корней.
    'server/sql/051_errors_and_push.sql',
    'server/src/error-sink.mjs',
    'server/src/bug-push.mjs',
    'server/tests/error-sink.test.mjs',
    'server/tests/bug-push.test.mjs',
    'server/tests/db-test-manifest.mjs',
    'server/tests/db-test-discovery.test.mjs',
    'server/scripts/isolated-db/legacy-guards.mjs',
    'server/package.json',
    'tests/global/bug-auto-errors-browser.py',
    # Жалоба №14 (решение владельца 02.12.2026): вопрос службы владельцу виден
    # в карточке жалобы и отвечается из админки — браузерная проверка.
    'tests/global/bug-owner-question-browser.py',
    # Служба жалоб больше не задаёт вопросов человеку (жалоба №14, решение
    # владельца 02.12.2026): заголовок события «ждёт вашего решения» приходит
    # через карточку жалобы, а лента получает свой заголовок.
    'tools/bug-stages.mjs',
    # 1.17.31/1.17.33: жалоба №14 — закрытие смены упиралось в 409 «tabel-not-ready».
    # Служебный тест обновления табеля убирал за собой ВСЕ записи и включатель
    # табеля на тестовой базе канала, после чего сервер отказывал в любой
    # записи. Уборка теперь снимает только свои строки и отказывается работать
    # на живой базе; клиент показывает код отказа сервера словами.
    'server/scripts/prepare-test-refresh.mjs',
    'server/tests/refresh-source.test.mjs',
    'tests/tabel-v2/store-rebase-after-restore.test.mjs',
    # 1.17.42: «План на будущее» — галочка в окне 🐞, один растущий список
    # пожеланий, карточка в админке и «Приступить». Браузерная проверка
    # собранной страницы: вид plan, карточка пунктов и операция plan.start.
    'tests/global/bug-plan-browser.py',
    # Жалоба №15 (02.12.2026): надпись «ТТН забрал» на карточке гасла вместе с
    # контейнером. Проверка считает накопленную прозрачность по родителям, а не
    # только собственную прозрачность надписи.
    'tests/direction/card-dim-browser.py',
    # 1.17.47: значок push-уведомления — белый силуэт самосвала на прозрачном
    # фоне вместо цветной иконки (Android превращал её в белый квадрат).
    # Значок рисуется одной командой из общей формы: SVG для сайта и PNG
    # (96/192/512) для телефона не могут разойтись.
    'tools/make-push-badge-icon.py',
    'tests/pwa/push-badge-browser.py',
    '.github/workflows/working-test-browser-acceptance.yml',
    # 1.17.50: ручной запуск пачки готовых жалоб одной сессией (решение
    # владельца 04.12.2026). Заявка в базе (миграция 056), маршруты
    # /api/v1/bugs/run, сторож на хосте с таймером, блок в админке с галочкой
    # «сразу выпустить», юнит- и браузерная проверки.
    'server/sql/056_bug_runs.sql',
    # 1.17.55 (жалоба №19, 04.12.2026): кнопок «Конфликты» и «Обновить»
    # в шапке нет; конфликт показывается сам окном с читаемыми различиями,
    # «Позже» возвращает его через пять минут.
    'working-test/tabel-v2/conflict-view.mjs',
    'working-test/tabel-v2/workspace.mjs',
    'working-test/source/core/tabel-status-line.test.mjs',
    'tests/tabel-v2/conflict-reminder.test.mjs',
    'tests/tabel-v2/shift-scroll-browser.cjs',
    # 1.17.54 (жалобы №12–18, 04.12.2026): один чат на все жалобы
    # (миграция 057), push называет версию, старые released закрываются
    # подтверждённым выпуском, сводка стала единым центром управления.
    'server/sql/057_bug_single_chat.sql',
    'server/src/bug-service-state.mjs',
    'server/tests/bug-service-state.test.mjs',
    'server/scripts/isolated-db/legacy-guards.mjs',
    'server/tests/migration-registry.test.mjs',
    'working-test/source/core/56-push-click-routing.test.mjs',
    'working-test/source/service-worker.js',
    'working-test/source/styles/bug-report.css',
    'working-test/source/features/bug-report-admin.js',
    'working-test/source/features/bug-report-admin-status.test.mjs',
    # 1.17.63 (жалобы №35–40, 04.12.2026): верх админки компактнее — итог и ход
    # работы внутри блока запуска, метки сверху карточки, чекбокс внутри неё,
    # спойлер «Подробнее» и прокручиваемые плитки.
    'working-test/source/features/bug-report-admin-compact.test.mjs',
    # Жалоба №40: ряд разделов админки стал одной прокручиваемой строкой.
    'working-test/source/features/admin-compact.js',
    # 1.17.64 (жалобы №41–43, 04.12.2026): браузерные проверки сводки больше не
    # ищут секции-категории — сводка стала одним списком карточек по статусам.
    'tests/global/bug-report-browser.py',
    'tests/global/bug-admin-layout-browser.py',
    # 1.17.64: зависшую смену закрывает её хозяин, сводка — карточки по
    # статусам, у статуса «в работе» крутится обводка.
    'tests/global/shift-close-owner-browser.py',
    # 1.17.65 (жалобы №44–45, 04.12.2026): полоса «Последнее действие»
    # обновляется сразу после «Приехал», «Погрузка» и «ТТН», а у статуса
    # «обдумывается» крутится обводка прогресса.
    'tests/global/ticker-live-browser.py',
    'working-test/source/core/ticker-live-refresh.test.mjs',
    'working-test/source/core/shift-close-owner.test.mjs',
    'working-test/source/features/bug-report-admin-flat.test.mjs',
    'working-test/source/features/release-history.js',
    'working-test/source/features/working-test-release.js',
    'working-test/source/shell.html',
    'working-test/source/core/00-config-state.js',
    'working-test/source/core/console-log.test.mjs',
    'working-test/synology/session-client.mjs',
    'tools/bug-batch.mjs',
    'tools/bug-batch.test.mjs',
    'tools/bug-pack.mjs',
    'tools/bug-pack.test.mjs',
    'tools/bug-work.mjs',
    'tools/bug-work.test.mjs',
    # 1.17.62 (жалобы №30–31, 04.12.2026): переиспользуемый чат «Жалобы
    # самосвалы» держит outcome от прошлого запуска — проверка, что работающая
    # сессия не считается завершённой, и итог принимается только по итоговому
    # блоку.
    'tools/bug-session-contract.test.mjs',
    'tools/verify-working-test.py',

    'server/src/bug-runs.mjs',
    'server/src/index.mjs',
    'server/tests/bug-runs.test.mjs',
    'server/tests/bug-runs-db.test.mjs',
    'server/tests/migration-registry.test.mjs',
    'tools/bug-pack.mjs',
    'tools/bug-pack.test.mjs',
    'tools/bug-work.mjs',
    'tools/systemd/samosval-bug-pack.service',
    'tools/systemd/samosval-bug-pack.timer',
    'tests/global/bug-pack-browser.py',
    # 1.17.50: блок запуска добавил в админку отключённую кнопку, которая не
    # входит в порядок Tab; проверка ленты теперь отбрасывает `disabled`, иначе
    # Tab от соседней кнопки уходил не к заголовку итерации.
    'tests/global/bug-batch-browser.py',
    # 1.17.51: пять жалоб от 04.12.2026 одной задачей — кнопка «Выход» в чате и
    # сворачивание окна без «эха» тапа, читаемая кнопка .btn-primary, понятная
    # причина 409 при удалении из корзины. Браузерная проверка собранной
    # страницы: кнопка «Выход», отсутствие чата в нижнем меню, цикл
    # открыл/закрыл/открыл, фон главной кнопки и текст отказа корзины.
    'tests/global/chat-exit-409-browser.py',
    # 1.17.53 (жалоба №11, 04.12.2026): «Выпустить» действительно запускает
    # публикацию, а «выпущено» пишется только после сверки с живым каналом.
    # Проверка счётчиков на настоящей базе: «Выпущено» — только подтверждённые
    # публикации, запрос выпуска считается отдельно.
    'server/tests/bug-store-events.test.mjs',
    # 1.17.61 (жалоба №29, 04.12.2026): компактная админка жалоб. Браузерная
    # проверка собранной страницы 393×852: три управления в одну строку, сводка
    # вплотную к блоку запуска, один блок чисел без повторов, «План на будущее»
    # категорией, панель выбора только при выборе и одной строкой.
    'tests/global/bug-admin-layout-browser.py',
    # 1.17.67 (жалобы №47–51, 04.12.2026): скриншот в окне жалобы (058 не
    # нужен, это правило сервера), очередь следующей пачки (миграция 058),
    # откат тестовой версии без нейросети (миграция 059, модуль сервера и
    # служба на хосте) — всё это новые файлы задачи.
    # Браузерная проверка статусов и «Прошлых версий» (жалобы №47–50).
    'tests/global/bug-status-rollback-browser.py',
    'server/sql/058_bug_runs_queue.sql',
    'server/sql/059_release_rollback.sql',
    'server/src/release-rollback.mjs',
    'server/tests/release-rollback.test.mjs',
    'tools/rollback-release.mjs',
    'tools/rollback-release.test.mjs',
    # Жалобы 2.0 (задача 5 плана 2026-12-05): один хвост выпуска вместо ручных
    # шагов — публикация канала перенесена в репозиторий, скрипт выпуска и тест.
    'tools/publish-working-test.py',
    'tools/bug-release.mjs',
    'tools/bug-release.test.mjs',
    # Жалобы 2.0: проверка рабочего места перед выпуском, режим службы
    # (миграция 060, чтение/запись настройки, тест) и автозапуск пачки.
    'tools/bug-preflight.mjs',
    'tools/bug-preflight.test.mjs',
    'tools/bug-mode.test.mjs',
    'server/sql/060_bug_mode.sql',
    # Жалобы 2.0: браузерная проверка переключателя «2.0 / 1.0» в админке.
    'tests/global/bug-mode-browser.py',
    # 1.17.69 (жалоба №52, 05.12.2026): «Указать на объект» сдвигало экран
    # вправо и вниз — снимок снимался с листа A4 и с повторным запуском
    # анимации вкладки. Браузерная проверка собранной страницы 393×852:
    # картинка совпадает с экраном (сверху и после прокрутки), штрих ложится
    # под палец, «тяжёлый» экран не теряет снимок.
    'tests/global/bug-report-shot-browser.py',
    # 1.17.73 (жалоба №61, 05.12.2026): масштаб таблицы двумя пальцами.
    # Браузерная проверка собранной страницы 393×852: щипок увеличивает и
    # уменьшает саму таблицу, страница не масштабируется, один палец
    # прокручивает, тап по ячейке после жеста работает.
    'tests/global/tabel-pinch-zoom-browser.py',
    # 1.17.75 (05.12.2026): фоновый разбор жалоб — миграция 061, модуль задания
    # и разбора ответа, тест чистых функций (без базы и сети).
    'server/sql/061_bug_preanalysis.sql',
    'tools/bug-analysis.mjs',
    'tools/bug-analysis.test.mjs',
    # 05.12.2026 (жалоба владельца «не включается автоматический разбор»):
    # разбор шёл, но в свёрнутой карточке было видно только «проверена».
    # Браузерная проверка метки разбора в списке и причины в раскрытой карточке.
    'tests/global/bug-analysis-badge-browser.py',
    # 1.17.78 (жалоба №69, 05.12.2026): «поле ввода постоянно теряет фокус» —
    # список перерисовывается каждые 5 секунд. Браузерная проверка собранной
    # страницы 393×852: текст, фокус и курсор переживают два тика опроса.
    'tests/global/bug-admin-editor-focus-browser.py',
    # 05.12.2026 (решение владельца): разбор жалоб идёт в пяти постоянных
    # чатах, а не в новом чате на каждую жалобу. Новая таблица id чатов
    # (миграция 062), модуль постоянных чатов и его тест; заодно убран второй
    # значок в push-уведомлении (работа в тех же файлах пачки и разбора).
    'server/sql/062_bug_chat_sessions.sql',
    # 1.17.83 (жалоба №75, 06.12.2026): «выпускать тестовую версию сразу» —
    # постоянная настройка в настройках службы, а не галочка одной сессии.
    'server/sql/063_bug_auto_release.sql',
    'server/scripts/isolated-db/legacy-guards.mjs',
    'tools/bug-chats.mjs',
    'tools/bug-chats.test.mjs',
    # 1.17.85 (жалобы №80–82, 06.12.2026): уведомления чата и жалоб в APK и
    # авто-жалоба при обрыве связи. Причины: SSE cancel() оставлял
    # unhandledrejection; серверный курсор чата терял микросекунды; APK читал
    # несуществующие поля ответа (created_at вместо at, snake_case вместо
    # camelCase). Правки, их тесты и журнал уроков.
    'working-test/synology/change-stream.mjs',
    'tests/changefeed/change-stream.test.mjs',
    'server/src/chat-store.mjs',
    'server/tests/chat-store.test.mjs',
    'android/app/src/main/java/pro/iluxa/samosvaltest/NotifyService.kt',
    'android/app/src/main/java/pro/iluxa/samosvaltest/ShellSession.kt',
    'tests/android/shell.cjs',
    # 1.17.86 (жалобы №83–84, 06.12.2026): итог массового действия — в верхнем
    # блоке; выпуск не зависает (служба доводит владельца слота выпуска и
    # закрывает застой с причиной); миграция 063 доведена до живой базы, чтобы
    # галочка «выпускать сразу» сохранялась.
    'tools/bug-pack.mjs',
    'tools/bug-pack.test.mjs',
    # 1.17.87 (жалоба №85, 06.12.2026): после возврата APK из фона «нет связи»,
    # 401 на все запросы. Причины: страница и служба уведомлений продлевали
    # один сеанс и отзывали пару друг у друга; 401 при продлении молча
    # проглатывался. Миграция 064 (rotated_at), окно повторного продления,
    # принятие пары оболочки, повтор probe с продлением, мост getSession.
    'server/sql/064_session_refresh_grace.sql',
    'server/tests/identity-store.test.mjs',
    'android/app/src/main/java/pro/iluxa/samosvaltest/ShellBridge.kt',
    'tests/global/session-refresh-browser.py',
    # 1.17.89 (жалобы №90–92, 06.12.2026): нажатие на пуш-уведомление ведёт в
    # чат или карточку жалобы; обновление APK показывается само; зависшие
    # «в работе» жалобы возвращаются в «проверено». Правки оболочки, службы
    # жалоб и их проверки.
    'android/app/src/main/java/pro/iluxa/samosvaltest/ApkUpdater.kt',
    'android/app/src/main/java/pro/iluxa/samosvaltest/MainActivity.kt',
    'android/app/src/main/java/pro/iluxa/samosvaltest/UpdateWorker.kt',
    'tools/bug-work.mjs',
    'tools/bug-work.test.mjs',
    'tests/global/push-route-browser.py',
    'tests/global/apk-update-offer-browser.py',
    # 1.17.90 (решение владельца 06.12.2026): закрытый тестовый трек Google
    # Play. Сборка магазина собирается отдельным flavor "play": другой
    # applicationId, без права на установку APK и без самообновления (правило
    # Play «Device and network abuse»), targetSdk 36. Сборка AAB — отдельным
    # инструментом; тестовая сборка канала не меняется.
    'android/app/build.gradle.kts',
    'android/build.gradle.kts',
    'android/gradle/wrapper/gradle-wrapper.properties',
    'android/app/src/play',
    'android/app/src/play/AndroidManifest.xml',
    'android/app/src/main/res/values/strings.xml',
    'tools/build-apk.sh',
    'tools/build-play-aab.sh',
    # 1.17.91 (замечание владельца 06.12.2026): обновление APK не работало —
    # в version.json относительный адрес, а URL("/apk/…") падает. Правки
    # оболочки, публикации, новые проверки (юнит-тесты JVM и браузерные).
    'android/app/src/main/java/pro/iluxa/samosvaltest/Prefs.kt',
    'android/app/src/test',
    'android/app/src/test/java/pro/iluxa/samosvaltest/ApkUpdaterUrlTest.kt',
    'tools/publish-test-app.py',
    'tests/global/apk-settings-browser.py',
    # 1.17.95 (замечание владельца 06.12.2026): музыка и звуки мини-игр «как в
    # Mario» — новый звуковой движок, модуль, автотесты звука и браузерная
    # проверка ползунков, выключателей и реально сыгранных нот.
    'tests/global/arcade-sound-browser.py',
    # 1.17.97 (решение владельца 07.12.2026): новый APK — только при правке
    # оболочки. Отпечаток оболочки, решение публикации, «хвост» выпуска кладёт
    # сборку и на свой сервер, проверка этого правила и путь в обязательном CI.
    'tools/apk-shell-fingerprint.py',
    'tools/bug-release.mjs',
    'tools/bug-release.test.mjs',
    'tests/android/apk-content-only.py',
    # Пояснение для людей о правиле «новый APK — только при правке оболочки».
    # В отпечаток оболочки .md не входит, нового APK не требует.
    'android/README.md',
    # 1.17.98 (жалоба №96, 07.12.2026): смены должны удаляться из корзины архива.
    # Сервер: purge серии перестал быть отказом и сдвигает размещение каталога,
    # не стирая ревизии и аудит. Тест сервера и браузерная проверка корзины.
    'server/src/archive-store.mjs',
    'server/tests/archive-consumers-latest.test.mjs',
    'tests/global/archive-trash-browser.py',
    # 1.17.100 (жалоба №97, 07.12.2026): «Работа локально» не должна залипать,
    # когда WebView ошибочно сообщает «нет сети», а сервер отвечает. Браузерная
    # проверка собранной страницы и её подключение к обязательному приёму CI.
    'tests/global/link-self-heal-browser.py',
    '.github/workflows/working-test-browser-acceptance.yml',
    # 1.17.106 (жалоба №101, 10.12.2026): два оператора в одной смене — полоса
    # «Последнее действие» обновлялась, а карточки самосвалов замирали из-за
    # одностороннего замка перерисовки. Браузерная проверка собранной страницы:
    # после сбоя перерисовки чужое действие снова доходит до карточек.
    'tests/global/line-refresh-two-operators-browser.py',
    # 1.17.101 (07.12.2026): приложение само восстанавливается после падения
    # движка страницы. Правило восстановления вынесено в отдельный файл, чтобы
    # его проверяли обычные JVM-тесты без телефона: пороги автоматического
    # повтора, экран ручного восстановления, запрет очистки данных. Само
    # восстановление проверено на настоящем телефоне (настоящее падение
    # renderer через Chrome DevTools Protocol).
    'android/app/src/main/java/pro/iluxa/samosvaltest/WebViewRecoveryPolicy.kt',
    'android/app/src/test/java/pro/iluxa/samosvaltest/WebViewRecoveryPolicyTest.kt',
    # 1.17.102 (жалобы №97 и №98, 08.12.2026): редкий 502 на heartbeat —
    # таймауты сервера согласованы с keepalive Caddy; загрузка файла в чат при
    # недоступном каталоге отвечает 503 chat-files-unavailable и понятной
    # фразой, а образ сам назначает владельца тома файлов.
    'server/src/http-timeouts.mjs',
    'server/tests/http-timeouts.test.mjs',
    'server/src/chat-files.mjs',
    'server/src/index.mjs',
    'server/tests/chat-files.test.mjs',
    'server/tests/chat-http.test.mjs',
    'server/tests/db-test-manifest.mjs',
    'server/tests/db-test-discovery.test.mjs',
    'server/Dockerfile',
    'docs/opyt-oshibok.md',
    # 1.17.103 (жалоба №99, 09.12.2026): в APK пропала длинная вибрация при
    # удержании кнопок Линии. Причина — оболочка не просила право VIBRATE, и
    # Android WebView молча глотал navigator.vibrate(). Право добавлено в
    # манифест, длительность импульса удержания — в настройках «Вибрация».
    'android/app/src/main/AndroidManifest.xml',
    # 1.17.104 (жалоба №100, 10.12.2026): авто-жалоба «GET /api/v1/tabel/records
    # → нет ответа» заводилась по паре мгновенных отказов в разные моменты.
    # Теперь нужен третий отказ подряд. Браузерная проверка собранной страницы
    # добавляет этот случай к правилам автосбора ошибок.
    'tests/global/bug-auto-errors-browser.py',
    'tools/verify-working-test.py',
    # Аудит 106, пункт 6 (13.12.2026): сохранение PNG/CSV проверяет РЕЗУЛЬТАТ
    # записи. Оболочка отвечает JSON, страница его читает; отказ, ошибка чтения,
    # пустой файл и старая оболочка больше не выглядят как «Сохранено».
    'tests/android/save-file.cjs',
    # Аудит 106, пункт 50 (19.12.2026): обязательный замер «Линии» 10×10 и 30×20
    # перед выпуском и отказ при регрессии. Инструмент, снятый им же отчёт
    # кандидата (образец для самопроверки отказов) и его подключение к
    # обязательному workflow.
    'tools/perf-renderline.py',
}


# Отчёт обязательного замера «Линии» разрешается ровно одним путём — под
# ТЕКУЩУЮ версию из REQUIRED_VERSION (а не под записанный когда-то 1.17.107):
# при штатном обновлении версии новый отчёт обязан проходить без правки
# списка. Весь каталог образцов не открывается: старый, соседний или
# произвольно названный отчёт того же вида должен отказывать (второе ревью
# 647c5105, замечание 19.12.2026). Поведение закреплено самопроверкой
# git_baseline_self_test.
def report_fixture_rel(version):
    return 'tests/global/fixtures/perf-renderline-%s.json' % version


def allowed_new_files():
    return ALLOWED_NEW_FILES | {report_fixture_rel(REQUIRED_VERSION)}


# Планы и дизайн-документы задачи тоже живут в репозитории и не являются
# изменением продукта.
ALLOWED_NEW_PREFIXES = ('working-test/', 'docs/superpowers/')

# Проект собирается и тестируется на Node 22 (см. .github/workflows и
# server/Dockerfile). На более старом Node часть тестов не запускается:
# например, глобальный crypto появился только в Node 19. Если локальный node
# старее, укажите совместимый бинарник через SAMOSVAL_NODE_BIN.
NODE_BIN = os.environ.get('SAMOSVAL_NODE_BIN', 'node')

failures = []
notes = []
skipped = []
passed = []


def fail(section, message):
    failures.append((section, message))


def note(message):
    notes.append(message)


def skip(section, message):
    skipped.append((section, message))


def read(path):
    return path.read_text(encoding='utf-8', errors='replace')


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def rel(path):
    try:
        return str(path.relative_to(ROOT))
    except ValueError:
        return str(path)


def run_section(name, fn, *args):
    before = len(failures)
    try:
        fn(*args)
    except Exception as error:  # сама проверка не должна падать молча
        fail(name, 'внутренняя ошибка проверки: %s: %s' % (type(error).__name__, error))
    if len(failures) == before:
        passed.append(name)


def child_env():
    import os
    env = dict(os.environ)
    env['PYTHONDONTWRITEBYTECODE'] = '1'
    return env


# ---------- снимок исходников и vendor-библиотек ----------

def runtime_sources():
    files = []
    if not SOURCE_DIR.is_dir():
        return files
    for path in sorted(SOURCE_DIR.rglob('*')):
        if not path.is_file() or path.suffix.lower() not in ('.js', '.mjs', '.css', '.html'):
            continue
        parts = path.relative_to(SOURCE_DIR).parts
        if 'tests' in parts or 'build' in parts:
            continue
        files.append(path)
    return files


def runtime_texts(sources):
    return [(rel(path), read(path)) for path in sources]


def vendor_whitelist():
    """Неизменяемые сторонние библиотеки: явный список существующих файлов с хешем.

    Разрешено ссылаться только на эти файлы и только если их содержимое не
    изменилось. Любой другой общий файл test-app/ остаётся нарушением.
    """
    result = {}
    vendor = ROOT / 'test-app' / 'vendor'
    if not vendor.is_dir():
        return result
    for path in sorted(vendor.rglob('*')):
        if path.is_file():
            result['./' + str(path.relative_to(ROOT))] = sha256(path)
    return result


VENDOR = vendor_whitelist()


def shared_test_app_refs(text):
    """Ссылки на общий test-app/ вне разрешённого vendor-списка."""
    bad = []
    for match in re.finditer(r'\./test-app/([^"\'\s)]+)', text):
        url = './test-app/' + match.group(1)
        if url in VENDOR:
            continue
        bad.append(url)
    return bad


# ---------- 1. вход и версия ----------

def check_entry(entry_text, build_id):
    meta = re.search(r'<meta\s+name="working-test-version"\s+content="([^"]*)"', entry_text)
    if not meta:
        fail('вход/версия', 'в index-working-test.html нет meta name="working-test-version"')
    elif meta.group(1) != REQUIRED_VERSION:
        fail('вход/версия', 'meta working-test-version = %r, ожидалось %r'
             % (meta.group(1), REQUIRED_VERSION))
    header = re.search(r'class="version-text"[^>]*>([^<]*)<', entry_text)
    if not header:
        fail('вход/версия', 'в шапке входа нет элемента class="version-text"')
    else:
        visible = ' '.join(header.group(1).split())
        if not re.search(r'\b' + re.escape(REQUIRED_VERSION) + r'\b', visible):
            fail('вход/версия', 'видимая шапка %r не содержит версию %r'
                 % (visible, REQUIRED_VERSION))
    if 'name="test-app-version"' in entry_text:
        fail('вход/версия', 'вход использует meta test-app-version: релиз не отделён от тестового')
    build_meta = re.search(r'<meta\s+name="working-test-build"\s+content="([^"]*)"', entry_text)
    if not build_meta:
        fail('вход/версия', 'нет meta working-test-build: pwa не сможет определить сборку')
    elif build_id and build_meta.group(1) != build_id:
        fail('вход/версия', 'meta working-test-build %r не совпадает с версией манифеста %r'
             % (build_meta.group(1), build_id))
    provider = re.search(r'<meta\s+name="test-data-provider"\s+content="([^"]*)"', entry_text)
    if provider:
        value = provider.group(1).strip().lower()
        if value != 'firebase':
            fail('firebase/поставщик', 'test-data-provider = %r; разрешён только firebase'
                 % provider.group(1))
    if 'ubuntu-candidate' in entry_text:
        fail('firebase/поставщик', 'во входе остался маркер ubuntu-candidate')
    placeholder = re.search(r'<!--\s*[A-Z-]*MODULE:[^>]*-->', entry_text)
    if placeholder:
        fail('модули/порядок', 'во входе остался неразвёрнутый маркер модуля: %s'
             % placeholder.group(0).strip())
    manifest_link = re.search(r'<link\s+rel="manifest"\s+href="([^"]*)"', entry_text)
    if not manifest_link:
        fail('manifest/pwa', 'во входе нет <link rel="manifest">')
    elif manifest_link.group(1) != './manifest-working-test.webmanifest':
        fail('manifest/pwa', 'вход ссылается на чужой манифест: %s' % manifest_link.group(1))


# ---------- 2. модуль релиза и история (строго известные места) ----------

def check_release_sources():
    version_field = re.compile(r"version\s*:\s*'([^']+)'")
    if not RELEASE_MODULE.is_file():
        fail('релиз/история', 'нет модуля релиза %s' % rel(RELEASE_MODULE))
    else:
        versions = version_field.findall(read(RELEASE_MODULE))
        if REQUIRED_VERSION not in versions:
            fail('релиз/история', '%s не объявляет version: %r'
                 % (rel(RELEASE_MODULE), REQUIRED_VERSION))
        else:
            note('модуль релиза %s содержит version: %r'
                 % (rel(RELEASE_MODULE), REQUIRED_VERSION))
    if not HISTORY_MODULE.is_file():
        fail('релиз/история', 'нет модуля истории %s' % rel(HISTORY_MODULE))
        return
    history_text = read(HISTORY_MODULE)
    # Заголовок модуля `window.WORKING_TEST_RELEASE` повторяет номер версии и не
    # является записью истории: считаем версии только внутри массива releases.
    releases_match = re.search(r'const\s+releases\s*=\s*\[', history_text)
    if not releases_match:
        fail('релиз/история', '%s не содержит массива releases' % rel(HISTORY_MODULE))
        return
    versions = version_field.findall(history_text[releases_match.end():])
    if not versions:
        fail('релиз/история', '%s не содержит записей version' % rel(HISTORY_MODULE))
        return
    if versions[0] != REQUIRED_VERSION:
        fail('релиз/история', 'первая запись истории %s: %r, ожидалось %r'
             % (rel(HISTORY_MODULE), versions[0], REQUIRED_VERSION))
        return
    if versions.count(REQUIRED_VERSION) != 1:
        fail('релиз/история', 'версия %r встречается в истории %d раз(а), нужна ровно первая запись'
             % (REQUIRED_VERSION, versions.count(REQUIRED_VERSION)))
    if len(versions) < 2:
        note('история %s содержит только запись %r'
             % (rel(HISTORY_MODULE), REQUIRED_VERSION))


# ---------- 3. состав, порядок модулей и точное совпадение сборки ----------

def load_modules():
    if not MODULES_JSON.is_file():
        return None
    try:
        model = json.loads(read(MODULES_JSON))
    except json.JSONDecodeError as error:
        fail('модули/порядок', '%s не разбирается: %s' % (rel(MODULES_JSON), error))
        return None
    if not isinstance(model.get('modules'), list) or not model['modules']:
        fail('модули/порядок', '%s не содержит непустого списка modules' % rel(MODULES_JSON))
        return None
    return model


def module_body(module):
    """Тело модуля по правилам сборки: склейка исходников или части патча."""
    result = []
    if 'parts' in module:
        for part in module['parts']:
            if 'text' in part:
                result.append(part['text'])
                continue
            path = SOURCE_DIR / part['source']
            if not path.is_file():
                fail('модули/порядок', 'часть патча отсутствует: %s' % part['source'])
                return None
            code = read(path)
            if part.get('original_literal') and sha256(path) == part.get('sha256'):
                result.append(part['original_literal'])
            else:
                result.append(json.dumps(code, ensure_ascii=False))
        return ''.join(result)
    for source in module.get('sources') or []:
        path = SOURCE_DIR / source
        if not path.is_file():
            fail('модули/порядок', 'нет исходника модуля %r: %s' % (module.get('name'), source))
            return None
        result.append(read(path))
    return ''.join(result)


def build_dir_from_manifest(manifest, build_id):
    """Каталог сборки берётся из манифеста, а не поиском по диску."""
    for record in manifest.get('assets', []):
        url = str(record.get('url', ''))
        marker = '/build/%s/' % build_id
        if marker in url:
            path = (ROOT / url.lstrip('./')).resolve()
            return path.parent
    return WT / 'build' / str(build_id)


def check_modules(entry_text, model, manifest, build_id):
    if model is None:
        fail('модули/порядок', 'нет %s: состав и порядок модулей не подтверждены'
             % rel(MODULES_JSON))
        return
    modules = model['modules']
    names = [m.get('name') for m in modules]
    if any(not isinstance(name, str) or not re.fullmatch(r'[a-z0-9-]+', name) for name in names):
        fail('модули/порядок', 'недопустимое имя модуля: %r' % (names,))
        return
    if len(set(names)) != len(names):
        fail('модули/порядок', 'повторяющиеся имена модулей в модели')
    # состав набора модулей: база совпадает с тестовым релизом, кроме
    # переименования и осознанных отличий 1.7.10: слой патчей удалён
    # (функционал перенесён в модули features/), добавлен модуль связи.
    WT_ONLY_MODULES = {
        'undo-redo', 'analytics-v2', 'reset-hold', 'pretty-confirm',
        'ticker-name', 'nav-sort', 'fix-log-delete', 'anim-speeds',
        'admin-compact', 'nas-connection', 'direction-ui',
        # Отладочная смена аккаунта — только в тестовом канале, в рабочей
        # версии её нет и быть не должно.
        'debug-accounts',
        # Жалобы об ошибке (кнопка 🐞) — решение владельца 01.12.2026: сначала
        # только тестовый канал, в рабочую версию не входят.
        'bug-report-style', 'bug-report', 'bug-report-admin', 'bug-events-view',
        # Общий чат (решение владельца 02.12.2026): сначала тестовый канал,
        # в рабочую версию пока не входит.
        'chat-style', 'chat', 'chat-push', 'chat-bubble',
        # Окно чата (решение владельца 02.12.2026): вкладка вылетает из иконки
        # и сворачивается обратно — тоже только тестовый канал.
        'chat-window',
        # Звук и музыка мини-игр (замечание владельца 06.12.2026): сначала
        # только тестовый канал, в рабочую версию пока не входит.
        'road-arcade-sound',
        # Кнопка Android «Назад» (№33): модуль только тестового канала.
        'back-layer',
    }
    WT_REMOVED_MODULES = {
        'built-in-patches',
        # В канале working-test Firebase SDK не загружается вовсе (см. shell.html),
        # поэтому модули учёта Firebase-трафика к нему не относятся и осознанно
        # отсутствуют: без SDK они нечем измерять трафик.
        'firebase-traffic-hook', 'firebase-traffic-inference', 'firebase-traffic-dashboard',
    }
    if REFERENCE_MODEL.is_file():
        reference = [m.get('name') for m in json.loads(read(REFERENCE_MODEL))['modules']]
        mapped = ['working-test-release' if name == 'test-release' else name for name in reference]
        expected = [n for n in mapped if n not in WT_REMOVED_MODULES]
        only_ref = [n for n in expected if n not in names]
        only_new = [n for n in names if n not in mapped and n not in WT_ONLY_MODULES]
        if only_ref or only_new:
            fail('модули/порядок', 'набор модулей отличается от тестового релиза; '
                 'лишние: %s; отсутствуют: %s' % (only_new or '—', only_ref or '—'))
    seen = set()
    for module in modules:
        if module.get('kind') not in ('script', 'style'):
            fail('модули/порядок', 'модуль %r: неизвестный kind %r'
                 % (module.get('name'), module.get('kind')))
        declared = list(module.get('sources') or [])
        declared += [part['source'] for part in module.get('parts', []) if 'source' in part]
        for source in declared:
            path = (SOURCE_DIR / source).resolve()
            if not path.is_relative_to(SOURCE_DIR.resolve()) or not path.is_file():
                fail('модули/порядок', 'модуль %r: нет исходника %r'
                     % (module.get('name'), source))
            elif source in seen:
                fail('модули/порядок', 'исходник %r объявлен дважды' % source)
            else:
                seen.add(source)
        for part in module.get('parts', []):
            if part.get('source') and part.get('sha256'):
                path = SOURCE_DIR / part['source']
                if path.is_file() and sha256(path) != part['sha256']:
                    fail('модули/порядок', 'часть патча %r: sha256 не совпадает с моделью'
                         % part['source'])
    # порядок подключения во входе
    cursor = 0
    for module in modules:
        name = module.get('name')
        if module.get('kind') == 'style':
            marker = module.get('attributes') or ''
            needle = '<style' + marker
        else:
            needle = '/%s.js"' % name
        position = entry_text.find(needle, cursor)
        if position < 0:
            fail('модули/порядок', 'модуль %r отсутствует во входе или нарушен порядок' % name)
            continue
        cursor = position + len(needle)
        if module.get('kind') == 'script' and entry_text.count(needle) != 1:
            fail('модули/порядок', 'модуль %r подключён во входе более одного раза' % name)
    check_exact_build(entry_text, modules, manifest, build_id)


def check_exact_build(entry_text, modules, manifest, build_id):
    """Точное совпадение сгенерированного HTML и тел модулей с исходниками."""
    if not SHELL.is_file():
        fail('модули/порядок', 'нет оболочки %s: точное совпадение сборки не проверено'
             % rel(SHELL))
        return
    shell = read(SHELL)
    markers = re.findall(r'<!--\s*([A-Z-]*MODULE):([a-z0-9-]+)\s*-->', shell)
    if [name for _, name in markers] != [m['name'] for m in modules]:
        fail('модули/порядок', 'порядок маркеров в %s не совпадает с моделью: %r'
             % (rel(SHELL), [name for _, name in markers]))
        return
    expected = re.sub(r'(<meta name="working-test-build" content=")[^"]*',
                      lambda m: m.group(1) + build_id, shell)
    expected = expected.replace('working-test-version" content="[^"]*"',
                                'working-test-version" content="%s"' % REQUIRED_VERSION)
    build_dir = build_dir_from_manifest(manifest, build_id)
    prefix = None
    match = re.search(r'src="(\./[^"]*/%s/[a-z0-9-]+\.js)"' % build_id, entry_text)
    if match:
        prefix = match.group(1).rsplit('/', 1)[0] + '/'
    if not prefix:
        fail('модули/порядок', 'во входе нет ссылок вида .../build/%s/<module>.js' % build_id)
        return
    for module in modules:
        code = module_body(module)
        if code is None:
            return
        if module.get('kind') == 'style':
            tag = '<style' + (module.get('attributes') or '') + '>' + code + '</style>'
        else:
            file = module['name'] + '.js'
            path = build_dir / file
            if not path.is_file():
                fail('модули/порядок', 'в сборке нет файла модуля: %s' % file)
                return
            if read(path) != code:
                fail('модули/порядок', 'тело сгенерированного модуля не совпадает с исходниками: %s'
                     % file)
            tag = ('<script' + (module.get('attributes') or '')
                   + ' src="' + prefix + file + '"></script>')
        expected = expected.replace('<!-- %s:%s -->' % (markers[0][0], module['name']), tag) \
            if markers else expected
        expected = re.sub(r'<!--\s*[A-Z-]*MODULE:%s\s*-->' % re.escape(module['name']),
                          lambda _m: tag, expected)
    if '<!--' in expected and re.search(r'<!--\s*[A-Z-]*MODULE:', expected):
        fail('модули/порядок', 'в оболочке остались неразвёрнутые маркеры модулей')
        return
    if expected != entry_text:
        first = next((i for i, (a, b) in enumerate(zip(expected, entry_text)) if a != b),
                     min(len(expected), len(entry_text)))
        fail('модули/порядок',
             'сгенерированный вход не совпадает с исходниками (первое расхождение на позиции %d: '
             '%r против %r)' % (first, expected[first:first + 60], entry_text[first:first + 60]))


# ---------- 4. SHA-256 всех ресурсов и build-manifest ----------

def check_hashes(entry_text, manifest, model):
    version = manifest.get('version')
    if not isinstance(version, str) or not re.fullmatch(r'[a-f0-9]{16}', version):
        fail('хеши/манифест', '%s: поле version не 16-значный хеш: %r'
             % (rel(BUILD_MANIFEST), version))
        return
    if 'channel' in manifest and 'working' not in str(manifest['channel']).lower():
        fail('хеши/манифест', 'канал манифеста не относится к working test: %r'
             % manifest['channel'])
    assets = manifest.get('assets')
    if not isinstance(assets, list) or not assets:
        fail('хеши/манифест', 'в манифесте нет списка assets')
        return
    urls = [a.get('url') for a in assets]
    if len(urls) != len(set(urls)):
        fail('хеши/манифест', 'в манифесте повторяются ресурсы')
    # №36: firebase-storage исключён из поставки, его не подключает ни одна
    # страница; app/auth/firestore нужны synology/migration-export.html.
    if './working-test/vendor/firebase-storage-compat-10.8.0.js' in urls:
        fail('хеши/манифест', 'в манифесте остался неиспользуемый firebase-storage-compat')
    for name in ('app', 'auth', 'firestore'):
        if './working-test/vendor/firebase-%s-compat-10.8.0.js' % name not in urls:
            fail('хеши/манифест', 'в манифесте нет firebase-%s-compat, нужного migration-export.html' % name)
    if urls[0] != './index-working-test.html':
        fail('хеши/манифест', 'первый ресурс манифеста %r, ожидался ./index-working-test.html'
             % urls[0])
    seen = set()
    for record in assets:
        url, expected = record.get('url'), record.get('sha256')
        if not isinstance(url, str) or not isinstance(expected, str):
            fail('хеши/манифест', 'некорректная запись ресурса: %r' % (record,))
            continue
        if url.startswith(('./test-app/', 'test-app/')) and url not in VENDOR:
            fail('изоляция', 'манифест ссылается на изменяемый файл test-app/: %s' % url)
        path = (ROOT / url.lstrip('./')).resolve()
        if not path.is_relative_to(ROOT):
            fail('хеши/манифест', 'ресурс вне репозитория: %s' % url)
            continue
        if not path.is_file():
            fail('хеши/манифест', 'ресурс отсутствует: %s' % url)
            continue
        actual = sha256(path)
        if actual != expected:
            fail('хеши/манифест', 'SHA-256 не совпадает: %s' % url)
        if url in VENDOR and VENDOR[url] != actual:
            fail('изоляция', 'vendor-библиотека изменена относительно базовой: %s' % url)
        seen.add(url)
    for ref in cached_references(entry_text):
        if ref not in seen:
            fail('хеши/манифест', 'ресурс входа не учтён в манифесте: %s' % ref)
    build_dir = build_dir_from_manifest(manifest, version)
    if not build_dir.is_dir():
        fail('хеши/манифест', 'нет каталога сборки %s' % rel(build_dir))
    else:
        for path in sorted(build_dir.glob('*.js')):
            url = './' + str(path.relative_to(ROOT))
            if url not in seen:
                fail('хеши/манифест', 'сгенерированный скрипт не учтён в манифесте: %s' % url)
    sw_text = read(SW)
    worker_version = re.search(r"const\s+VERSION\s*=\s*'([^']*)'", sw_text)
    if not worker_version:
        fail('SW', 'в sw-working-test.js нет const VERSION')
    elif worker_version.group(1) != version:
        fail('SW', 'VERSION service worker %r не совпадает с манифестом %r'
             % (worker_version.group(1), version))
    records = re.search(r'^const\s+RECORDS\s*=\s*(\[.*\]);\s*$', sw_text, re.M)
    if not records:
        fail('SW', 'в sw-working-test.js нет одной строки const RECORDS = [...]')
    else:
        try:
            worker_records = json.loads(records.group(1))
        except json.JSONDecodeError as error:
            fail('SW', 'RECORDS не разбирается как JSON: %s' % error)
        else:
            if worker_records != assets:
                fail('SW', 'RECORDS service worker не совпадает с assets манифеста')
    if 'baseline_commit' in manifest and model is not None and 'baseline_commit' in model:
        if manifest['baseline_commit'] != model['baseline_commit']:
            fail('хеши/манифест', 'baseline_commit манифеста не совпадает с моделью модулей')


def cached_references(entry_text):
    """Ресурсы для офлайн-кэша: скрипты, стили, манифест, иконки, медиа.

    Обычные ссылки-переходы (<a href>) сюда не входят: это не кэшируемый ресурс.
    """
    refs = []
    refs += re.findall(r'<script[^>]*\ssrc="(\./[^"]+)"', entry_text)
    refs += re.findall(r'<link[^>]*rel="stylesheet"[^>]*href="(\./[^"]+)"', entry_text)
    refs += re.findall(r'<link[^>]*rel="manifest"[^>]*href="(\./[^"]+)"', entry_text)
    refs += re.findall(r'<link[^>]*rel="(?:icon|apple-touch-icon|shortcut icon)"[^>]*href="(\./[^"]+)"', entry_text)
    refs += re.findall(r'<(?:img|source|video|audio)[^>]*\ssrc="(\./[^"]+)"', entry_text)
    return list(dict.fromkeys(refs))


# ---------- 5. Firebase: проект, поставщик, именованное приложение ----------

def check_firebase(texts):
    joined = '\n'.join(text for _, text in texts)
    if not re.search(r'projectId\s*:\s*["\']%s["\']' % FIREBASE_PROJECT, joined):
        fail('firebase/поставщик', 'в снимке working-test нет projectId: "%s"' % FIREBASE_PROJECT)
    if not re.search(r'authDomain\s*:\s*["\']%s[."\'i]' % FIREBASE_PROJECT, joined):
        fail('firebase/поставщик', 'в снимке нет authDomain проекта %s' % FIREBASE_PROJECT)
    if re.search(r'(projectId|authDomain)\s*:\s*["\']samosval-offline[."\'i]', joined):
        fail('firebase/поставщик', 'в снимке остался проект samosval-offline: версия должна работать с рабочей базой samosval-test')
    if 'ubuntu-candidate' in joined:
        fail('firebase/поставщик', 'в снимке остался маркер ubuntu-candidate')
    if 'autonas' in joined.lower():
        fail('firebase/поставщик', 'в снимке остался маркер autoNAS')


def check_firebase_app_name(sources):
    """С 1.7.10 Firebase SDK в рабочей версии НЕ загружается: приложение
    целиком работает через Ubuntu API. Проверяем инвариант вместо имени
    приложения: ни один исходник не грузит compat-SDK и не вызывает
    initializeApp; флаг FIREBASE_SDK_PRESENT есть и по умолчанию «SDK нет»."""
    texts = runtime_texts(sources)
    joined = '\n'.join(text for _, text in texts)
    if re.search(r'<script[^>]+src="[^"]*firebase[^"]*"', joined):
        fail('firebase/поставщик', 'в снимке осталась загрузка firebase-скрипта (SDK должен отсутствовать)')
        return
    init_calls = []
    for name, text in texts:
        if name.endswith('.test.mjs') or name.endswith('.test.js'):
            continue  # тесты не поставляются в браузер: literal в проверках допустим
        for match in re.finditer(r'initializeApp\s*\(', text):
            depth, cursor, arguments = 0, match.end(), ''
            while cursor < len(text) and len(arguments) < 400:
                char = text[cursor]
                if char in '([{':
                    depth += 1
                elif char in ')]}':
                    if depth == 0:
                        break
                    depth -= 1
                arguments += char
                cursor += 1
            init_calls.append((name, arguments))
    if init_calls:
        for name, arguments in init_calls:
            fail('firebase/поставщик',
                 '%s вызывает initializeApp — в рабочей версии SDK не инициализируется' % name)
        return
    if 'FIREBASE_SDK_PRESENT' not in joined:
        fail('firebase/поставщик',
             'в снимке нет флага FIREBASE_SDK_PRESENT: обращения firebase.* '
             'должны быть защищены явным признаком отсутствия SDK')
    shell = read(SHELL)
    if re.search(r'<script[^>]+src="[^"]*firebase[^"]*"', shell):
        fail('firebase/поставщик', 'shell.html всё ещё грузит Firebase SDK')


# ---------- 6. service worker ----------

def check_service_worker(sw_text, manifest_version):
    prefix = re.search(r"const\s+PREFIX\s*=\s*'([^']*)'", sw_text)
    if not prefix:
        fail('SW', 'в sw-working-test.js нет const PREFIX')
    else:
        value = prefix.group(1)
        if 'working' not in value.lower():
            fail('SW', 'PREFIX %r не помечен как working test' % value)
        if value == OLD_TEST_PREFIX:
            fail('SW', 'PREFIX совпадает с тестовым релизом: %r' % value)
    if not re.search(r"new URL\('index-working-test\.html'\s*,\s*BASE\)", sw_text):
        fail('SW', "в SW нет PAGE = new URL('index-working-test.html', BASE)")
    if not re.search(r'new Set\(\s*RECORDS\.map', sw_text):
        fail('SW', 'ALLOWED не строится из RECORDS')
    if not re.search(r'if\s*\(event\.request\.method\s*!==\s*[\'"]GET[\'"]\)\s*return', sw_text):
        fail('SW', 'в SW нет ограничения только GET-запросами')
    if not re.search(r'url\.origin\s*!==\s*BASE\.origin', sw_text):
        fail('SW', 'в SW нет проверки своего origin (чужие запросы должны проходить мимо кэша)')
    if re.search(r"'\./index\.html'|\"\./index\.html\"", sw_text):
        fail('SW', 'SW упоминает production-страницу index.html')
    if 'index-test.html' in sw_text:
        fail('изоляция', 'SW ссылается на index-test.html')
    complete = re.search(r'const\s+COMPLETE\s*=\s*new URL\(\s*[\'"]([^\'"]+)[\'"]', sw_text)
    if not complete:
        fail('SW', 'в SW нет COMPLETE-маркера завершённой установки')
    elif 'working' not in complete.group(1).lower():
        note('COMPLETE-путь SW: %r' % complete.group(1))
    if not (re.search(r'accepted[^\n]{0,120}skipWaiting', sw_text)
            or re.search(r'skipWaiting[^\n]{0,120}accepted', sw_text)):
        fail('полномочия', 'SW вызывает skipWaiting без явного accepted-подтверждения')
    if not re.search(r'caches\.keys\(\)[^\n]*startsWith\(PREFIX\)', sw_text):
        fail('SW', 'очистка кэшей не ограничена своим PREFIX')
    records = re.search(r'^const\s+RECORDS\s*=\s*(\[.*\]);\s*$', sw_text, re.M)
    if records:
        try:
            for record in json.loads(records.group(1)):
                url = record.get('url', '')
                if url.endswith('/index.html') or url in ('./index.html', './sw.js', './manifest.json'):
                    fail('изоляция', 'SW кэширует production-файл: %s' % url)
        except json.JSONDecodeError:
            pass
    register = None
    for path in runtime_sources():
        text = read(path)
        match = re.search(r'\.register\(\s*[\'"]\./([^\'"]+)[\'"]([^)]*)\)', text)
        if match:
            register = (rel(path), match.group(1), match.group(2))
            break
    if not register:
        fail('SW', 'не найдена регистрация service worker в снимке')
    else:
        where, script, options = register
        if script != 'sw-working-test.js':
            fail('SW', '%s регистрирует чужой worker: %s' % (where, script))
        scope = re.search(r'scope\s*:\s*[\'"]([^\'"]+)[\'"]', options)
        if scope and scope.group(1) not in ('./', './index-working-test.html'):
            fail('SW', 'scope регистрации %r выходит за пределы working test' % scope.group(1))


# ---------- 7. собственные manifest/pwa/icons ----------

def check_webmanifest(manifest_text):
    try:
        data = json.loads(manifest_text)
    except json.JSONDecodeError as error:
        fail('manifest/pwa', 'manifest-working-test.webmanifest не разбирается: %s' % error)
        return
    if data.get('id') != './index-working-test.html':
        fail('manifest/pwa', 'id манифеста %r, ожидался ./index-working-test.html' % data.get('id'))
    if data.get('start_url') != './index-working-test.html':
        fail('manifest/pwa', 'start_url %r, ожидался ./index-working-test.html' % data.get('start_url'))
    if data.get('scope') not in ('./', './index-working-test.html'):
        fail('manifest/pwa', 'scope %r выходит за пределы working test' % data.get('scope'))
    title = (str(data.get('name', '')) + ' ' + str(data.get('short_name', ''))).lower()
    if 'тест' not in title and 'working' not in title:
        fail('manifest/pwa', 'имя манифеста не отмечает тестовый характер: %r' % data.get('name'))
    icons = data.get('icons')
    if not isinstance(icons, list) or not icons:
        fail('manifest/pwa', 'в манифесте нет иконок')
        return
    sizes = set()
    test_icon_hashes = {sha256(p) for p in (ROOT / 'test-app' / 'icons').glob('*.png')}
    for icon in icons:
        src = icon.get('src', '')
        sizes.add(icon.get('sizes'))
        if src.startswith(('./test-app/', 'test-app/')):
            fail('изоляция', 'манифест использует иконки тестового релиза: %s' % src)
        path = (ROOT / src.lstrip('./')).resolve()
        if not path.is_relative_to(ROOT) or not path.is_file():
            fail('manifest/pwa', 'иконка отсутствует: %s' % src)
            continue
        if not path.is_relative_to(WT):
            fail('manifest/pwa', 'иконка вне working-test/: %s' % src)
        if sha256(path) in test_icon_hashes:
            fail('manifest/pwa', 'иконка совпадает байт в байт с иконкой тестового релиза: %s' % src)
    if '192x192' not in sizes:
        fail('manifest/pwa', 'в манифесте нет иконки 192x192')
    if '512x512' not in sizes:
        fail('manifest/pwa', 'в манифесте нет иконки 512x512')
    if not any('maskable' in str(icon.get('purpose', '')) for icon in icons):
        note('в манифесте нет иконки purpose=maskable')


def check_pwa_module(sources):
    candidates = [p for p in sources if 'pwa' in p.name.lower()]
    if not candidates:
        fail('manifest/pwa', 'в снимке working-test нет модуля pwa (установка и офлайн-оболочка)')
        return
    joined = '\n'.join(read(p) for p in candidates)
    if 'index-test.html' in joined:
        fail('изоляция', 'pwa-модуль ссылается на index-test.html')
    if 'sw-test.js' in joined:
        fail('изоляция', 'pwa-модуль ссылается на sw-test.js')
    if 'manifest-working-test.webmanifest' not in joined and 'working-test' not in joined:
        note('pwa-модуль не упоминает собственный манифест/сборку')


# ---------- 8. изоляция от тестового релиза ----------

def check_isolation(entry_text, sw_text, webmanifest_text, sources, manifest):
    artifacts = {
        'index-working-test.html': entry_text,
        'sw-working-test.js': sw_text,
        'manifest-working-test.webmanifest': webmanifest_text,
    }
    for name, text in artifacts.items():
        for needle in TEST_RELEASE_FILES:
            if needle in text:
                fail('изоляция', '%s ссылается на файл тестового релиза: %s' % (name, needle))
        for bad in shared_test_app_refs(text):
            fail('изоляция', '%s ссылается на изменяемый файл test-app/: %s' % (name, bad))
    for name, text in runtime_texts(sources):
        for needle in TEST_RELEASE_FILES:
            if needle in text:
                fail('изоляция', '%s ссылается на файл тестового релиза: %s' % (name, needle))
        for bad in shared_test_app_refs(text):
            fail('изоляция', '%s ссылается на изменяемый файл test-app/: %s' % (name, bad))
    for record in manifest.get('assets', []):
        url = str(record.get('url', ''))
        for needle in TEST_RELEASE_FILES:
            if url.endswith(needle):
                fail('изоляция', 'в манифесте ресурс тестового релиза: %s' % url)
        if url.startswith(('./test-app/', 'test-app/')) and url not in VENDOR:
            fail('изоляция', 'в манифесте изменяемый файл test-app/: %s' % url)
    for production in ('./index.html', './sw.js', './manifest.json'):
        if production in entry_text:
            fail('изоляция', 'вход ссылается на production-файл: %s' % production)


# ---------- 9. разделение ключей хранилища и sessionCacheKey ----------

STORAGE_CALL = re.compile(
    r'(?:localStorage|sessionStorage)\.(?:getItem|setItem|removeItem)\s*\(\s*([^;]{0,240})')
STRING_LITERAL = re.compile(r"'([^'\\]*(?:\\.[^'\\]*)*)'|\"([^\"\\]*(?:\\.[^\"\\]*)*)\"")
PREFIX_IDENT = re.compile(r'[A-Za-z_$][\w$]*PREFIX[\w$]*|\bPREFIX\b')
KEY_SHAPE = re.compile(r'^[A-Za-z][\w:.\-]*$')


def check_storage(sources):
    joined = '\n'.join(text for _, text in runtime_texts(sources))
    for old in OLD_STORAGE_KEYS:
        if old in joined:
            fail('хранилище', 'в снимке остался ключ тестового релиза: %s' % old)
    if not re.search(r'const\s+\w*STORAGE\w*\s*=\s*[\'"][^\'"]*working[^\'"]*[\'"]', joined, re.I):
        fail('хранилище', 'не объявлен собственный префикс хранилища '
             '(константа STORAGE* с меткой working)')
    if not re.search(r'const\s+\w*PREFIX\w*\s*=\s*[\'"][^\'"]*working[^\'"]*[\'"]', joined, re.I):
        fail('хранилище', 'не объявлен собственный PREFIX хранилища с меткой working')
    bad = []
    for name, text in runtime_texts(sources):
        for match in STORAGE_CALL.finditer(text):
            expression = match.group(1)
            if PREFIX_IDENT.search(expression):
                continue
            for single, double in STRING_LITERAL.findall(expression):
                literal = single or double
                if len(literal) < 6 or not KEY_SHAPE.match(literal):
                    continue
                if 'working' in literal.lower():
                    continue
                line = text[:match.start()].count('\n') + 1
                bad.append('%s:%d %r' % (name, line, literal))
    for item in bad[:20]:
        fail('хранилище', 'ключ без метки working test (общий с тестовым релизом): %s' % item)
    if len(bad) > 20:
        fail('хранилище', 'ещё %d ключей без метки working test' % (len(bad) - 20))


def check_session_cache_key(sources):
    found = None
    for name, text in runtime_texts(sources):
        match = re.search(r'function\s+sessionCacheKey\s*\([^)]*\)\s*\{([^}]{0,600})', text)
        if match:
            found = (name, match.group(1))
            break
    if not found:
        fail('хранилище', 'в снимке нет function sessionCacheKey')
        return
    name, body = found
    if 'projectId' not in body:
        fail('хранилище', 'sessionCacheKey (%s) не учитывает projectId' % name)
    if 'pathname' not in body:
        fail('хранилище', 'sessionCacheKey (%s) не учитывает pathname' % name)
    if 'dt_cache_v14' in body:
        fail('хранилище', 'sessionCacheKey (%s) использует ключ тестового релиза dt_cache_v14'
             % name)


# ---------- 10. документ полномочий и статические проверки ----------

def check_authority(sources, sw_text):
    joined = '\n'.join(text for _, text in runtime_texts(sources))
    if 'hasPermission(' not in joined:
        fail('полномочия', 'в снимке нет проверки прав hasPermission(): контроль доступа потерян')
    if 'currentUserStatus' not in joined and 'permissionsLoaded' not in joined:
        fail('полномочия', 'в снимке нет состояния доступа (currentUserStatus/permissionsLoaded)')
    forbidden = {
        'localStorage.clear(': 'очистка всех настроек устройства',
        'indexedDB.deleteDatabase': 'удаление локальной базы',
        'document.write(': 'запись документа поверх приложения',
        'eval(atob(': 'исполнение скрытого кода',
        'new Function(atob': 'исполнение скрытого кода',
        '-----BEGIN': 'приватный ключ в коде',
        'private_key': 'приватный ключ в коде',
    }
    for name, text in runtime_texts(sources) + [('sw-working-test.js', sw_text)]:
        for needle, why in forbidden.items():
            if needle in text:
                fail('полномочия', '%s содержит %r (%s)' % (name, needle, why))
        for line in text.splitlines():
            if 'caches.delete(' in line and not re.search(r'CACHE|PREFIX|key|complete', line):
                fail('полномочия', '%s удаляет кэш без ограничения своим префиксом: %s'
                     % (name, line.strip()[:120]))
    if not re.search(r'if\s*\(\s*url\.origin\s*!==\s*BASE\.origin\s*\)\s*return', sw_text):
        fail('полномочия', 'SW не исключает чужие origin из обработки')
    check_authority_document(sources)


def check_authority_document(sources):
    """Общий документ полномочий backendAuthority; permission-denied не = «нет документа»."""
    texts = runtime_texts(sources)
    joined = '\n'.join(text for _, text in texts)
    if AUTHORITY_DOC not in joined:
        fail('полномочия', 'в снимке нет общего документа полномочий %r' % AUTHORITY_DOC)
        return
    if 'workspaces' not in joined or 'main_workspace' not in joined or 'settings' not in joined:
        fail('полномочия', 'не найден путь общего документа полномочий '
             'workspaces/main_workspace/settings/%s' % AUTHORITY_DOC)
    guarded = 0
    for name, text in texts:
        for match in re.finditer(AUTHORITY_DOC, text):
            window = text[max(0, match.start() - 1500):match.start() + 1500]
            if re.search(r'permission-denied|permission_denied', window):
                guarded += 1
            elif re.search(r'\.exists\b', window) and re.search(r'catch\s*\(', window):
                note('%s: у %r есть catch без явного permission-denied; проверить, '
                     'что отказ доступа не считается отсутствием документа'
                     % (name, AUTHORITY_DOC))
    if not guarded:
        module_texts = [text for _, text in texts if AUTHORITY_DOC in text]
        if not any(re.search(r'permission-denied|permission_denied', text) for text in module_texts):
            fail('полномочия', 'обработка %r не различает permission-denied: отказ доступа '
                 'может быть принят за отсутствие документа и обнулить полномочия' % AUTHORITY_DOC)


# ---------- 11. синтаксис, inline-eval патчей, тесты ----------

def node_available():
    return shutil.which(NODE_BIN) is not None


def node_version():
    """Версия Node выбранного бинарника: проект требует 22 (как в CI)."""
    try:
        result = subprocess.run([NODE_BIN, '-v'], capture_output=True, text=True,
                                timeout=60, env=child_env())
    except (OSError, subprocess.TimeoutExpired):
        return None
    match = re.search(r'v(\d+)\.', result.stdout or '')
    return int(match.group(1)) if match else None


def node_check(paths, section='node-проверки'):
    if not node_available():
        skip(section, 'node недоступен в среде — синтаксис не проверен')
        return False
    ok = True
    for path in paths:
        try:
            result = subprocess.run([NODE_BIN, '--check', str(path)],
                                    capture_output=True, text=True, timeout=120,
                                    env=child_env())
        except (OSError, subprocess.TimeoutExpired) as error:
            fail(section, '%s: не удалось запустить node: %s' % (rel(path), error))
            ok = False
            continue
        if result.returncode != 0:
            tail = (result.stderr or result.stdout).strip().splitlines()[-3:]
            fail(section, 'синтаксис %s: %s' % (rel(path), ' | '.join(tail)))
            ok = False
    return ok


def check_generated_syntax(manifest, model):
    """node --check для КАЖДОГО сгенерированного script-модуля сборки."""
    build_id = str(manifest.get('version'))
    build_dir = build_dir_from_manifest(manifest, build_id)
    targets = []
    if model is not None:
        for module in model.get('modules', []):
            if module.get('kind') != 'script':
                continue
            path = build_dir / ('%s.js' % module.get('name'))
            if path.is_file():
                targets.append(path)
    if build_dir.is_dir():
        targets += sorted(build_dir.glob('*.js'))
    unique, seen = [], set()
    for path in targets:
        if str(path) not in seen:
            seen.add(str(path))
            unique.append(path)
    if not unique:
        fail('node-проверки',
             'не найдено ни одного сгенерированного script-модуля для проверки синтаксиса')
        return
    note('синтаксис проверяется у %d сгенерированных модулей' % len(unique))
    node_check(unique)


EVAL_LITERAL = re.compile(r'eval\s*\)?\s*\(\s*("(?:[^"\\]|\\.)*")')


def check_inline_eval_payloads(sources):
    """Полезная нагрузка встроенных патчей разбирается как JS, но НЕ исполняется."""
    payloads = []
    for path in sources:
        if path.suffix not in ('.js', '.mjs'):
            continue
        text = read(path)
        if 'eval(' not in text:
            continue
        for match in EVAL_LITERAL.finditer(text):
            try:
                payload = json.loads(match.group(1))
            except json.JSONDecodeError:
                continue
            if payload.strip():
                payloads.append((rel(path), payload))
    if not payloads:
        note('inline-eval полезная нагрузка не найдена (патчи могут быть собраны иначе)')
        return
    if not node_available():
        skip('node-проверки', 'node недоступен — inline-eval патчи не разобраны')
        return
    TEMP.mkdir(parents=True, exist_ok=True)
    for index, (where, payload) in enumerate(payloads):
        folder = Path(tempfile.mkdtemp(prefix='wt-eval-', dir=str(TEMP)))
        try:
            temp = folder / ('payload-%d.js' % index)
            temp.write_text(payload, encoding='utf-8')
            node_check([temp], section='node-проверки')
        finally:
            shutil.rmtree(folder, ignore_errors=True)
    note('inline-eval полезной нагрузки патчей разобрано без исполнения: %d' % len(payloads))


def node_tests():
    tests = []
    if SOURCE_DIR.is_dir():
        tests = sorted(p for p in SOURCE_DIR.rglob('*.test.*')
                       if p.suffix in ('.mjs', '.js', '.cjs'))
    if not tests:
        skip('node-тесты', 'в working-test/source нет тестовых файлов — поведение не проверено')
        return
    if not node_available():
        skip('node-тесты', 'node недоступен в среде — тесты не запущены')
        return
    major = node_version()
    if major is not None and major < 22:
        fail('node-тесты', 'Node %s старее требуемого 22: часть тестов на нём не '
             'запускается. Укажите SAMOSVAL_NODE_BIN=путь/к/node22' % major)
        return
    try:
        result = subprocess.run([NODE_BIN, '--test', *[str(p) for p in tests]],
                                cwd=str(ROOT), capture_output=True, text=True,
                                timeout=600, env=child_env())
    except (OSError, subprocess.TimeoutExpired) as error:
        fail('node-тесты', 'не удалось запустить тесты: %s' % error)
        return
    if result.returncode != 0:
        tail = (result.stderr or result.stdout).strip().splitlines()[-6:]
        fail('node-тесты', 'тесты working-test упали: %s' % ' | '.join(tail))
    else:
        note('node-тесты: %d файл(ов) прошли локально' % len(tests))


NEGATIVE_CASES = {
    'flush pending': r'(flush|pending|очеред)',
    'generation conflict': r'(generation|поколен|conflict|конфликт)',
    'admin-only': r'(admin|админ|permission|прав)',
}


def check_negative_behaviour():
    """Отрицательные сценарии: свои тесты или явные чистые функции."""
    tests = []
    if SOURCE_DIR.is_dir():
        tests = [p for p in SOURCE_DIR.rglob('*.test.*')
                 if p.suffix in ('.mjs', '.js', '.cjs')]
    covered = {}
    for path in tests:
        text = read(path)
        for case, pattern in NEGATIVE_CASES.items():
            if re.search(pattern, text, re.I):
                covered.setdefault(case, []).append(rel(path))
    missing = [case for case in NEGATIVE_CASES if case not in covered]
    if tests and not missing:
        note('отрицательные сценарии покрыты тестами: '
             + ', '.join('%s (%s)' % (c, ', '.join(v)) for c, v in covered.items()))
        return
    if missing:
        skip('отрицательные сценарии',
             'нет локальных тестов для: %s. Требуются (working-test/source/**/*.test.* или '
             'чистые функции без DOM/Firebase): отклонение flush при сбое отправки без потери '
             'очереди, отказ при устаревшем generation, отказ не-админу. '
             'Тестовые файлы создаёт кодер по согласованию с главным.' % ', '.join(missing))


# ---------- 12. защищённый git-базис ----------

def parse_git_status(text):
    """Разбирает вывод git status --short --branch на ветку и записи."""
    branch, entries = '', []
    for line in (text or '').splitlines():
        if not line.strip():
            continue
        if line.startswith('##'):
            branch = line[2:].strip()
            continue
        code = line[:2].replace(' ', '')
        path = line[3:].strip()
        if ' -> ' in path:
            path = path.split(' -> ', 1)[1]
        entries.append((code, path.strip('"').rstrip('/')))
    return branch, entries


def check_git_entries(branch, entries):
    """Правила защищённого базиса: что чужое, что разрешено, что нельзя."""
    if branch and not branch.startswith('release/working-test'):
        fail('git-базис', 'ветка %r, ожидалась release/working-test' % branch)
    preexisting, ours = [], []
    for code, path in entries:
        if path in BASELINE_CHANGES.get(code, set()):
            preexisting.append('%s %s' % (code, path))
            continue
        if path in allowed_new_files() or path.startswith(ALLOWED_NEW_PREFIXES):
            ours.append('%s %s' % (code, path))
            continue
        protected = (path in ('index-test.html', 'sw-test.js', 'manifest-test.webmanifest',
                              'index.html', 'sw.js', 'manifest.json')
                     or path.startswith(('test-app/', 'tests/', '.github/', 'app/')))
        if protected:
            fail('git-базис', 'изменён защищённый файл/каталог: %s %s' % (code, path))
        else:
            fail('git-базис', 'неожиданное изменение вне задачи: %s %s' % (code, path))
    known = {'%s %s' % (code, path)
             for code, paths in BASELINE_CHANGES.items() for path in paths}
    for item in sorted(known - set(preexisting)):
        note('прежнее чужое изменение отсутствует в git status: %s' % item)
    note('прежние чужие изменения (подтверждены главным, не результат задачи, '
         'в коммит не включать): %s' % (', '.join(sorted(preexisting)) or 'нет'))
    note('новые файлы задачи в git status: %d' % len(ours))


def check_git():
    try:
        result = subprocess.run(['git', 'status', '--short', '--branch'],
                                cwd=str(ROOT), capture_output=True, text=True, timeout=120,
                                env=child_env())
    except (OSError, subprocess.TimeoutExpired) as error:
        fail('git-базис', 'не удалось выполнить git status: %s' % error)
        return
    if result.returncode != 0:
        fail('git-базис', 'git status завершился с ошибкой: %s' % result.stderr.strip()[:200])
        return
    branch, entries = parse_git_status(result.stdout)
    check_git_entries(branch, entries)


# ---------- 12.1. поведенческая самопроверка базиса (в памяти) ----------
#
# Разрешение на файл отчёта не должно быть «прибито» к номеру 1.17.107 и не
# должно открывать весь каталог образцов: иначе при штатном обновлении версии
# свежий отчёт не пройдёт, а старый, соседний или произвольно названный пройдёт
# молча. Здесь проверяются правила на подставленном списке git status, без
# запуска git и без файлов.

def git_baseline_self_test():
    global REQUIRED_VERSION
    print('== Самопроверка защищённого базиса (в памяти) ==')
    fixture = 'tests/global/fixtures/perf-renderline-%s.json'
    current = REQUIRED_VERSION
    cases = []

    def add(name, entries, expected, version=None, branch='release/working-test-audit106'):
        cases.append((name, entries, expected, version, branch))

    add('clean', [], None)
    add('report_current_new', [('??', fixture % current)], None)
    add('report_current_modified', [('M', fixture % current)], None)
    add('report_foreign_name',
        [('??', 'tests/global/fixtures/perf-renderline.json')],
        'защищённый файл/каталог')
    add('report_wrong_suffix',
        [('??', fixture % current + '.bak')], 'защищённый файл/каталог')
    add('report_other_extension',
        [('??', 'tests/global/fixtures/perf-renderline-%s.txt' % current)],
        'защищённый файл/каталог')
    add('fixtures_whole_dir', [('??', 'tests/global/fixtures')],
        'защищённый файл/каталог')
    add('fixtures_whole_dir_slash', [('??', 'tests/global/fixtures/')],
        'защищённый файл/каталог')
    add('fixtures_other_file', [('??', 'tests/global/fixtures/sample.json')],
        'защищённый файл/каталог')
    add('report_old', [('??', fixture % '1.17.106')], 'защищённый файл/каталог')
    add('report_neighbour', [('??', fixture % '1.17.108')],
        'защищённый файл/каталог')
    add('future_report_current', [('??', fixture % '1.17.108')], None,
        version='1.17.108')
    add('future_report_old', [('??', fixture % '1.17.107')],
        'защищённый файл/каталог', version='1.17.108')
    add('foreign_branch', [], 'ветка', branch='feature/other')
    add('allowed_tool', [('M', 'tools/perf-renderline.py')], None)
    add('allowed_plan', [('??', 'docs/superpowers/plans/x.md')], None)
    add('unexpected_root', [('M', 'seed.txt')], 'неожиданное изменение')

    problems = 0
    for name, entries, expected, version, branch in cases:
        failures.clear()
        notes.clear()
        passed.clear()
        if version is not None:
            REQUIRED_VERSION = version
        check_git_entries(branch, entries)
        found = [message for _section, message in failures]
        REQUIRED_VERSION = current
        if expected is None:
            if found:
                problems += 1
                print('ПРОВАЛ %-24s отвергнут разрешённый случай: %r'
                      % (name, found[:2]))
            else:
                print('OK   %-24s разрешено' % name)
        elif any(expected in message for message in found):
            print('OK   %-24s отказ по своей причине: %s' % (name, expected))
        elif found:
            problems += 1
            print('ПРОВАЛ %-24s ожидалось %r, отказ по чужой причине: %r'
                  % (name, expected, found[:2]))
        else:
            problems += 1
            print('ПРОВАЛ %-24s ожидалось %r, изменение принято — правило не работает'
                  % (name, expected))
    REQUIRED_VERSION = current

    if problems:
        print('ИТОГ САМОПРОВЕРКИ: ОТКАЗ (%d случаев, проблем %d)'
              % (len(cases), problems))
        return 1
    print('ИТОГ САМОПРОВЕРКИ: OK (%d случаев)' % len(cases))
    return 0


# ---------- 13. обязательный замер «Линии» по отчёту текущей поставки ----------
#
# Проверка быстрая: браузер не запускается, читается только готовый отчёт
# замера tools/perf-renderline.py. Числа сверяются с сырыми значениями и с
# порогами, закреплёнными по исходному замеру 1.17.106, а отметке «проверено»
# внутри отчёта не верим: иначе можно предъявить чужой, просроченный или
# подправленный отчёт. Версия, build и канал берутся из файлов поставки.
PERF_TOOL = ROOT / 'tools' / 'perf-renderline.py'
PERF_FIXTURES = ROOT / 'tests' / 'global' / 'fixtures'
PERF_MAX_AGE_DAYS = 90
PERF_REPEATS = 5
PERF_SIZES = (('10x10', 10, 10), ('30x20', 30, 20))
# Исходный замер 1.17.106 на том же Radeon: медиана и p90 sameData.
PERF_SYNCD_BASE = {'10x10': (4.6, 5.8), '30x20': (11.5, 12.5)}
# Пределы: медиана не выше базового p90, p90 не выше базового p90.
PERF_SYNCD_LIMIT = {'10x10': (5.8, 5.8), '30x20': (12.5, 12.5)}
PERF_VISIBLE_LIMIT_MS = 300.0
PERF_MIN_GATE_CHECKS = 200
PERF_DIAG = {
    'contentChange': (('syncMs', 'sync'), ('totalMs', 'total')),
    'reorder': (('syncMs', 'sync'), ('lockHeldMs', 'lock'), ('secondCallMs', 'second')),
    'schedule': (('latencyMs', 'latency'), ('renderSyncMs', 'sync')),
    'duringLock': (('scheduleLatencyMs', 'latency'),),
    'burst': (('innerRenderCalls', None), ('generations', None)),
}
PERF_SOFTWARE_RENDERERS = ('swiftshader', 'llvmpipe', 'softpipe', 'swrast', 'lavapipe')


def perf_number(value):
    return (isinstance(value, (int, float)) and not isinstance(value, bool)
            and math.isfinite(value))


def perf_stats(values):
    """Медиана и p90 по исходной методике замера 1.17.106 (без округления)."""
    ordered = sorted(values)
    count = len(ordered)
    if count == 0:
        return None
    median = (ordered[count // 2] if count % 2
              else (ordered[count // 2 - 1] + ordered[count // 2]) / 2)
    p90 = ordered[min(count - 1, int(0.9 * (count - 1)))]
    return {'n': count, 'min': ordered[0], 'median': median,
            'p90': p90, 'max': ordered[-1]}


def check_perf_report():
    problems = []

    def bad(message):
        problems.append(message)

    try:
        version = json.loads(read(ROOT / 'version.json'))
        manifest = json.loads(read(BUILD_MANIFEST))
    except (OSError, ValueError) as error:
        fail('замер линии', 'не читаются файлы поставки: %s' % error)
        return
    current = (version.get('version'), version.get('build'), manifest.get('channel'))
    if not all(isinstance(item, str) and item for item in current):
        fail('замер линии', 'в файлах поставки нет version/build/channel: %r' % (current,))
        return

    report_path = PERF_FIXTURES / ('perf-renderline-%s.json' % current[0])
    if not report_path.is_file():
        fail('замер линии', 'нет отчёта обязательного замера %s. Снять его текущей '
             'сборкой: python3 tools/perf-renderline.py' % rel(report_path))
        return
    try:
        report = json.loads(read(report_path))
    except (OSError, ValueError) as error:
        fail('замер линии', 'отчёт %s не читается: %s' % (rel(report_path), error))
        return
    if not isinstance(report, dict):
        fail('замер линии', 'отчёт %s — не объект' % rel(report_path))
        return

    if report.get('schema') != 'perf-renderline/1':
        bad('схема отчёта %r, ожидалась perf-renderline/1' % (report.get('schema'),))

    expected = report.get('expected') if isinstance(report.get('expected'), dict) else {}
    got = (expected.get('version'), expected.get('build'), expected.get('channel'))
    if got != current:
        bad('отчёт снят с ожиданием %r, текущая поставка %r — нужен замер этой сборки'
            % (got, current))
    meta = report.get('result_meta') if isinstance(report.get('result_meta'), dict) else {}
    got = (meta.get('version'), meta.get('build'), meta.get('channel'))
    if got != current:
        bad('личность отчёта %r не совпадает с поставкой %r' % (got, current))

    if not PERF_TOOL.is_file():
        bad('нет измерителя %s' % rel(PERF_TOOL))
    elif report.get('tool_sha256') != sha256(PERF_TOOL):
        bad('SHA измерителя в отчёте %r, у файла %r — отчёт снят другим кодом'
            % (report.get('tool_sha256'), sha256(PERF_TOOL)))

    page = meta.get('page') if isinstance(meta.get('page'), dict) else {}
    if page.get('sha256') != sha256(ENTRY):
        bad('SHA страницы в отчёте %r, у файла %r'
            % (page.get('sha256'), sha256(ENTRY)))
    if page.get('meta_version') != current[0] or page.get('meta_build') != current[1]:
        bad('meta страницы в отчёте %r/%r, ожидалось %r/%r'
            % (page.get('meta_version'), page.get('meta_build'), current[0], current[1]))

    man = meta.get('manifest') if isinstance(meta.get('manifest'), dict) else {}
    if man.get('sha256') != sha256(BUILD_MANIFEST):
        bad('SHA манифеста в отчёте %r, у файла %r'
            % (man.get('sha256'), sha256(BUILD_MANIFEST)))
    if man.get('version') != current[1] or man.get('channel') != current[2]:
        bad('манифест в отчёте %r/%r, ожидалось %r/%r'
            % (man.get('version'), man.get('channel'), current[1], current[2]))
    if not (perf_number(man.get('assets_total')) and man['assets_total'] > 0
            and man.get('assets_total') == man.get('assets_verified')
            and not man.get('missing') and not man.get('mismatches')):
        bad('ресурсы в отчёте: %r из %r, missing=%r, mismatches=%r'
            % (man.get('assets_verified'), man.get('assets_total'),
               (man.get('missing') or [])[:3], (man.get('mismatches') or [])[:3]))

    worker = meta.get('sw') if isinstance(meta.get('sw'), dict) else {}
    if worker.get('sha256') != sha256(SW):
        bad('SHA service worker в отчёте %r, у файла %r'
            % (worker.get('sha256'), sha256(SW)))
    if worker.get('version') != current[1]:
        bad('версия service worker в отчёте %r, ожидалась %r'
            % (worker.get('version'), current[1]))

    generated = report.get('generated_at')
    try:
        stamp = datetime.fromisoformat(str(generated).replace('Z', '+00:00'))
        if stamp.tzinfo is None:
            stamp = stamp.replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        stamp = None
    if stamp is None:
        bad('в отчёте нет времени замера (generated_at=%r)' % (generated,))
    else:
        age = (datetime.now(timezone.utc) - stamp).total_seconds() / 86400.0
        if age < -1.0 / 24.0:
            bad('отчёт датирован будущим: %r' % (generated,))
        elif age > PERF_MAX_AGE_DAYS:
            bad('отчёту %.1f сут, предел %d — нужен новый замер этой же сборки'
                % (age, PERF_MAX_AGE_DAYS))

    env = report.get('environment') if isinstance(report.get('environment'), dict) else {}
    if env.get('viewport') != '393x852@3':
        bad('окно замера %r, ожидалось 393x852@3' % (env.get('viewport'),))
    if env.get('headless') is not True:
        bad('замер не headless: headless=%r' % (env.get('headless'),))
    if env.get('chromium_sandbox') is not True:
        bad('песочница Chromium выключена: chromium_sandbox=%r'
            % (env.get('chromium_sandbox'),))
    if env.get('display') not in (None, ''):
        bad('замер шёл на экране %r, разрешён только headless' % (env.get('display'),))
    renderer = env.get('renderer') if isinstance(env.get('renderer'), str) else ''
    low = renderer.lower()
    if (any(name in low for name in PERF_SOFTWARE_RENDERERS)
            or not ('radv' in low or 'amd' in low)):
        bad('отрисовка %r: нужен Radeon (radv), программная не годится' % (renderer,))
    if env.get('gotoStatus') != 200:
        bad('страница отдала код %r' % (env.get('gotoStatus'),))

    # Пороги закреплены исходным замером 1.17.106. Их нельзя «поднять» в отчёте:
    # тогда регрессия прошла бы незамеченной.
    base = report.get('base') if isinstance(report.get('base'), dict) else {}
    if base.get('version') != '1.17.106':
        bad('база порогов %r вместо замера 1.17.106' % (base.get('version'),))
    syncd = base.get('syncd') if isinstance(base.get('syncd'), dict) else {}
    for label, (median, p90) in PERF_SYNCD_BASE.items():
        row = syncd.get(label) if isinstance(syncd.get(label), dict) else {}
        if not (perf_number(row.get('median')) and perf_number(row.get('p90'))
                and abs(row['median'] - median) < 1e-9 and abs(row['p90'] - p90) < 1e-9):
            bad('исходные числа 1.17.106 у %s изменены: %r' % (label, row))
    for key in ('median_limit', 'p90_limit'):
        row = base.get(key) if isinstance(base.get(key), dict) else {}
        position = 0 if key == 'median_limit' else 1
        for label, limits in PERF_SYNCD_LIMIT.items():
            limit = limits[position]
            if not (perf_number(row.get(label)) and abs(row[label] - limit) < 1e-9):
                bad('порог %s у %s = %r, закреплено %.1f'
                    % (key, label, row.get(label), limit))
    if not (perf_number(base.get('visible_limit_ms'))
            and abs(base['visible_limit_ms'] - PERF_VISIBLE_LIMIT_MS) < 1e-9):
        bad('порог видимости %r, закреплено %.0f мс'
            % (base.get('visible_limit_ms'), PERF_VISIBLE_LIMIT_MS))

    sizes = {row.get('label'): row for row in (report.get('sizes') or [])
             if isinstance(row, dict)}
    for label, n, m in PERF_SIZES:
        row = sizes.get(label)
        if not (row and row.get('n') == n and row.get('m') == m):
            bad('в отчёте нет размера %s (%d машин × %d рейсов): %r'
                % (label, n, m, row))
    repeats = report.get('repeats')
    if not (isinstance(repeats, int) and not isinstance(repeats, bool)
            and repeats >= PERF_REPEATS):
        bad('повторов %r, нужно не меньше %d' % (repeats, PERF_REPEATS))

    measurements = report.get('measurements') if isinstance(report.get('measurements'), dict) else {}

    def runs_of(node, where):
        if not isinstance(node, dict) or not isinstance(node.get('runs'), list):
            bad('нет списка прогонов %s' % where)
            return []
        runs = node['runs']
        if len(runs) < PERF_REPEATS:
            bad('прогонов %s: %d, нужно не меньше %d' % (where, len(runs), PERF_REPEATS))
        return runs

    def check_size(run, where, label, n, m):
        size = run.get('size') if isinstance(run, dict) else None
        if not (isinstance(size, dict) and size.get('label') == label
                and size.get('n') == n and size.get('m') == m):
            bad('%s: размер прогона %r' % (where, size))
        limits = run.get('limits') if isinstance(run, dict) else None
        if not (isinstance(limits, dict) and limits.get('withinLimit') is True
                and limits.get('machines') == n
                and limits.get('maxTripsAnyTruck') == m):
            bad('%s: предел 30×20 в прогоне %r' % (where, limits))

    def check_node_stats(node, values, where, field):
        '''Сохранённая статистика обязана совпадать с сырыми значениями.'''
        actual = perf_stats(values)
        reported = node.get(field) if isinstance(node, dict) else None
        if actual is None:
            bad('%s: нет числовых значений для %s' % (where, field))
            return None
        if not isinstance(reported, dict) or any(
                not perf_number(reported.get(key))
                or abs(reported[key] - actual[key]) >= 1e-9
                for key in ('n', 'min', 'median', 'p90', 'max')):
            bad('%s: статистика %s=%r не совпадает с сырыми %r'
                % (where, field, reported, actual))
            return actual
        return actual

    for label, n, m in PERF_SIZES:
        node = (measurements.get('sameData') or {}).get(label) \
            if isinstance(measurements.get('sameData'), dict) else None
        where = 'sameData/%s' % label
        runs = runs_of(node, where)
        values = []
        for idx, run in enumerate(runs):
            spot = '%s/%d' % (where, idx)
            check_size(run, spot, label, n, m)
            value = run.get('syncMs') if isinstance(run, dict) else None
            if not perf_number(value):
                bad('%s: syncMs=%r — не число' % (spot, value))
            else:
                values.append(float(value))
        actual = check_node_stats(node, values, where, 'sync')
        if actual is not None:
            limit_median, limit_p90 = PERF_SYNCD_LIMIT[label]
            if actual['median'] > limit_median:
                bad('%s: медиана %.3f мс > предела %.1f мс (база 1.17.106 %.1f/%.1f)'
                    % (where, actual['median'], limit_median, *PERF_SYNCD_BASE[label]))
            if actual['p90'] > limit_p90:
                bad('%s: p90 %.3f мс > предела %.1f мс'
                    % (where, actual['p90'], limit_p90))

        for scenario, fields in PERF_DIAG.items():
            block = measurements.get(scenario) if isinstance(measurements.get(scenario), dict) else None
            node = block.get(label) if isinstance(block, dict) else None
            where = '%s/%s' % (scenario, label)
            runs = runs_of(node, where)
            collected = {field: [] for field, _stat in fields}
            for idx, run in enumerate(runs):
                spot = '%s/%d' % (where, idx)
                check_size(run, spot, label, n, m)
                for field, _stat in fields:
                    value = run.get(field) if isinstance(run, dict) else None
                    if not perf_number(value):
                        bad('%s: %s=%r — не число' % (spot, field, value))
                    else:
                        collected[field].append(float(value))
            for field, stat in fields:
                if stat:
                    check_node_stats(node, collected[field], where, stat)

    def check_visible(name, target_key):
        for label, n, m in PERF_SIZES:
            for kind in ('short', 'long'):
                block = report.get(name) if isinstance(report.get(name), dict) else {}
                node = block.get(label) if isinstance(block.get(label), dict) else {}
                run_node = node.get(kind) if isinstance(node.get(kind), dict) else None
                where = '%s/%s/%s' % (name, label, kind)
                runs = runs_of(run_node, where)
                values = []
                for idx, run in enumerate(runs):
                    spot = '%s/%d' % (where, idx)
                    if not isinstance(run, dict):
                        bad('%s: прогон не объект' % spot)
                        continue
                    check_size(run, spot, label, n, m)
                    delta = run.get('delta')
                    if not perf_number(delta):
                        bad('%s: delta=%r — не число' % (spot, delta))
                    else:
                        values.append(float(delta))
                    moment = run.get('visibleAt')
                    if not isinstance(moment, dict):
                        bad('%s: нет visibleAt — настоящий момент видимости не зафиксирован'
                            % spot)
                        continue
                    if moment.get('fullyInViewport') is not True:
                        bad('%s: в момент видимости текст не был целиком в окне: %r'
                            % (spot, moment.get('rect')))
                    if moment.get('hitTest') is not True:
                        bad('%s: текст перекрыт (%r)' % (spot, moment.get('coveredBy')))
                    if moment.get('cssVisible') is not True:
                        bad('%s: текст не отрисован по CSS' % spot)
                    if moment.get('measurerScrollsDuring') != 0:
                        bad('%s: измеритель прокручивал страницу (%r)'
                            % (spot, moment.get('measurerScrollsDuring')))
                    if moment.get('id') != run.get(target_key):
                        bad('%s: в момент видимости карточка %r вместо %r'
                            % (spot, moment.get('id'), run.get(target_key)))
                    legacy = run.get('onScreenAtVisible')
                    if isinstance(legacy, dict) and not (
                            legacy.get('cardInView') is True
                            and legacy.get('tripInView') is True):
                        bad('%s: отчёт старого формата — в момент видимости карточка '
                            'была вне окна, зачёт после прокрутки недействителен' % spot)
                actual = check_node_stats(run_node, values, where, 'deltaStats')
                if actual is not None and actual['p90'] > PERF_VISIBLE_LIMIT_MS:
                    bad('%s: p90 видимости %.1f мс > %.0f мс'
                        % (where, actual['p90'], PERF_VISIBLE_LIMIT_MS))

    check_visible('visible', 'otherId')
    check_visible('visibleEdit', 'editId')

    network = report.get('network') if isinstance(report.get('network'), dict) else {}
    if network.get('externalCount') != 0 or network.get('external'):
        bad('в отчёте есть внешние запросы: %r'
            % ((network.get('external') or [])[:3],))
    if network.get('pageerrors'):
        bad('в отчёте есть ошибки страницы: %d' % len(network.get('pageerrors') or []))
    if network.get('consoleErrors'):
        bad('в отчёте есть ошибки консоли: %d'
            % len(network.get('consoleErrors') or []))

    gate = report.get('gate') if isinstance(report.get('gate'), dict) else {}
    checks = gate.get('checks') if isinstance(gate.get('checks'), list) else []
    if gate.get('implemented') is not True:
        bad('в отчёте нет отметки, что гейт реализован')
    if gate.get('ok') is not True:
        bad('встроенный гейт замера дал отказ (gate.ok=%r)' % (gate.get('ok'),))
    if len(checks) < PERF_MIN_GATE_CHECKS:
        bad('проверок в гейте %d, нужно не меньше %d — часть проверок пропущена'
            % (len(checks), PERF_MIN_GATE_CHECKS))
    failed = [item.get('id') for item in checks
              if isinstance(item, dict) and item.get('ok') is not True][:5]
    if failed:
        bad('провалены проверки гейта: %r' % (failed,))

    if problems:
        for message in problems:
            fail('замер линии', message)
        return
    note('замер «Линии» сверен с файлами поставки: %s, %d проверок гейта, '
         'пороги 1.17.106 не изменены' % (rel(report_path), len(checks)))


# ---------- 13.1. самопроверка проверки отчёта (в памяти, без браузера) ----------
#
# Проверка отчёта выше обязана краснеть на подмене, а не «на любом расхождении»:
# иначе подправленный отчёт пройдёт за успех. Самопроверка берёт годный отчёт
# текущей поставки и портит его по одному правилу за раз; каждый случай обязан
# отказать по СВОЕЙ причине. Это же ловит и обратное — правило, которое тихо
# перестало ловить ошибку.

def _perf_report_path():
    try:
        version = json.loads(read(ROOT / 'version.json')).get('version')
    except (OSError, ValueError):
        return None
    if not isinstance(version, str) or not version:
        return None
    return PERF_FIXTURES / ('perf-renderline-%s.json' % version)


def _put(source, path, value):
    node = source
    for key in path[:-1]:
        node = node[key]
    node[path[-1]] = value
    return source


def _cut(source, path):
    node = source
    for key in path[:-1]:
        node = node[key]
    del node[path[-1]]
    return source


def _each(source, path, key, value):
    """Ставит key=value каждому словарю в списке по path, возвращает отчёт."""
    node = source
    for step in path:
        node = node[step]
    for item in node:
        item[key] = value
    return source


def _gate_fail(source):
    source['gate']['checks'][0]['ok'] = False
    return source


def _perf_self_cases():
    """Список (название, порча отчёта, ожидаемый текст отказа)."""
    cases = []

    def add(name, expected, mutator=None):
        cases.append((name, mutator, expected))

    add('valid', None)
    add('not_object', 'не объект', lambda r: [])
    add('schema', 'схема отчёта',
        lambda r: _put(r, ['schema'], 'perf-renderline/0'))
    add('foreign_expected', 'снят с ожиданием',
        lambda r: _put(r, ['expected', 'build'], 'deadbeefdeadbeef'))
    add('foreign_meta', 'личность отчёта',
        lambda r: _put(r, ['result_meta', 'build'], 'deadbeefdeadbeef'))
    add('tool_sha', 'SHA измерителя',
        lambda r: _put(r, ['tool_sha256'], '0' * 64))
    add('page_sha', 'SHA страницы',
        lambda r: _put(r, ['result_meta', 'page', 'sha256'], '0' * 64))
    add('page_meta', 'meta страницы',
        lambda r: _put(r, ['result_meta', 'page', 'meta_version'], '1.17.0'))
    add('manifest_sha', 'SHA манифеста',
        lambda r: _put(r, ['result_meta', 'manifest', 'sha256'], '0' * 64))
    add('manifest_channel', 'манифест в отчёте',
        lambda r: _put(r, ['result_meta', 'manifest', 'channel'], 'working-1.17.1'))
    add('assets_missing', 'ресурсы в отчёте',
        lambda r: _put(r, ['result_meta', 'manifest', 'missing'], ['x']))
    add('assets_mismatch', 'ресурсы в отчёте',
        lambda r: _put(r, ['result_meta', 'manifest', 'mismatches'], ['y']))
    add('assets_count', 'ресурсы в отчёте',
        lambda r: _put(r, ['result_meta', 'manifest', 'assets_verified'],
                       (r['result_meta']['manifest'].get('assets_total') or 0) - 1))
    add('sw_sha', 'SHA service worker',
        lambda r: _put(r, ['result_meta', 'sw', 'sha256'], '0' * 64))
    add('stale', 'предел 90',
        lambda r: _put(r, ['generated_at'], '2020-01-01T00:00:00+00:00'))
    add('future', 'датирован будущим',
        lambda r: _put(r, ['generated_at'], '2099-01-01T00:00:00+00:00'))
    add('no_time', 'нет времени замера', lambda r: _cut(r, ['generated_at']))
    add('bad_time', 'нет времени замера',
        lambda r: _put(r, ['generated_at'], 'вчера вечером'))
    add('viewport', 'окно замера',
        lambda r: _put(r, ['environment', 'viewport'], '1280x800'))
    add('not_headless', 'замер не headless',
        lambda r: _put(r, ['environment', 'headless'], False))
    add('sandbox_off', 'песочница Chromium',
        lambda r: _put(r, ['environment', 'chromium_sandbox'], False))
    add('display_on', 'разрешён только headless',
        lambda r: _put(r, ['environment', 'display'], ':99'))
    add('software_renderer', 'программная не годится',
        lambda r: _put(r, ['environment', 'renderer'],
                       'ANGLE (Google, Vulkan 1.3.0 (SwiftShader), SwiftShader)'))
    add('not_radeon', 'нужен Radeon',
        lambda r: _put(r, ['environment', 'renderer'], 'Apple M2'))
    add('goto', 'страница отдала код',
        lambda r: _put(r, ['environment', 'gotoStatus'], 500))
    add('base_version', 'база порогов',
        lambda r: _put(r, ['base', 'version'], '1.17.105'))
    add('base_numbers', 'исходные числа 1.17.106',
        lambda r: _put(r, ['base', 'syncd', '10x10', 'p90'], 99.0))
    add('base_median', 'исходные числа 1.17.106',
        lambda r: _put(r, ['base', 'syncd', '30x20', 'median'], 0.1))
    add('limit_raised', 'порог p90_limit',
        lambda r: _put(r, ['base', 'p90_limit', '10x10'], 99.0))
    add('median_limit_raised', 'порог median_limit',
        lambda r: _put(r, ['base', 'median_limit', '30x20'], 99.0))
    add('visible_limit_raised', 'порог видимости',
        lambda r: _put(r, ['base', 'visible_limit_ms'], 5000.0))
    add('size_missing', 'нет размера 30x20',
        lambda r: _put(r, ['sizes'], [row for row in r['sizes']
                                      if row.get('label') != '30x20']))
    add('size_wrong', 'нет размера 10x10',
        lambda r: _each(r, ['sizes'], 'm', 11))
    add('repeats_few', 'повторов', lambda r: _put(r, ['repeats'], 2))
    add('stats_lie', 'не совпадает с сырыми',
        lambda r: _put(r, ['measurements', 'sameData', '10x10', 'sync', 'median'], 0.01))
    add('stats_p90_lie', 'не совпадает с сырыми',
        lambda r: _put(r, ['measurements', 'sameData', '30x20', 'sync', 'p90'], 0.01))
    add('runs_empty', 'нет числовых значений',
        lambda r: _put(r, ['measurements', 'sameData', '10x10', 'runs'], []))
    add('sync_not_number', 'не число',
        lambda r: _put(r, ['measurements', 'sameData', '10x10', 'runs', 0,
                           'syncMs'], None))
    add('sync_slow', 'медиана',
        lambda r: _each(r, ['measurements', 'sameData', '10x10', 'runs'],
                        'syncMs', 300.0))
    add('limit_flag', 'предел 30×20',
        lambda r: _put(r, ['measurements', 'sameData', '10x10', 'runs', 0,
                           'limits', 'withinLimit'], False))
    add('size_evidence', 'размер прогона',
        lambda r: _put(r, ['measurements', 'sameData', '10x10', 'runs', 0,
                           'size', 'label'], '9x9'))
    add('visible_offscreen', 'не был целиком в окне',
        lambda r: _put(r, ['visible', '10x10', 'short', 'runs', 0, 'visibleAt',
                           'fullyInViewport'], False))
    add('visible_covered', 'текст перекрыт',
        lambda r: _put(r, ['visible', '10x10', 'short', 'runs', 0, 'visibleAt',
                           'hitTest'], False))
    add('visible_css', 'не отрисован по CSS',
        lambda r: _put(r, ['visible', '10x10', 'short', 'runs', 0, 'visibleAt',
                           'cssVisible'], False))
    add('visible_scrolled', 'измеритель прокручивал',
        lambda r: _put(r, ['visible', '10x10', 'short', 'runs', 0, 'visibleAt',
                           'measurerScrollsDuring'], 3))
    add('visible_wrong_card', 'карточка',
        lambda r: _put(r, ['visible', '10x10', 'short', 'runs', 0, 'visibleAt',
                           'id'], 't999'))
    add('visible_no_moment', 'нет visibleAt',
        lambda r: _cut(r, ['visible', '10x10', 'short', 'runs', 0, 'visibleAt']))
    add('legacy_offscreen', 'отчёт старого формата',
        lambda r: _put(r, ['visible', '10x10', 'short', 'runs', 0,
                           'onScreenAtVisible'],
                       {'cardInView': False, 'tripInView': False}))
    add('visible_stats_lie', 'не совпадает с сырыми',
        lambda r: _put(r, ['visible', '10x10', 'short', 'deltaStats', 'p90'], 0.01))
    add('visible_slow', 'p90 видимости',
        lambda r: _each(r, ['visible', '10x10', 'short', 'runs'], 'delta', 400.0))
    add('edit_no_moment', 'нет visibleAt',
        lambda r: _cut(r, ['visibleEdit', '30x20', 'long', 'runs', 0, 'visibleAt']))
    add('edit_offscreen', 'не был целиком в окне',
        lambda r: _put(r, ['visibleEdit', '30x20', 'long', 'runs', 0, 'visibleAt',
                           'fullyInViewport'], False))
    add('edit_stats_lie', 'не совпадает с сырыми',
        lambda r: _put(r, ['visibleEdit', '30x20', 'long', 'deltaStats', 'median'], 0.01))
    add('network_external', 'внешние запросы',
        lambda r: _put(r, ['network', 'external'], [{'url': 'https://x'}]))
    add('pageerrors', 'ошибки страницы',
        lambda r: _put(r, ['network', 'pageerrors'], [{'error': 'boom'}]))
    add('console_errors', 'ошибки консоли',
        lambda r: _put(r, ['network', 'consoleErrors'], [{'error': 'boom'}]))
    add('gate_flag', 'нет отметки, что гейт реализован',
        lambda r: _put(r, ['gate', 'implemented'], False))
    add('gate_ok', 'встроенный гейт замера дал отказ',
        lambda r: _put(r, ['gate', 'ok'], False))
    add('gate_short', 'часть проверок пропущена',
        lambda r: _put(r, ['gate', 'checks'], r['gate']['checks'][:50]))
    add('gate_failed', 'провалены проверки гейта', _gate_fail)
    return cases


def perf_report_self_test():
    global PERF_FIXTURES, PERF_TOOL
    source = _perf_report_path()
    print('== Самопроверка проверки отчёта замера «Линии» ==')
    if source is None or not source.is_file():
        print('НЕ ГОТОВО: нет отчёта текущей поставки (%r). Самопроверка не '
              'запускалась.' % (rel(source) if source else None,))
        return 2
    tool = PERF_TOOL
    if not tool.is_file():
        print('НЕ ГОТОВО: нет измерителя %s.' % rel(tool))
        return 2
    try:
        base = json.loads(read(source))
    except (OSError, ValueError) as error:
        print('НЕ ГОТОВО: отчёт %s не читается: %s' % (rel(source), error))
        return 2
    print('Опора: %s, измеритель %s' % (rel(source), rel(tool)))

    saved = (PERF_FIXTURES, PERF_TOOL)
    problems = 0
    total = 0
    # Каталог временных файлов создаём здесь же: на раннере GitHub каталога
    # /tmp/opencode нет, а mkdtemp родителя не создаёт (docs/opyt-oshibok.md,
    # урок 26.11.2026 про mkdtempSync '/tmp/opencode/...' → ENOENT). Остальные
    # места этого файла каталог уже создают — самопроверка обязана так же.
    # Не удалось создать каталог — «не готово», а не «проверка пройдена».
    try:
        TEMP.mkdir(parents=True, exist_ok=True)
        workdir = Path(tempfile.mkdtemp(prefix='perf-report-selftest-', dir=str(TEMP)))
    except OSError:
        print('НЕ ГОТОВО: нет временного каталога для самопроверки отчёта замера '
              '(perf_report_self_test). Самопроверка не запускалась.')
        return 2
    try:
        # Отсутствие отчёта до выпуска — отказ, а не «проверять нечего».
        total += 1
        empty = workdir / 'missing_report'
        empty.mkdir()
        PERF_FIXTURES, PERF_TOOL = empty, tool
        failures.clear()
        notes.clear()
        passed.clear()
        check_perf_report()
        found = [message for _section, message in failures]
        PERF_FIXTURES, PERF_TOOL = saved
        if any('нет отчёта обязательного замера' in message for message in found):
            print('OK   %-22s отказ: отчёта текущей сборки нет' % 'missing_report')
        else:
            problems += 1
            print('ПРОВАЛ %-22s ожидалось «нет отчёта», получено: %r'
                  % ('missing_report', found[:2]))

        for name, mutator, expected in _perf_self_cases():
            total += 1
            folder = workdir / name
            folder.mkdir()
            if mutator is None:
                report = copy.deepcopy(base)
            else:
                report = mutator(copy.deepcopy(base))
            path = folder / source.name
            path.write_text(json.dumps(report, ensure_ascii=False), encoding='utf-8')
            PERF_FIXTURES, PERF_TOOL = folder, tool
            failures.clear()
            notes.clear()
            passed.clear()
            check_perf_report()
            found = [message for _section, message in failures]
            PERF_FIXTURES, PERF_TOOL = saved
            if expected is None:
                if found:
                    problems += 1
                    print('ПРОВАЛ %-22s годный отчёт отвергнут: %r'
                          % (name, found[:3]))
                else:
                    print('OK   %-22s принят' % name)
            elif any(expected in message for message in found):
                print('OK   %-22s отказ по своей причине: %s' % (name, expected))
            elif found:
                problems += 1
                print('ПРОВАЛ %-22s ожидалось %r, отказ по чужой причине: %r'
                      % (name, expected, found[:3]))
            else:
                problems += 1
                print('ПРОВАЛ %-22s ожидалось %r, отчёт принят — правило не работает'
                      % (name, expected))
    finally:
        PERF_FIXTURES, PERF_TOOL = saved
        shutil.rmtree(workdir, ignore_errors=True)

    if problems:
        print('ИТОГ САМОПРОВЕРКИ: ОТКАЗ (%d случаев, проблем %d)' % (total, problems))
        return 1
    print('ИТОГ САМОПРОВЕРКИ: OK (%d случаев)' % total)
    return 0


# ---------- запуск ----------

def main():
    if '--self-test' in sys.argv[1:]:
        report = perf_report_self_test()
        baseline = git_baseline_self_test()
        if report or baseline:
            return 2 if 2 in (report, baseline) else 1
        return 0
    missing = []
    if not ENTRY.is_file():
        missing.append('index-working-test.html')
    if not SW.is_file():
        missing.append('sw-working-test.js')
    if not WEBMANIFEST.is_file():
        missing.append('manifest-working-test.webmanifest')
    if not BUILD_TOOL.is_file():
        missing.append('tools/build-working-test.py')
    if not SOURCE_DIR.is_dir():
        missing.append('working-test/source/')
    if not MODULES_JSON.is_file():
        missing.append('working-test/modules.json')
    if not BUILD_MANIFEST.is_file():
        missing.append('working-test/build-manifest.json')
    if missing:
        print('НЕ ГОТОВО: рабочий релиз ещё не собран, нет: ' + ', '.join(missing))
        print('Проверка не запускалась, дефектов не зафиксировано, сборка не выполнялась.')
        return 2

    entry_text = read(ENTRY)
    sw_text = read(SW)
    webmanifest_text = read(WEBMANIFEST)
    manifest = json.loads(read(BUILD_MANIFEST))
    model = load_modules()
    sources = runtime_sources()
    build_id = manifest.get('version') if isinstance(manifest.get('version'), str) else ''

    run_section('вход/версия', check_entry, entry_text, build_id)
    run_section('релиз/история', check_release_sources)
    run_section('модули/порядок', check_modules, entry_text, model, manifest, build_id)
    run_section('хеши/манифест', check_hashes, entry_text, manifest, model)
    run_section('firebase/поставщик', check_firebase, runtime_texts(sources))
    run_section('firebase/поставщик', check_firebase_app_name, sources)
    run_section('SW', check_service_worker, sw_text, build_id)
    run_section('manifest/pwa', check_webmanifest, webmanifest_text)
    run_section('manifest/pwa', check_pwa_module, sources)
    run_section('изоляция', check_isolation, entry_text, sw_text, webmanifest_text,
                sources, manifest)
    run_section('хранилище', check_storage, sources)
    run_section('хранилище', check_session_cache_key, sources)
    run_section('полномочия', check_authority, sources, sw_text)
    run_section('node-проверки', check_generated_syntax, manifest, model)
    run_section('node-проверки', check_inline_eval_payloads, sources)
    run_section('node-проверки', node_check, [SW])
    run_section('node-тесты', node_tests)
    run_section('отрицательные сценарии', check_negative_behaviour)
    run_section('замер линии', check_perf_report)
    run_section('git-базис', check_git)

    print('== Независимая проверка релиза working test ==')
    print('Артефакты: %s, %s, %s, %s' % (rel(ENTRY), rel(SW), rel(WEBMANIFEST),
                                          rel(BUILD_MANIFEST)))
    print('Разделов без замечаний: %d' % len(passed))
    for section in passed:
        print('[OK] %s' % section)
    for section, message in failures:
        print('[ОШИБКА] %s: %s' % (section, message))
    for message in notes:
        print('[УЧТЕНО] %s' % message)
    for section, message in skipped:
        print('[НЕ ПРОВЕРЕНО] %s: %s' % (section, message))
    if failures:
        print('ИТОГ: ОШИБКА — %d замечание(й). Релиз не подтверждён.' % len(failures))
        return 1
    print('ИТОГ: УСПЕШНО — структура, версия, порядок модулей, хеши, изоляция, '
          'хранилище, полномочия и синтаксис проверены; сеть, Firebase и рабочая база '
          'не затрагивались.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
