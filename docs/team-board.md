# Общая доска работ Samosval

Несколько чатов OpenCode правят приложение в разных worktree. Без общей доски два чата
могут одновременно менять один файл и потерять правки друг друга. Доска — это общий
журнал аренды файлов и резерва тестовых версий.

Хранилище: `/home/iluxa/samosval-team/` (`board.json`, `versions.json`), вне worktree.
Путь переопределяется переменной `SAMOSVAL_TEAM_BOARD_DIR` (используется в тестах).

## Правило

**Перед правкой файлов возьми их в работу.** Держи аренду, пока работаешь:
раз в 10–15 минут продлевай её через `heartbeat`, в конце — `release`.

## Команды

```bash
# что сейчас занято
node tools/team-board.mjs status
node tools/team-board.mjs status --json

# взять файлы (TTL по умолчанию 45 минут)
node tools/team-board.mjs claim --chat чат-1 --task "правка таблицы" \
  --files "working-test/src/tabel.js,working-test/src/tabel.css"
node tools/team-board.mjs claim --chat чат-1 --task "фичи" \
  --files "working-test/source/features/" --ttl 60

# продлить аренду
node tools/team-board.mjs heartbeat --chat чат-1

# освободить всё или часть
node tools/team-board.mjs release --chat чат-1
node tools/team-board.mjs release --chat чат-1 --files "working-test/src/tabel.css"

# следующий номер тестовой версии
node tools/team-board.mjs version --peek          # только посмотреть
node tools/team-board.mjs version --chat чат-1    # зарезервировать за чатом

# короткий markdown-отчёт для вставки в чат
node tools/team-board.mjs board
```

Каталог с `/` на конце пересекается со всем внутри: аренда
`working-test/source/features/` не даст занять `working-test/source/features/app.js`.

## Если claim отказал (код 2)

В выводе будет, кто держит файл, с какого времени и какая у него задача.

1. Не правьте файл и не обходите доску.
2. Свяжитесь с владельцем аренды или выберите другой файл.
3. Если чат явно бросил работу, а TTL ещё не истёк — владелец аренды делает
   `release`, либо используйте `claim --force` осознанно: он перехватит файлы.
4. Просроченная аренда (старше TTL) не блокирует: она снимается сама при следующем claim.

Версия резервируется один раз за чатом: повторный `version --chat` вернёт тот же номер,
другому чату достанется следующий свободный.

## Плагин

Плагин `team-lease` делает то же самое автоматически: перед правкой файла чат сам
смотрит доску и, если файл держит другой живой чат, получает отказ с объяснением —
второй чат ждёт или берёт другую задачу, а не перезаписывает работу.

Что он делает:

- **Перед правкой** (`edit`, `write`, `patch`) проверяет каждый файл. Свободен —
  молча берёт аренду на этот чат (TTL 45 минут), чтобы другие чаты увидели занятость.
  Занят другим живым чатом — отказывает текстом: «Файл … сейчас правит чат … (задача: …,
  взял в ЧЧ:ММ). Подожди или возьми другую задачу».
- **После правки** продлевает аренду (heartbeat), пока чат работает.
- Своя аренда не мешает, просроченная (старше TTL) не блокирует.
- Трогает только пути Samosval (в пути есть `samosval` или `opencode/worktree`);
  чужие проекты не блокируются.
- Ошибка доски (нет каталога, битый JSON, нет прав) **не блокирует** работу: плагин
  один раз пишет причину в stderr и дальше молчит.

Настройки:

| Переменная | Что делает |
|---|---|
| `SAMOSVAL_TEAM_LEASE=off` | полностью выключает проверки (до перезапуска сервиса) |
| `SAMOSVAL_TEAM_BOARD_DIR` | другой каталог доски (по умолчанию `/home/iluxa/samosval-team`) |
| `SAMOSVAL_TEAM_PATH_MARKERS` | свои маркеры путей через запятую, в дополнение к двум штатным |

Установка: запись в `~/.config/opencode/opencode.json` → `plugins`:

```json
{ "package": "/home/iluxa/.local/share/opencode/worktree/83b6a4/team-board/opencode-plugin/team-lease" }
```

Проверка: `~/.opencode/bin/opencode plugin list` — в списке должен быть
`samosval.team-lease`. Тесты плагина: `node --test opencode-plugin/team-lease/lease.test.js`.

**Если пришёл отказ.** Файл занят, это не ошибка плагина: не обходите доску.
Посмотрите `node tools/team-board.mjs status`, возьмите другую задачу или подождите.
Если чат-владелец явно бросил работу — попросите его сделать `release` (или
`claim --force`, осознанно). Если плагин мешает аварийно — `SAMOSVAL_TEAM_LEASE=off`
и перезапуск сервиса `~/.opencode/bin/opencode service restart`.
