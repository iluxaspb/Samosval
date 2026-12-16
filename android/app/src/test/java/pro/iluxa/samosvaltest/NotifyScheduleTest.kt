package pro.iluxa.samosvaltest

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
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
 * пользователя и администратора — раздельно. Время запроса и доставки —
 * абсолютное, в миллисекундах после запуска службы. Пауза после тика и полная
 * задержка доставки — разные величины: в задержку входят сетевой ответ и
 * порядок «сначала чат, затем жалобы» (NotifyService.kt:74–81).
 *
 * Допущение модели: запрос видит событие, только если начался строго после
 * него (`start > eventAt`); поэтому событие ровно в момент старта ждёт полный
 * период. Наблюдение за событиями идёт по интервалу
 * `[предыдущий старт, текущий старт)`: событие ровно в прошлом старте видит
 * следующий опрос, ровно в текущем — не видит этот опрос, а следующий видит
 * его ровно один раз.
 * Подавление пачки при первом опросе курсором здесь не моделируется —
 * это обработка очереди, а не расписание; события потока взяты после первого
 * опроса. Середина интервала между началами запросов — выбранная точка
 * проверки, а не статистика.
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

    /** Сломанный сброс для отрицательного контроля: foundEvent игнорируется. */
    private val brokenPause: (Boolean, Int) -> NotifySchedule.Plan = { _, silent ->
        val grown = silent + 1
        NotifySchedule.Plan(minOf(20_000L + 5_000L * maxOf(0, grown - 1), 30_000L), grown)
    }

    /** Заданный поток событий по абсолютным временам после запуска. */
    private val streamChat = listOf(5_000L, 130_000L, 500_000L)
    private val streamBugs = listOf(260_000L)

    /**
     * Модель цикла службы: тик (чат, затем жалобы только у администратора),
     * потом пауза из политики. Запросы до [activeFrom] не выполняются: это
     * выключенные уведомления или отсутствие сеанса, пауза при этом всё равно
     * растёт. Длительности ответов ненулевые, если заданы.
     */
    private class Sim(
        private val pause: (Boolean, Int) -> NotifySchedule.Plan,
        private val admin: Boolean = false,
        private val enabled: Boolean = true,
        private val session: Boolean = true,
        private val dChat: Long = 0,
        private val dBug: Long = 0,
        private val activityEveryTick: Boolean = false,
        private val eventsChat: List<Long> = emptyList(),
        private val eventsBugs: List<Long> = emptyList(),
        private val activeFrom: Long = 0L,
    ) {
        val tickStarts = mutableListOf<Long>()
        val pauses = mutableListOf<Long>()
        val chat = mutableListOf<Pair<Long, Long>>()
        val bugs = mutableListOf<Pair<Long, Long>>()
        val founds = mutableListOf<Boolean>()
        val foundChat = mutableListOf<Boolean>()
        val foundBugs = mutableListOf<Boolean>()

        fun run(horizon: Long) {
            var start = 0L
            var silent = 0
            var lastChatStart = -1L
            var lastBugStart = -1L
            while (start < horizon) {
                tickStarts += start
                val doing = enabled && session && start >= activeFrom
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
                val bugStart = start + dChat
                val fc = doing && (activityEveryTick ||
                    eventsChat.any { lastChatStart <= it && it < start })
                val fb = doing && admin &&
                    eventsBugs.any { lastBugStart <= it && it < bugStart }
                val found = fc || fb
                val plan = pause(found, silent)
                pauses += plan.pauseMs
                silent = plan.silentTicks
                founds += found
                foundChat += fc
                foundBugs += fb
                if (doing) {
                    lastChatStart = start
                    if (admin) lastBugStart = bugStart
                }
                start = end + plan.pauseMs
            }
        }

        /** Номера тиков, нашедших событие. */
        fun foundTicks(): List<Int> = founds.withIndex().filter { it.value }.map { it.index }

        /** Паузы после тика [tick] и трёх следующих — видно сброс и рост. */
        fun pauseWindow(tick: Int): List<Long> =
            pauses.subList(tick, minOf(tick + 4, pauses.size))
    }

    /** Полная задержка события до конца первого запроса, начатого после него. */
    private fun deliveryDelay(eventAt: Long, requests: List<Pair<Long, Long>>): Long =
        requests.first { it.first > eventAt }.second - eventAt

    /** Запрос входит в час, только если начался до 3600 с, а не закончился. */
    private fun countInHour(requests: List<Pair<Long, Long>>): Int =
        requests.count { it.first < HOUR_MS }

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

    @Test
    fun `один поток событий по абсолютным временам проверяет обе политики и обе роли`() {
        val oldNormal = Sim(oldPause, dChat = 2_000, eventsChat = streamChat, eventsBugs = streamBugs)
            .apply { run(HOUR_MS) }
        val newNormal = Sim(newPause, dChat = 2_000, eventsChat = streamChat, eventsBugs = streamBugs)
            .apply { run(HOUR_MS) }
        val oldAdmin = Sim(oldPause, admin = true, dChat = 2_000, dBug = 1_000,
            eventsChat = streamChat, eventsBugs = streamBugs).apply { run(HOUR_MS) }
        val newAdmin = Sim(newPause, admin = true, dChat = 2_000, dBug = 1_000,
            eventsChat = streamChat, eventsBugs = streamBugs).apply { run(HOUR_MS) }

        // Число вызовов за час на одном потоке: чат и жалобы раздельно.
        assertEquals("старый чат обычного", 164, countInHour(oldNormal.chat))
        assertEquals("новый чат обычного", 116, countInHour(newNormal.chat))
        assertEquals("старый чат администратора", 157, countInHour(oldAdmin.chat))
        assertEquals("старые жалобы администратора", 157, countInHour(oldAdmin.bugs))
        assertEquals("новый чат администратора", 113, countInHour(newAdmin.chat))
        assertEquals("новые жалобы администратора", 113, countInHour(newAdmin.bugs))
        assertEquals("обычному жалобы не опрашиваются", 0, oldNormal.bugs.size)
        assertEquals(0, newNormal.bugs.size)

        // Первая доставка: событие 5 с, первый тик в нуле.
        assertEquals("старый обычный: доставка 24 с", 19_000L,
            deliveryDelay(5_000L, oldNormal.chat))
        assertEquals("новый обычный: доставка та же, 24 с", 19_000L,
            deliveryDelay(5_000L, newNormal.chat))
        assertEquals("старый админ: доставка 25 с", 20_000L,
            deliveryDelay(5_000L, oldAdmin.chat))
        assertEquals("новый админ: доставка та же, 25 с", 20_000L,
            deliveryDelay(5_000L, newAdmin.chat))

        // Тишина → событие чата 130 с: у администратора оно совпадает со
        // стартом запроса чата в 130 с, поэтому его видит следующий опрос.
        assertEquals("старый обычный", 4_000L, deliveryDelay(130_000L, oldNormal.chat))
        assertEquals("новый обычный", 29_000L, deliveryDelay(130_000L, newNormal.chat))
        assertEquals("старый админ", 10_000L, deliveryDelay(130_000L, oldAdmin.chat))
        assertEquals("новый админ", 35_000L, deliveryDelay(130_000L, newAdmin.chat))

        // Позднее событие чата 500 с.
        assertEquals(8_000L, deliveryDelay(500_000L, oldNormal.chat))
        assertEquals(18_000L, deliveryDelay(500_000L, newNormal.chat))
        assertEquals(8_000L, deliveryDelay(500_000L, oldAdmin.chat))
        assertEquals(11_000L, deliveryDelay(500_000L, newAdmin.chat))

        // Событие только жалоб 260 с: администратор его находит, обычный — нет.
        assertEquals("жалобы админа", 19_000L, deliveryDelay(260_000L, oldAdmin.bugs))
        assertEquals(13_000L, deliveryDelay(260_000L, newAdmin.bugs))
        assertEquals("обычному жалобы не приходят", listOf(1, 6, 18), newNormal.foundTicks())
        assertEquals(listOf(1, 6, 23), oldNormal.foundTicks())
        assertEquals("админ находит и только-жалобы", listOf(1, 6, 10, 18), newAdmin.foundTicks())
        assertEquals(listOf(1, 6, 12, 22), oldAdmin.foundTicks())

        // Сброс 20 → повторный рост 25 → 30 после находки.
        for (tick in listOf(1, 6, 18)) {
            assertEquals("новый обычный, тик $tick",
                listOf(20_000L, 20_000L, 25_000L, 30_000L), newNormal.pauseWindow(tick))
        }
        assertFalse("новый админ, тик 10 — только жалобы", newAdmin.foundChat[10])
        assertTrue(newAdmin.foundBugs[10])
        for (tick in listOf(1, 6, 10, 18)) {
            assertEquals("новый админ, тик $tick",
                listOf(20_000L, 20_000L, 25_000L, 30_000L), newAdmin.pauseWindow(tick))
        }
    }

    @Test
    fun `событие ровно в момент старта видит следующий опрос и сбрасывает паузу`() {
        // Чат 130 с совпадает со стартом запроса администратора при новом
        // расписании (0, 23, 46, 69, 97, 130, 163 с), жалобы того же тика
        // стартуют в 132 с. Интервал наблюдения — [прошлый старт, текущий
        // старт): в 130 с событие ещё не видно, в 163 с — видно ровно один
        // раз. Событие жалоб 132 с лежит ровно в старте их запроса.
        val sim = Sim(newPause, admin = true, dChat = 2_000, dBug = 1_000,
            eventsChat = streamChat, eventsBugs = streamBugs + 132_000L)
            .apply { run(HOUR_MS) }
        assertEquals("запрос чата в 130 с", 130_000L, sim.chat[5].first)
        assertEquals("следующий запрос чата в 163 с", 163_000L, sim.chat[6].first)
        assertEquals("запрос жалоб в 132 с", 132_000L, sim.bugs[5].first)
        assertEquals("следующий запрос жалоб в 165 с", 165_000L, sim.bugs[6].first)

        // В момент старта событие не видит ни один канал.
        assertFalse("чат 130 с виден в 130 с", sim.foundChat[5])
        assertFalse("жалобы 132 с видны в 132 с", sim.foundBugs[5])
        // Следующий опрос видит оба события — по одному обнаружению на канал.
        assertTrue("чат 130 с потерян", sim.foundChat[6])
        assertTrue("жалобы 132 с потеряны", sim.foundBugs[6])
        assertEquals("чат 130 с найден один раз", listOf(1, 6, 18),
            sim.foundChat.indices.filter { sim.foundChat[it] })
        assertEquals("жалобы 132 с найдены один раз", listOf(6, 10),
            sim.foundBugs.indices.filter { sim.foundBugs[it] })

        // Предыдущее окно тишины ещё не сброшено, следующее — сброшено к базе.
        assertEquals("до находки пауза 30 с", 30_000L, sim.pauses[5])
        assertEquals("после находки пауза 20 с", 20_000L, sim.pauses[6])
        assertEquals(listOf(20_000L, 20_000L, 25_000L, 30_000L), sim.pauseWindow(6))

        // Полная задержка — это интервал до следующего опроса плюс ответ.
        assertEquals("чат: 163 - 130 + 2 с", 35_000L, deliveryDelay(130_000L, sim.chat))
        assertEquals("жалобы: 165 - 132 + 1 с", 34_000L, deliveryDelay(132_000L, sim.bugs))
        assertEquals(35_000L, (163_000L - 130_000L) + 2_000L)
        assertEquals(34_000L, (165_000L - 132_000L) + 1_000L)

        // Сброс от события ровно в старте даёт 113 обращений на канал за час,
        // а не 112: без него график тишины теряет одно событие.
        assertEquals(113, countInHour(sim.chat))
        assertEquals(113, countInHour(sim.bugs))
    }

    @Test
    fun `за границей часа запрос с началом в 3600 с не считается`() {
        // Проба правила счёта: тик начался в 3598 с, чат входит в час,
        // а жалобы того же тика стартуют ровно в 3600 с и уже нет.
        val chat = listOf(3_598_000L to 3_600_000L)
        val bugs = listOf(3_600_000L to 3_601_000L)
        assertEquals("чат с началом 3598 с", 1, countInHour(chat))
        assertEquals("жалобы с началом 3600 с", 0, countInHour(bugs))
        assertEquals("по тикам было бы 2 — тик один, а запросов в нём два",
            2, listOf(chat, bugs).count { it.isNotEmpty() })
    }

    @Test
    fun `худшая по правилу start больше eventAt задержка — середина и момент старта`() {
        val oldAdmin = Sim(oldPause, admin = true, dChat = 2_000, dBug = 1_000)
            .apply { run(HOUR_MS) }
        val newAdmin = Sim(newPause, admin = true, dChat = 2_000, dBug = 1_000)
            .apply { run(HOUR_MS) }
        // Глубокая тишина, четвёртый и пятый тики. Старый период 23 с,
        // новый 33 с (пауза 30 с + чат 2 с + жалобы 1 с).
        assertEquals(92_000L, oldAdmin.chat[4].first)
        assertEquals(115_000L, oldAdmin.chat[5].first)
        assertEquals(84_000L, newAdmin.chat[3].first)
        assertEquals(117_000L, newAdmin.chat[4].first)

        // Середина интервала между началами запросов чата: ждать половину
        // периода плюс свой ответ. Это выбранная точка проверки, не статистика.
        assertEquals("чат, старый: 23/2 + 2 = 13,5 с", 13_500L,
            deliveryDelay(103_500L, oldAdmin.chat))
        assertEquals("чат, новый: 33/2 + 2 = 18,5 с", 18_500L,
            deliveryDelay(100_500L, newAdmin.chat))

        // Середина интервала между началами запросов жалоб.
        assertEquals(94_000L, oldAdmin.bugs[4].first)
        assertEquals(117_000L, oldAdmin.bugs[5].first)
        assertEquals(86_000L, newAdmin.bugs[3].first)
        assertEquals(119_000L, newAdmin.bugs[4].first)
        assertEquals("жалобы, старый: 23/2 + 1 = 12,5 с", 12_500L,
            deliveryDelay(105_500L, oldAdmin.bugs))
        assertEquals("жалобы, новый: 33/2 + 1 = 17,5 с", 17_500L,
            deliveryDelay(102_500L, newAdmin.bugs))

        // Максимум по правилу start > eventAt: событие ровно в момент старта
        // запроса этот запрос не видит и ждёт полный период (предел сверху,
        // в точке старта не достигается).
        assertEquals("чат, старый: 23 + 2 = 25 с", 25_000L,
            deliveryDelay(115_000L, oldAdmin.chat))
        assertEquals("чат, новый: 33 + 2 = 35 с", 35_000L,
            deliveryDelay(117_000L, newAdmin.chat))
        assertEquals("жалобы, старый: 23 + 1 = 24 с", 24_000L,
            deliveryDelay(117_000L, oldAdmin.bugs))
        assertEquals("жалобы, новый: 33 + 1 = 34 с", 34_000L,
            deliveryDelay(119_000L, newAdmin.bugs))
    }

    @Test
    fun `сломанный сброс ловится моделью без правки рабочего кода`() {
        val good = Sim(newPause, admin = true, dChat = 2_000, dBug = 1_000,
            eventsChat = streamChat, eventsBugs = streamBugs).apply { run(HOUR_MS) }
        val broken = Sim(brokenPause, admin = true, dChat = 2_000, dBug = 1_000,
            eventsChat = streamChat, eventsBugs = streamBugs).apply { run(HOUR_MS) }

        // Правильный сброс: после находки пауза 20, затем снова 20, 25, 30.
        assertEquals(listOf(20_000L, 20_000L, 25_000L, 30_000L), good.pauseWindow(1))
        // Сломанный сброс: пауза после находки не возвращается к 20.
        assertEquals(listOf(25_000L, 30_000L, 30_000L, 30_000L), broken.pauseWindow(1))
        assertNotEquals(good.pauseWindow(1), broken.pauseWindow(1))
        // И запросов за час меньше: тишина растёт без сброса.
        assertEquals(113, countInHour(good.chat))
        assertEquals(110, countInHour(broken.chat))
        assertNotEquals(countInHour(good.chat), countInHour(broken.chat))

        // У обычного пользователя то же: находка чата обязана сбрасывать.
        val goodNormal = Sim(newPause, dChat = 2_000, eventsChat = streamChat).apply { run(HOUR_MS) }
        val brokenNormal = Sim(brokenPause, dChat = 2_000, eventsChat = streamChat).apply { run(HOUR_MS) }
        assertEquals(116, countInHour(goodNormal.chat))
        assertEquals(113, countInHour(brokenNormal.chat))
        assertNotEquals(goodNormal.pauseWindow(1), brokenNormal.pauseWindow(1))
    }

    @Test
    fun `после включения или входа первое уведомление ждёт следующего опроса`() {
        // До 76 с запросов нет (уведомления выключены или сеанса нет), пауза
        // всё равно растёт. Событие — сразу после первого опроса после
        // включения/входа: оно ждёт следующий опрос, до 30 с у нового
        // расписания и до 20 с у старого. Подавление пачки курсором при входе
        // не моделируется (это очередь, а не расписание).
        for (admin in listOf(false, true)) {
            val role = if (admin) "админ" else "обычный"
            val old = Sim(oldPause, admin = admin, activeFrom = 76_000L).apply { run(HOUR_MS) }
            val new = Sim(newPause, admin = admin, activeFrom = 76_000L).apply { run(HOUR_MS) }
            assertTrue("$role, старый: до включения запросов нет",
                old.chat.none { it.first < 76_000L })
            assertTrue("$role, новый: до включения запросов нет",
                new.chat.none { it.first < 76_000L })
            assertEquals("$role, старый: первый опрос в 80 с", 80_000L, old.chat.first().first)
            assertEquals("$role, новый: первый опрос в 105 с", 105_000L, new.chat.first().first)

            val eventAt = 80_500L
            assertEquals("$role, старый: доставка 19,5 с", 19_500L,
                deliveryDelay(eventAt, old.chat))
            val eventAtNew = 105_500L
            assertEquals("$role, новый: доставка 29,5 с", 29_500L,
                deliveryDelay(eventAtNew, new.chat))
            assertEquals("$role, старый: пауза после включения 20 с",
                20_000L, old.pauses[old.tickStarts.indexOf(80_000L)])
            assertEquals("$role, новый: пауза после включения 30 с",
                30_000L, new.pauses[new.tickStarts.indexOf(105_000L)])
        }
    }
}
