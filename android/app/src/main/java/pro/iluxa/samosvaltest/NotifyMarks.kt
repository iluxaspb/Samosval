package pro.iluxa.samosvaltest

/**
 * Отметки уведомлений по пользователям (план аудита 106, п.47).
 *
 * Раньше служба держала три глобальных ключа на телефон: `chat_after`,
 * `bug_since_ms`, `bug_since_id` (ShellSession.kt на `a64f45b0`). Смена
 * пользователя переносила чужую отметку: новый человек получал пачку уже
 * показанных другому сообщений, а вернувшийся — терял то, что пришло в его
 * отсутствие, потому что глобальную отметку перезаписал чужой опрос.
 *
 * Здесь чистая часть: как называются ключи, кому принадлежит ответ и что
 * делать с успешным чтением ленты. Хранилище (`ShellSession`) только пишет и
 * читает по готовому ключу, служба (`NotifyService`) только зовёт сервер.
 * Без `android.*` — проверяется в JVM ([NotifyMarksTest]).
 *
 * Вторая ошибка того же места: «первый опрос» определялся по пустой отметке, а
 * не по факту успешного чтения. Если первый ответ был пустым, отметка оставалась
 * пустой, и следующее новое сообщение снова считалось «первым» и молча
 * съедалось. Поэтому у каждой ленты есть отдельный признак [Chat.ready] /
 * [Bugs.ready]: он ставится после *любого* успешного ответа, в том числе
 * пустого, и только он выключает «первый опрос».
 *
 * Совместимость с прежними ключами: старые глобальные отметки не читаются и
 * никому не назначаются — владельца отметки доказать нельзя (на телефоне могли
 * входить разные люди), поэтому обновление для каждого пользователя начинает с
 * чистого листа. Сами старые ключи на диске не удаляются, они просто больше не
 * участвуют в решении.
 */
object NotifyMarks {
    /** Прежние глобальные имена; теперь к ним добавляется uid. */
    const val CHAT_AFTER = "chat_after"
    const val BUG_SINCE_MS = "bug_since_ms"
    const val BUG_SINCE_ID = "bug_since_id"

    /** «Первое успешное чтение уже было» — отдельно для каждой ленты и uid. */
    const val CHAT_READY = "chat_ready"
    const val BUGS_READY = "bugs_ready"

    /** Пустой uid ключа не имеет: отметку не к кому привязать. */
    fun key(base: String, uid: String): String = if (uid.isEmpty()) "" else "$base:$uid"

    fun chatAfterKey(uid: String): String = key(CHAT_AFTER, uid)
    fun bugSinceMsKey(uid: String): String = key(BUG_SINCE_MS, uid)
    fun bugSinceIdKey(uid: String): String = key(BUG_SINCE_ID, uid)
    fun chatReadyKey(uid: String): String = key(CHAT_READY, uid)
    fun bugsReadyKey(uid: String): String = key(BUGS_READY, uid)

    /**
     * Все пять ключей пользователя. По ним `clear` стирает его отметки при
     * выходе и по ним же видно, что ключи разных людей не совпадают.
     */
    fun keys(uid: String): List<String> = listOf(
        chatAfterKey(uid), bugSinceMsKey(uid), bugSinceIdKey(uid),
        chatReadyKey(uid), bugsReadyKey(uid),
    )

    /**
     * Принадлежит ли ответ тому, кто начал опрос. Uid читается до запроса, а не
     * после: иначе ответ, начатый А, после смены пользователя выглядел бы
     * ответом Б, и Б получил бы чужое уведомление и чужую отметку.
     */
    fun owned(starter: String, current: String): Boolean =
        starter.isNotEmpty() && starter == current

    /** Отметка ленты чата: номер последнего сообщения и признак первого чтения. */
    data class Chat(val after: String = "", val ready: Boolean = false)

    /**
     * Что делать с ответом чата. [ids] — номера сообщений в порядке ответа,
     * [foreign] — сколько из них чужих (свои не уведомляют).
     *
     * До первого успешного чтения ответ только ставит отметку: иначе после
     * входа телефон получал бы пачку обо всей ленте. Признак [ChatPlan.ready]
     * выключает это правило навсегда — даже если первое чтение было пустым.
     * [ChatPlan.count] сохранён для расписания №45: найденные сообщения
     * сбрасывают паузу и в первом опросе, хотя уведомления не показываются.
     */
    data class ChatPlan(val notify: Boolean, val after: String, val count: Int, val ready: Boolean)

    fun chatPlan(known: Chat, ids: List<String>, foreign: Int): ChatPlan {
        val last = ids.lastOrNull { it.isNotEmpty() } ?: known.after
        return ChatPlan(
            notify = known.ready && foreign > 0,
            after = last,
            count = foreign,
            ready = true,
        )
    }

    /** Отметка жалоб — пара «миллисекунды события + его номер». */
    data class Bugs(val ms: Long = 0L, val id: Long = 0L, val ready: Boolean = false)

    /** Событие жалоб: время `at` (мс), номер `id`, важность для телефона. */
    data class BugEvent(val at: Long, val id: Long, val notify: Boolean)

    /**
     * План по ответу ленты жалоб. Отметка двигается только вперёд и только
     * по паре (время, номер): события одной миллисекунды различаются номером.
     *
     * Пара различает лишь уже доставленное приложению: сервер отдаёт строки
     * с `created_at > since`, поэтому событие той же миллисекунды, что и
     * отметка, сервер не пришлёт вовсе — это ограничение сервера, а не
     * доказательство, что клиент получил все события той миллисекунды.
     *
     * [BugsPlan.count] — сколько важных событий новее отметки (для расписания
     * №45), [BugsPlan.firstIndex] — первое из них (из него берутся текст и
     * карточка уведомления).
     */
    data class BugsPlan(
        val notify: Boolean,
        val count: Int,
        val firstIndex: Int,
        val ms: Long,
        val id: Long,
        val ready: Boolean,
    )

    fun bugsPlan(known: Bugs, events: List<BugEvent>): BugsPlan {
        var newestMs = known.ms
        var newestId = known.id
        var count = 0
        var first = -1
        events.forEachIndexed { index, e ->
            if (e.at <= 0L) return@forEachIndexed
            if (e.at > newestMs || (e.at == newestMs && e.id > newestId)) {
                newestMs = e.at
                newestId = e.id
            }
            if (e.at < known.ms || (e.at == known.ms && e.id <= known.id)) return@forEachIndexed
            if (!e.notify) return@forEachIndexed
            if (count == 0) first = index
            count++
        }
        return BugsPlan(
            notify = known.ready && count > 0,
            count = count,
            firstIndex = first,
            ms = newestMs,
            id = newestId,
            ready = true,
        )
    }
}
