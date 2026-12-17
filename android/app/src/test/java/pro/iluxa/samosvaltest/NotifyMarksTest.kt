package pro.iluxa.samosvaltest

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * План аудита 106, п.47: отметки уведомлений разделяются по пользователям.
 *
 * Прежняя служба (`NotifyService.kt` на `a64f45b0`, checkChat/checkBugs) держала
 * три глобальных ключа на телефон: `chat_after`, `bug_since_ms`, `bug_since_id`.
 * Смена пользователя переносила чужую отметку: новый человек получал пачку уже
 * показанных другому сообщений, а вернувшийся — терял то, что пришло в его
 * отсутствие (глобальную отметку перезаписал чужой опрос). Вторая ошибка того
 * же места: «первый опрос» определялся по пустой отметке, а не по факту
 * успешного чтения. Если первый ответ был пустым, отметка оставалась пустой, и
 * следующее новое сообщение снова считалось «первым» и молча съедалось.
 *
 * RED-версия этого файла гоняла те же сценарии через модель прежней службы
 * ([LegacyDriver]): общий слот на телефон, «первый опрос» по пустой отметке,
 * владелец ответа читается уже после него. GREEN — те же тесты через настоящие
 * [NotifyMarks] и хранилище с ключами по uid ([TestStore]); модель прежней
 * службы осталась в памяти отрицательным контролем. Саму связку `ShellSession`
 * ↔ `NotifyService` (Android в JVM не запускается) проверяет статически
 * `tests/android/shell.cjs`.
 *
 * Правка R1: модель ленты жалоб должна повторять сервер (`server/src/bug-events.mjs`:
 * `ORDER BY created_at DESC, id DESC LIMIT min(limit,200)`, служба просит
 * `limit=20`, фильтр `created_at > since`). Прежняя [bugTail] подавала ленту по
 * возрастанию и без окна 20 — это была ошибочная модель. В RED-прогоне
 * [bugFeed] нарочно остаётся такой, тесты падают по поведению
 * (`task47-r1-red.log`), а после исправления модели проходят
 * (`task47-r1-green.log`). Пара (время, номер) различает только уже доставленное
 * приложению: событие той же миллисекунды, что и отметка, сервер не пришлёт
 * (`created_at > since`), поэтому полноту выдачи одной миллисекунды тесты не
 * обещают.
 */

/** Сообщение ленты чата: номер и автор (свои сообщения не уведомляют). */
private data class Msg(val id: String, val author: String)

/** Событие ленты жалоб: миллисекунды, номер и важность для телефона. */
private data class Ev(val at: Long, val id: Long, val notify: Boolean = true)

/** Что умеет модель службы: вход, выход, опрос чата и жалоб. */
private interface Driver {
    val notifications: Int

    fun login(uid: String)
    fun logout()

    /**
     * Один опрос чата. Возврат — результат тика для расписания (нашлось ли
     * событие, `count > 0`), а [notifications] — сколько уведомлений реально
     * показано. Это разные вещи: первый опрос находит ленту и сбрасывает паузу
     * №45, но ничего не показывает. [server] получает отметку и отдаёт ленту
     * (как `/api/v1/chat?after=`). [duringRequest] — то, что случилось, пока
     * запрос был в пути: например, человек вышел и вошёл другим.
     */
    fun chat(duringRequest: () -> Unit = {}, server: (String) -> List<Msg>): Boolean

    /** Один опрос жалоб: сервер получает миллисекунды отметки; возврат — тик. */
    fun bugs(duringRequest: () -> Unit = {}, server: (Long) -> List<Ev>): Boolean
}

/**
 * Модель прежней службы (a64f45b0): один общий курсор на телефон, «первый
 * опрос» — по пустой отметке, владелец ответа выясняется после ответа.
 */
private class LegacyDriver : Driver {
    private var uid = ""
    private var after = ""
    private var sinceMs = 0L
    private var sinceId = 0L
    override var notifications = 0
        private set

