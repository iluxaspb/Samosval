package pro.iluxa.samosvaltest

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

private const val HOUR_MS = 3_600_000L

/**
 * План аудита 106, п.45: фоновые опросы NotifyService.
 *
 * Старое расписание — фиксированные 20 с после каждого тика
 * (NotifyService.kt:45–47 на c2c3bd73: сначала tick, затем delay(TICK_MS)).
 * Новое — чистая политика [NotifySchedule]: в тишине пауза растёт
 * 20 → 25 → 30 с, после события сразу возвращается к 20 с.
 *
 * Модель идёт по одному потоку событий на управляемых часах за час
 * [0, HOUR_MS): запросы чата и жалоб считаются раздельно, роли обычного
 * пользователя и администратора — раздельно. Пауза после тика и полная
 * задержка доставки — разные величины: в задержку входят сетевой ответ и
 * порядок «сначала чат, затем жалобы» (NotifyService.kt:74–81).
 *
 * Это модель планировщика в памяти, а не измерение на телефоне: батарея,
 * реальная сеть и сон ОС здесь не измеряются.
 */
class NotifyScheduleTest {

    /** Старое расписание: фиксированные 20 с, счётчик тишины не растёт. */
    private val oldPause: (Boolean, Int) -> NotifySchedule.Plan =
        { _, _ -> NotifySchedule.Plan(20_000L, 0) }

    /** Новое расписание — проверяемая политика. */
    private val newPause: (Boolean, Int) -> NotifySchedule.Plan = NotifySchedule::afterTick

    /**
     * Модель цикла службы: тик (чат, затем жалобы только у администратора),
     * потом пауза из политики. Запрос видит событие, только если начался
     * строго после него. Длительности ответов ненулевые, если заданы.
     */
    private class Sim(
        private val pause: (Boolean, Int) -> NotifySchedule.Plan,
        private val admin: Boolean = false,
        private val enabled: Boolean = true,
        private val session: Boolean = true,
        private val dChat: Long = 0,
        private val dBug: Long = 0,
        private val activityEveryTick: Boolean = false,
    ) {
        val tickStarts = mutableListOf<Long>()
        val pauses = mutableListOf<Long>()
        val chat = mutableListOf<Pair<Long, Long>>()
        val bugs = mutableListOf<Pair<Long, Long>>()

        fun run(horizon: Long) {
            val doing = enabled && session
            var start = 0L
            var silent = 0
            while (start < horizon) {
                tickStarts += start
                var end = start
                if (doing) {
                    end += dChat
                    chat += start to end
                    if (admin) {
                        val bugStart = end
                        end += dBug
                        bugs += bugStart to end
                    }
                }
                val plan = pause(doing && activityEveryTick, silent)
                pauses += plan.pauseMs
                silent = plan.silentTicks
                start = end + plan.pauseMs
            }
        }
    }

    /** Полная задержка события до конца первого запроса, начатого после него. */
    private fun deliveryDelay(eventAt: Long, requests: List<Pair<Long, Long>>): Long =
        requests.first { it.first > eventAt }.second - eventAt

    @Test
    fun `положительный контроль старый такт 20 с даёт 180 обращений за час`() {
        val normal = Sim(oldPause).apply { run(HOUR_MS) }
        assertEquals("чат обычного пользователя", 180, normal.chat.size)
        assertEquals("жалобы обычному пользователю не опрашиваются", 0, normal.bugs.size)
        assertEquals("первый запуск сразу, не позже", 0L, normal.tickStarts.first())
        assertEquals("последний тик перед границей часа", 3_580_000L, normal.tickStarts.last())
        assertFalse("тик на самой границе 3600 с не считается", normal.tickStarts.contains(HOUR_MS))
        assertTrue("пауза старого расписания ровно 20 с", normal.pauses.all { it == 20_000L })

        val admin = Sim(oldPause, admin = true).apply { run(HOUR_MS) }
        assertEquals(180, admin.chat.size)
        assertEquals(180, admin.bugs.size)
    }

    @Test
    fun `в тишине пауза растёт и за час 121 обращение вместо 180 у обеих ролей`() {
        val normal = Sim(newPause).apply { run(HOUR_MS) }
        assertEquals("чат", 121, normal.chat.size)
        assertEquals(0, normal.bugs.size)
        assertEquals("паузы 20, 25, 30 с", listOf(20_000L, 25_000L, 30_000L), normal.pauses.take(3))
        assertEquals("дальше потолок 30 с", 30_000L, normal.pauses.maxOrNull())
        assertEquals("короче базовых 20 с не бывает", 20_000L, normal.pauses.minOrNull())
        assertTrue("пауза не больше 30 с", normal.pauses.all { it <= 30_000L })
        assertEquals("последний тик 3585 с", 3_585_000L, normal.tickStarts.last())
        assertFalse("тик на границе 3600 с не считается", normal.tickStarts.contains(HOUR_MS))

        val admin = Sim(newPause, admin = true).apply { run(HOUR_MS) }
        assertEquals("чат администратора", 121, admin.chat.size)
        assertEquals("жалобы администратора", 121, admin.bugs.size)
        assertEquals(normal.chat.map { it.first }, admin.chat.map { it.first })
    }

    @Test
    fun `при активности частота не ниже старой 180 обращений`() {
        val normal = Sim(newPause, activityEveryTick = true).apply { run(HOUR_MS) }
        assertEquals(180, normal.chat.size)
        assertEquals(0, normal.bugs.size)
        assertTrue("при событии пауза сразу базовая 20 с", normal.pauses.all { it == 20_000L })

        val admin = Sim(newPause, admin = true, activityEveryTick = true).apply { run(HOUR_MS) }
        assertEquals(180, admin.chat.size)
        assertEquals(180, admin.bugs.size)
    }

    @Test
    fun `первый запрос сразу, без сеанса и при выключенных уведомлениях запросов нет`() {
        for (pause in listOf(oldPause, newPause)) {
            assertEquals("первый запуск не удлиняется", 0L,
                Sim(pause).apply { run(HOUR_MS) }.chat.first().first)
            assertEquals("первый запуск администратора", 0L,
                Sim(pause, admin = true).apply { run(HOUR_MS) }.chat.first().first)

            val off = Sim(pause, enabled = false).apply { run(HOUR_MS) }
            assertEquals("выключено: чат", 0, off.chat.size)
            assertEquals("выключено: жалобы", 0, off.bugs.size)

            val anon = Sim(pause, session = false, admin = true).apply { run(HOUR_MS) }
            assertEquals("без сеанса: чат", 0, anon.chat.size)
            assertEquals("без сеанса: жалобы", 0, anon.bugs.size)
        }
    }

    @Test
    fun `событие сразу после опроса без сети доставляется за 20 с у старого и 30 с у нового`() {
        val oldNormal = Sim(oldPause).apply { run(HOUR_MS) }
        assertEquals(20_000L, deliveryDelay(oldNormal.chat[2].second, oldNormal.chat))
        val newNormal = Sim(newPause).apply { run(HOUR_MS) }
        assertEquals(30_000L, deliveryDelay(newNormal.chat[2].second, newNormal.chat))

        val oldAdmin = Sim(oldPause, admin = true).apply { run(HOUR_MS) }
        assertEquals(20_000L, deliveryDelay(oldAdmin.bugs[2].second, oldAdmin.bugs))
        val newAdmin = Sim(newPause, admin = true).apply { run(HOUR_MS) }
        assertEquals(30_000L, deliveryDelay(newAdmin.bugs[2].second, newAdmin.bugs))
    }

    @Test
    fun `сеть и порядок чат затем жалобы входят в полную задержку, а не в паузу`() {
        // Ответ чата 2 с, жалоб 1 с. Полный опрос третьего тика нового
        // расписания: 51..53 с чат, 53..54 с жалобы, пауза 30 с до 84 с.
        val newAdmin = Sim(newPause, admin = true, dChat = 2_000, dBug = 1_000).apply { run(HOUR_MS) }
        assertEquals("чат начинается после жалоб прошлого тика", 51_000L, newAdmin.chat[2].first)
        assertEquals("жалобы идут сразу после чата", newAdmin.chat[2].second, newAdmin.bugs[2].first)
        val eventAfterPoll = newAdmin.bugs[2].second
        assertEquals(54_000L, eventAfterPoll)
        val chatDelay = deliveryDelay(eventAfterPoll, newAdmin.chat)
        val bugsDelay = deliveryDelay(eventAfterPoll, newAdmin.bugs)
        assertEquals("пауза 30 с + ответ чата 2 с", 32_000L, chatDelay)
        assertEquals("пауза 30 с + чат 2 с + жалобы 1 с", 33_000L, bugsDelay)
        assertTrue("полная задержка больше одной паузы", chatDelay > 30_000L)

        // Событие чата пришло, пока шёл запрос жалоб: ждёт и его окончания.
        val eventDuringBugs = newAdmin.chat[2].second
        assertEquals("остаток жалоб 1 с + пауза 30 с + ответ чата 2 с", 33_000L,
            deliveryDelay(eventDuringBugs, newAdmin.chat))

        // Старое расписание на тех же ответах сети: 46..48 с чат, 48..49 с
        // жалобы, пауза 20 с до 69 с.
        val oldAdmin = Sim(oldPause, admin = true, dChat = 2_000, dBug = 1_000).apply { run(HOUR_MS) }
        assertEquals(49_000L, oldAdmin.bugs[2].second)
        assertEquals("пауза 20 с + ответ чата 2 с", 22_000L,
            deliveryDelay(oldAdmin.bugs[2].second, oldAdmin.chat))
        assertEquals("пауза 20 с + чат 2 с + жалобы 1 с", 23_000L,
            deliveryDelay(oldAdmin.bugs[2].second, oldAdmin.bugs))
    }
}