    override fun login(uid: String) {
        this.uid = uid
    }

    // Прежний clear стирал только токены и профиль: отметки оставались.
    override fun logout() {
        uid = ""
    }

    override fun chat(duringRequest: () -> Unit, server: (String) -> List<Msg>): Boolean {
        if (uid.isEmpty()) return false
        val startedAfter = after
        val messages = server(startedAfter)
        duringRequest()
        // Прежняя служба читала uid уже после ответа (NotifyService.kt:89).
        val me = uid
        var lastId = startedAfter
        var foreign = 0
        for (m in messages) {
            if (m.id.isNotEmpty()) lastId = m.id
            if (m.author != me) foreign++
        }
        if (lastId.isNotEmpty() && lastId != startedAfter) after = lastId
        // «Первый опрос» определялся по пустой отметке, а не по успешному
        // чтению. Тик при этом сообщал находку (count > 0), но уведомление не
        // показывал — прежняя служба возвращала найденное и в первом опросе.
        if (startedAfter.isEmpty()) return foreign > 0
        if (foreign == 0) return false
        notifications++
        return true
    }

    override fun bugs(duringRequest: () -> Unit, server: (Long) -> List<Ev>): Boolean {
        if (uid.isEmpty()) return false
        val startedMs = sinceMs
        val startedId = sinceId
        val events = server(startedMs)
        duringRequest()
        var newestMs = startedMs
        var newestId = startedId
        var count = 0
        for (e in events) {
            if (e.at <= 0L) continue
            if (e.at > newestMs || (e.at == newestMs && e.id > newestId)) {
                newestMs = e.at
                newestId = e.id
            }
            if (e.at < startedMs || (e.at == startedMs && e.id <= startedId)) continue
            if (!e.notify) continue
            count++
        }
        if (newestMs > startedMs || newestId > startedId) {
            sinceMs = newestMs
            sinceId = newestId
        }
        // Та же ошибка: пустая отметка = «первый опрос», даже если чтение
        // уже было успешным и просто пустым. Тик сообщал находку и здесь.
        if (startedMs <= 0L) return count > 0
        if (count == 0) return false
        notifications++
        return true
    }
}

/** Лента чата в прямом порядке, как её отдаёт chat-store.mjs. */
private fun chatTail(all: List<Msg>, after: String): List<Msg> {
    val at = all.indexOfFirst { it.id == after }
    // Неизвестная отметка означает хвост ленты, а не пустоту (chat-store.mjs).
    return if (at < 0) all.takeLast(20) else all.drop(at + 1)
}

/**
 * Лента жалоб, как её отдаёт сервер (`server/src/bug-events.mjs`): фильтр
 * `created_at > since`, затем `ORDER BY created_at DESC, id DESC LIMIT
 * min(limit,200)`, а служба просит `limit=20`. Значит, окно — 20 самых новых,
 * и полноту одной миллисекунды модель не обещает: события ровно на `since`
 * сервер не пришлёт (`created_at > since`).
 */
private fun bugFeed(all: List<Ev>, sinceMs: Long): List<Ev> =
    all.filter { it.at > sinceMs }
        .sortedWith(compareByDescending<Ev> { it.at }.thenByDescending { it.id })
        .take(20)

/**
 * Хранилище телефона в памяти: ключ → значение. Переживает «перезапуск» —
 * новый драйвер с тем же хранилищем видит прежние отметки.
 */
private class TestStore {
    val data = mutableMapOf<String, String>()

    fun str(key: String): String = if (key.isEmpty()) "" else data[key] ?: ""

    fun put(key: String, value: String) {
        if (key.isNotEmpty()) data[key] = value
    }

    fun long(key: String): Long = data[key]?.toLongOrNull() ?: 0L

    fun putLong(key: String, value: Long) {
        if (key.isNotEmpty()) data[key] = value.toString()
    }

    fun flag(key: String): Boolean = key.isNotEmpty() && data[key] == "1"

    fun putFlag(key: String) {
        if (key.isNotEmpty()) data[key] = "1"
    }

    fun remove(keys: List<String>) = keys.forEach { data.remove(it) }
}

/**
 * Модель службы после правки: отметки по uid из настоящих [NotifyMarks],
 * владелец ответа проверяется до записи, выход стирает отметки своего
 * пользователя (как `ShellSession.clear`).
 */
private class NewDriver(private val store: TestStore) : Driver {
    private var uid = ""
    override var notifications = 0
        private set

    /** Самое новое важное событие последнего показа — для проверок. */
    var shownBug: Ev? = null
        private set

    /** Сколько важных событий покрыло последнее уведомление (окно сервера — 20). */
    var lastBugCount = 0
        private set

    override fun login(uid: String) {
        this.uid = uid
    }

    // Отметки при выходе не стираются: они привязаны к uid и без сеанса не
    // читаются (ShellSession.clear).
    override fun logout() {
        uid = ""
    }

    override fun chat(duringRequest: () -> Unit, server: (String) -> List<Msg>): Boolean {
        if (uid.isEmpty()) return false
        val starter = uid
        val known = NotifyMarks.Chat(
            after = store.str(NotifyMarks.chatAfterKey(starter)),
            ready = store.flag(NotifyMarks.chatReadyKey(starter)),
        )
        val messages = server(known.after)
        duringRequest()
        if (!NotifyMarks.owned(starter, uid)) return false
        val ids = messages.map { it.id }.filter { it.isNotEmpty() }
        val foreign = messages.count { it.author != starter }
        val plan = NotifyMarks.chatPlan(known, ids, foreign)
        if (plan.after != known.after) store.put(NotifyMarks.chatAfterKey(starter), plan.after)
        if (!known.ready) store.putFlag(NotifyMarks.chatReadyKey(starter))
        // Показ уведомления и результат тика — разные вещи: найденное
        // (`count > 0`) сбрасывает паузу №45 и в первом опросе, хотя
        // уведомление тогда не показывается.
        if (!plan.notify) return plan.count > 0
        notifications++
        return true
    }

    override fun bugs(duringRequest: () -> Unit, server: (Long) -> List<Ev>): Boolean {
        if (uid.isEmpty()) return false
        val starter = uid
        val msKey = NotifyMarks.bugSinceMsKey(starter)
        val idKey = NotifyMarks.bugSinceIdKey(starter)
        val readyKey = NotifyMarks.bugsReadyKey(starter)
        val known = NotifyMarks.Bugs(store.long(msKey), store.long(idKey), store.flag(readyKey))
        val events = server(known.ms)
        duringRequest()
        if (!NotifyMarks.owned(starter, uid)) return false
        val list = events.map { NotifyMarks.BugEvent(it.at, it.id, it.notify) }
        val plan = NotifyMarks.bugsPlan(known, list)
        if (plan.ms != known.ms || plan.id != known.id) {
            store.putLong(msKey, plan.ms)
            store.putLong(idKey, plan.id)
        }
        if (!known.ready) store.putFlag(readyKey)
        // Показ уведомления и результат тика — разные вещи: найденное
        // (`count > 0`) сбрасывает паузу №45 и в первом опросе, хотя
        // уведомление тогда не показывается.
        if (!plan.notify) return plan.count > 0
        shownBug = events[plan.firstIndex]
        lastBugCount = plan.count
        notifications++
        return true
    }
}

class NotifyMarksTest {

    private val store = TestStore()

    private fun driver(): Driver = NewDriver(store)

    private fun newDriver(): NewDriver = NewDriver(store)

    @Test
    fun `положительный контроль без смены пользователя — новое сообщение будит один раз`() {
        val d = driver()
        d.login("u-a")
        val feed = listOf(Msg("m1", "u-b"), Msg("m2", "u-b"))

        assertTrue("первый опрос находит ленту для расписания, но молчит", d.chat { chatTail(feed, it) })
        assertEquals("первый опрос не уведомляет", 0, d.notifications)

        val withNew = feed + Msg("m3", "u-b")
        assertTrue("следующее новое сообщение видно", d.chat { chatTail(withNew, it) })
        assertEquals("ровно одно уведомление", 1, d.notifications)
        assertFalse("повторный опрос без нового молчит", d.chat { chatTail(withNew, it) })
        assertEquals("повторов нет", 1, d.notifications)
    }

    @Test
    fun `первый пустой ответ чата не прячет следующее новое сообщение`() {
        val d = driver()
        d.login("u-a")
        assertFalse("первый ответ пуст — уведомлять не о чем", d.chat { emptyList() })
        val feed = listOf(Msg("m1", "u-b"))
        assertTrue("после успешного пустого чтения новое сообщение видно",
            d.chat { chatTail(feed, it) })
        assertEquals(1, d.notifications)
    }

    @Test
    fun `первый пустой ответ жалоб не прячет первое новое событие`() {
        val d = driver()
        d.login("u-admin")
        assertFalse("пустая история жалоб молчит", d.bugs { emptyList() })
        val feed = listOf(Ev(1_000L, 7L))
        assertTrue("первое новое событие жалоб видно", d.bugs { bugFeed(feed, it) })
        assertEquals(1, d.notifications)
        assertFalse("повтор того же события молчит", d.bugs { bugFeed(feed, it) })
        assertEquals(1, d.notifications)
    }

    @Test
    fun `А в Б в А — Б не получает показанное А, А не теряет пропущенное`() {
        val d = driver()
        val feed = mutableListOf(Msg("m1", "u-b"), Msg("m2", "u-b"))
        d.login("u-a")
        assertTrue(d.chat { chatTail(feed, it) }) // А запомнил ленту молча (тик нашёл, показа нет)
        feed += Msg("m3", "u-b")
        assertTrue("А видит новое сообщение", d.chat { chatTail(feed, it) })
        assertEquals(1, d.notifications)

        // Б входит на тот же телефон: его отметки не существует, сервер
        // отдаёт хвост ленты — он не должен звучать как новые уведомления.
        d.logout()
        d.login("u-b")
        assertFalse("Б не получает пачку показанного А", d.chat { chatTail(feed, it) })
        assertEquals("у Б пока ноль уведомлений", 1, d.notifications)

        // Б получает своё новое сообщение и сдвигает свою отметку на m4.
        // Автор m4 — третий человек: сообщение чужое и для А, и для Б.
        feed += Msg("m4", "u-c")
        assertTrue("Б видит новое сообщение", d.chat { chatTail(feed, it) })
        assertEquals(2, d.notifications)

        // А возвращается: m4 пришло, пока его не было, и забрал его опрос Б.
        // Чужая отметка не должна отнять у А это сообщение.
        d.logout()
        d.login("u-a")
        assertTrue("А не теряет сообщение, пришедшее без него",
            d.chat { chatTail(feed, it) })
        assertEquals(3, d.notifications)
        assertFalse("возврат А не повторяет уже виденное", d.chat { chatTail(feed, it) })
        assertEquals(3, d.notifications)
    }

    @Test
    fun `смена пользователя во время запроса не приписывает ответ новому`() {
        val d = driver()
        val feed = mutableListOf(Msg("m1", "u-b"))
        d.login("u-a")
        assertTrue("А находит ленту для расписания, но молчит", d.chat { chatTail(feed, it) })
        feed += Msg("m2", "u-a")

        // Пока ответ на опрос А летел, человек вышел и вошёл как Б.
        assertFalse("ответ, начатый А, не уведомляет Б",
            d.chat(duringRequest = { d.logout(); d.login("u-b") }) { chatTail(feed, it) })
        assertEquals("Б ничего не получил", 0, d.notifications)

        assertTrue("первый опрос Б находит ленту, но не показывает", d.chat { chatTail(feed, it) })
        assertEquals("пачки у Б нет", 0, d.notifications)
        feed += Msg("m3", "u-a")
        assertTrue("новое сообщение Б после смены видно", d.chat { chatTail(feed, it) })
        assertEquals(1, d.notifications)
    }

    @Test
    fun `перезапуск сохраняет раздельные отметки`() {
        val d = driver()
        val feed = mutableListOf(Msg("m1", "u-b"))
        d.login("u-a")
        d.chat { chatTail(feed, it) }
        feed += Msg("m2", "u-b")
        assertTrue(d.chat { chatTail(feed, it) })

        // Перезапуск приложения: тот же телефон, та же лента, служба новая.
        val restart = driver()
        restart.login("u-a")
        assertFalse("после перезапуска А не получает повторов", restart.chat { chatTail(feed, it) })
        restart.logout()
        restart.login("u-b")
        assertFalse("после перезапуска Б не получает чужое", restart.chat { chatTail(feed, it) })
        assertEquals("у Б ноль уведомлений", 0, restart.notifications)
        feed += Msg("m3", "u-a")
        assertTrue("Б видит своё новое после перезапуска", restart.chat { chatTail(feed, it) })
    }

    @Test
    fun `выход из сессии не оставляет чужую отметку активной`() {
        val d = driver()
        val feed = mutableListOf(Msg("m1", "u-c"))
        d.login("u-a")
        d.chat { chatTail(feed, it) } // А запомнил ленту молча
        // m2 пришло до выхода: А его ещё не забирал, и его отметка стоит на m1.
        feed += Msg("m2", "u-c")
        d.logout()
        assertEquals("выход сам не уведомляет", 0, d.notifications)

        // Б входит на тот же телефон. Его первый опрос — только своя отметка:
        // хвост ленты, включая m2, не звучит пачкой, даже если у А отметка
        // уже стояла на m1.
        d.login("u-b")
        assertTrue("после выхода Б находит ленту, но не показывает",
            d.chat { chatTail(feed, it) })
        assertEquals("Б ничего не получил", 0, d.notifications)
        feed += Msg("m3", "u-c")
        assertTrue("своё новое Б видит", d.chat { chatTail(feed, it) })
        assertEquals(1, d.notifications)
    }

    @Test
    fun `пустой uid не опрашивает и не пишет отметки`() {
        val d = driver()
        val feed = listOf(Msg("m1", "u-b"))
        // Сеанса нет: опрос не начинается, сервер не зовут.
        assertFalse("без пользователя опроса нет", d.chat { error("сервер не должен вызываться") })
        d.login("u-a")
        assertTrue("первый опрос после входа находит ленту, но молчит", d.chat { chatTail(feed, it) })
        assertEquals(0, d.notifications)
    }

    @Test
    fun `жалобы — пара время и номер двигает отметку на больший номер в одной выдаче`() {
        val d = newDriver()
        d.login("u-admin")
        // Первая выдача: два события одной миллисекунды, сервер отдаёт DESC.
        val batch = listOf(Ev(1_000L, 6L), Ev(1_000L, 5L))
        assertTrue("тик видит два события", d.bugs { bugFeed(batch, it) })
        assertEquals("первая выдача молчит", 0, d.notifications)
        assertEquals("отметка на меньшей миллисекунде", 1_000L,
            store.long(NotifyMarks.bugSinceMsKey("u-admin")))
        assertEquals("отметка на большем номере", 6L,
            store.long(NotifyMarks.bugSinceIdKey("u-admin")))
        // Ту же миллисекунду сервер уже не отдаёт (`created_at > since`), поэтому
        // повтора нет — но и полноту этой миллисекунды пара не обещает.
        assertFalse("повтор той же миллисекунды сервер не отдаёт",
            d.bugs { bugFeed(batch, it) })
        assertEquals("повторов нет", 0, d.notifications)
        // Следующая миллисекунда видна и показывает самое новое событие.
        val later = listOf(Ev(2_000L, 20L)) + batch
        assertTrue(d.bugs { bugFeed(later, it) })
        assertEquals(1, d.notifications)
        assertEquals(Ev(2_000L, 20L), d.shownBug)
    }

    @Test
    fun `служебное событие жалоб не будит, но двигает отметку`() {
        val d = driver()
        d.login("u-admin")
        val feed = mutableListOf(Ev(1_000L, 5L, notify = false))
        d.bugs { bugFeed(feed, it) }
        feed += Ev(2_000L, 6L)
        assertTrue("важное событие после служебного видно", d.bugs { bugFeed(feed, it) })
        assertEquals(1, d.notifications)
        assertFalse("служебное не повторяется", d.bugs { bugFeed(feed, it) })
    }

    @Test
    fun `ключи отметок разных пользователей не совпадают и не равны прежнему общему`() {
        val keysA = NotifyMarks.keys("u-a")
        val keysB = NotifyMarks.keys("u-b")
        assertEquals("пять ключей на пользователя", 5, keysA.size)
        assertEquals("ключей столько же у второго", 5, keysB.size)
        assertTrue("ключи двух людей не пересекаются", keysA.intersect(keysB.toSet()).isEmpty())
        for (legacy in listOf(NotifyMarks.CHAT_AFTER, NotifyMarks.BUG_SINCE_MS, NotifyMarks.BUG_SINCE_ID)) {
            assertFalse("ключ $legacy снова общий", keysA.contains(legacy))
            assertTrue("ключ $legacy не привязан к uid",
                keysA.filter { legacy in it }.all { it.endsWith(":u-a") })
        }
        assertEquals("без пользователя ключа нет", "", NotifyMarks.chatAfterKey(""))
        assertEquals("без пользователя пары нет", "", NotifyMarks.bugSinceMsKey(""))
        assertTrue("пустой uid не даёт ключей", NotifyMarks.keys("").all { it.isEmpty() })
    }

    @Test
    fun `ответ принадлежит только тому, кто начал опрос`() {
        assertTrue(NotifyMarks.owned("u-a", "u-a"))
        assertFalse("выход во время запроса", NotifyMarks.owned("u-a", ""))
        assertFalse("смена пользователя", NotifyMarks.owned("u-a", "u-b"))
        assertFalse("пустой uid не владелец", NotifyMarks.owned("", ""))
        assertFalse("ответ без владельца", NotifyMarks.owned("", "u-a"))
    }

    @Test
    fun `прежняя общая отметка не назначается новому пользователю`() {
        // Обновление поверх версии с общими ключами: на диске лежат прежние
        // отметки, которые писал кто-то из прошлых входов.
        val upgraded = TestStore()
        upgraded.data[NotifyMarks.CHAT_AFTER] = "m9"
        upgraded.data[NotifyMarks.BUG_SINCE_MS] = "9000"
        upgraded.data[NotifyMarks.BUG_SINCE_ID] = "90"
        val d = NewDriver(upgraded)
        d.login("u-a")
        val feed = listOf(Msg("m1", "u-b"), Msg("m9", "u-b"))
        assertTrue("первый опрос после обновления находит ленту", d.chat { chatTail(feed, it) })
        assertEquals("старая отметка не съедена", "m9", upgraded.data[NotifyMarks.CHAT_AFTER])
        assertEquals("старая общая отметка не переписана", "m9",
            upgraded.data[NotifyMarks.chatAfterKey("u-a")])
        assertEquals("уведомлений нет", 0, d.notifications)
    }

    @Test
    fun `отрицательный контроль в памяти — прежняя служба прячет новое после пустого ответа`() {
        val legacy = LegacyDriver()
        legacy.login("u-a")
        assertFalse(legacy.chat { emptyList() })
        val feed = listOf(Msg("m1", "u-b"))
        // Прежняя служба находит сообщение (тик true), но не показывает его:
        // пустая отметка снова считается «первым опросом», и m1 съедается.
        assertTrue("модель прежней службы: тик находит новое", legacy.chat { chatTail(feed, it) })
        assertEquals("модель прежней службы: новое после пустого ответа не показано",
            0, legacy.notifications)

        val fixed = NewDriver(TestStore())
        fixed.login("u-a")
        assertFalse(fixed.chat { emptyList() })
        assertTrue("исправленная служба показывает новое", fixed.chat { chatTail(feed, it) })
        assertEquals("исправленная служба показала", 1, fixed.notifications)
    }

    @Test
    fun `первая непустая лента — тик сообщает находку, но уведомления нет в обеих моделях`() {
        // Результат тика (нашлось ли событие, `count > 0`) и показ уведомления —
        // разные вещи: первая непустая лента сбрасывает паузу №45, но ничего не
        // показывает. Проверяем обе модели службы.
        for (d in listOf<Driver>(LegacyDriver(), NewDriver(TestStore()))) {
            d.login("u-a")
            assertTrue("чат: первая непустая лента — находка для расписания",
                d.chat { chatTail(listOf(Msg("m1", "u-b")), it) })
            assertEquals("чат: но показа нет", 0, d.notifications)

            d.login("u-admin")
            assertTrue("жалобы: первая непустая лента — находка для расписания",
                d.bugs { bugFeed(listOf(Ev(1_000L, 5L)), it) })
            assertEquals("жалобы: но показа нет", 0, d.notifications)
        }
    }

    @Test
    fun `жалобы приходят по убыванию — уведомление и отметка на самом новом`() {
        val d = newDriver()
        d.login("u-admin")
        // Молча ставим отметку на 1000/10.
        d.bugs { bugFeed(listOf(Ev(1_000L, 10L)), it) }
        assertEquals(0, d.notifications)

        // Сервер отдаёт DESC: сначала самое новое. Два новых события сразу.
        val feed = listOf(Ev(3_000L, 30L), Ev(2_000L, 20L), Ev(1_000L, 10L))
        assertTrue(d.bugs { bugFeed(feed, it) })
        assertEquals("одно уведомление о пачке", 1, d.notifications)
        assertEquals("показано про самое новое событие", Ev(3_000L, 30L), d.shownBug)
        assertEquals("в уведомление попало два новых", 2, d.lastBugCount)
        assertEquals("отметка на самом новом времени", 3_000L,
            store.long(NotifyMarks.bugSinceMsKey("u-admin")))
        assertEquals("отметка на самом новом номере", 30L,
            store.long(NotifyMarks.bugSinceIdKey("u-admin")))
        assertFalse("повтор той же выдачи молчит", d.bugs { bugFeed(feed, it) })
        assertEquals(1, d.notifications)
    }

    @Test
    fun `граница 20 из 21 — сервер отдаёт только 20 самых новых`() {
        val d = newDriver()
        d.login("u-admin")
        d.bugs { bugFeed(listOf(Ev(1_000L, 1L)), it) } // база, молча
        assertEquals(0, d.notifications)

        // 21 новое событие: 2000..22000. LIMIT 20 отбрасывает самое старое
        // (2000), поэтому в уведомление попадает 20, а не 21.
        val fresh = (1..21).map { Ev(1_000L + it * 1_000L, (100 + it).toLong()) }
        val feed = fresh.reversed() + Ev(1_000L, 1L) // DESC, как у сервера
        assertTrue(d.bugs { bugFeed(feed, it) })
        assertEquals("показано 20 из 21", 20, d.lastBugCount)
        assertEquals("уведомление про самое новое", Ev(22_000L, 121L), d.shownBug)
        assertEquals("отметка на самом новом времени", 22_000L,
            store.long(NotifyMarks.bugSinceMsKey("u-admin")))
        assertEquals("отметка на самом новом номере", 121L,
            store.long(NotifyMarks.bugSinceIdKey("u-admin")))
        assertFalse("следующая выдача пуста", d.bugs { bugFeed(feed, it) })
    }

    @Test
    fun `firstIndex с отбором видов — уведомление о самом новом важном событии`() {
        val d = newDriver()
        d.login("u-admin")
        d.bugs { bugFeed(listOf(Ev(1_000L, 10L)), it) } // база
        assertEquals(0, d.notifications)

        // DESC: самое новое (4000) — служебное, его не показываем; важное
        // самое новое — 3000. Отметка всё равно двигается на 4000.
        val feed = listOf(
            Ev(4_000L, 40L, notify = false),
            Ev(3_000L, 30L, notify = true),
            Ev(2_000L, 20L, notify = true),
            Ev(1_000L, 10L),
        )
        assertTrue(d.bugs { bugFeed(feed, it) })
        assertEquals("важных новых два", 2, d.lastBugCount)
        assertEquals("показано самое новое важное, а не служебное", Ev(3_000L, 30L), d.shownBug)
        assertEquals("отметка на самом новом вообще", 4_000L,
            store.long(NotifyMarks.bugSinceMsKey("u-admin")))
        assertEquals("номер тоже на самом новом", 40L,
            store.long(NotifyMarks.bugSinceIdKey("u-admin")))
        assertFalse("повтор молчит", d.bugs { bugFeed(feed, it) })
    }

    @Test
    fun `поздний ответ жалоб при смене А в Б не приписывается Б, обе отметки целы`() {
        val d = newDriver()
        d.login("u-a")
        d.bugs { bugFeed(listOf(Ev(1_000L, 10L)), it) } // А запомнил ленту молча
        assertEquals("А пока молчит", 0, d.notifications)
        assertTrue("А готов", store.flag(NotifyMarks.bugsReadyKey("u-a")))

        // Пришло новое событие. Пока ответ на опрос А летел, вышел А и вошёл Б.
        val feed = listOf(Ev(2_000L, 20L), Ev(1_000L, 10L))
        assertFalse("поздний ответ А не уведомляет Б",
            d.bugs(duringRequest = { d.logout(); d.login("u-b") }) { bugFeed(feed, it) })
        assertEquals("Б ничего не получил", 0, d.notifications)

        // Отметки А остались на базе: пришедшее без него он не потерял.
        assertEquals("отметка А на базе", 1_000L, store.long(NotifyMarks.bugSinceMsKey("u-a")))
        assertEquals("номер А на базе", 10L, store.long(NotifyMarks.bugSinceIdKey("u-a")))
        assertTrue("признак А цел", store.flag(NotifyMarks.bugsReadyKey("u-a")))
        // Ответ А не выставил Б ни отметку, ни признак.
        assertEquals("у Б отметки нет", 0L, store.long(NotifyMarks.bugSinceMsKey("u-b")))
        assertEquals("у Б номера нет", 0L, store.long(NotifyMarks.bugSinceIdKey("u-b")))
        assertFalse("ready Б не тронут", store.flag(NotifyMarks.bugsReadyKey("u-b")))

        // Первый опрос Б — только своя отметка, без пачки.
        assertTrue("Б: первая непустая лента — находка", d.bugs { bugFeed(feed, it) })
        assertEquals("Б без пачки", 0, d.notifications)
        assertTrue("Б стал готов", store.flag(NotifyMarks.bugsReadyKey("u-b")))

        // Возврат А видит событие, пришедшее в его отсутствие.
        d.logout()
        d.login("u-a")
        assertTrue("А видит событие, пришедшее без него", d.bugs { bugFeed(feed, it) })
        assertEquals("ровно одно уведомление", 1, d.notifications)
        assertEquals(Ev(2_000L, 20L), d.shownBug)
    }
}
