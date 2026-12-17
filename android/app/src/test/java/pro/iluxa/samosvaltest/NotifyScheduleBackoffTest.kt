package pro.iluxa.samosvaltest

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

private const val HOUR_MS = 3_600_000L

/**
 * План аудита 106, п.46: интервал при недоступности сети.
 *
 * Прежний цикл службы (NotifyService.kt:45–53 на d0709336) проглатывал ошибку
 * запроса: `runCatching { tick() }.getOrDefault(false)`. Ответа нет — значит
 * «событий нет», и пауза шла по тишине 20 → 25 → 30 с, то есть при сбое сети
 * телефон опрашивал сервер так же часто, как в тишине, и до бесконечности.
 * Проверить это можно только на управляемых часах: время в модели —
 * накопленные паузы, реального сна нет.
 *
 * Ожидаемое поведение п.46: серия сетевых неудач растит паузу шагом 20 с от
 * базы до потолка 120 с, длинная серия не переполняет счётчик, первый
 * успешный тик сразу снимает неудачи и возвращает штатное расписание №45, но
 * не «всегда 20 с»: без события продолжается накопленная тишина (25/30 с), с
 * событием пауза базовая 20 с. Частичный успех (один канал ответил) не
 * замедляет работающий канал, а пропуск тика без сеанса или при выключенных
 * уведомлениях — это не сетевой сбой.
 *
 * RED-версия этого файла (`task46-red.log`) гоняла те же проверки через
 * модель прежнего цикла: сбой считался тишиной (`NotifySchedule.afterTick`
 * по одному `foundEvent`), а исход тика всегда был «пропуск». После правки
 * продукта драйвер тот же, но политика и разбор исхода — настоящие:
 * `NotifySchedule.afterTick(Tick, …)` и `NotifySchedule.outcome`.
 *
 * R1: отдельно доказано правило №45 — сбой сохраняет счётчик тишины, поэтому
 * первый успех без события даёт 25/30 с, а с событием 20 с; сломанная
 * политика (стирание тишины при сбое) и прочие отрицательные контроли живут
 * только в памяти теста параметром [Loop.policy], настоящие файлы не трогаются.
 */

private typealias Outcome = NotifySchedule.Outcome

/** Модель цикла службы на управляемых часах: тик, затем пауза из политики. */
private class Loop(
    private val horizon: Long = HOUR_MS,
    private val policy: (NotifySchedule.Tick, Int, Int) -> NotifySchedule.State =
        NotifySchedule::afterTick,
    private val admin: Boolean = false,
) {
    val starts = mutableListOf<Long>()
    val pauses = mutableListOf<Long>()
    var silentTicks = 0
        private set
    var failures = 0
        private set
    var chatAttempts = 0
        private set
    var bugAttempts = 0
        private set
    private var now = 0L

    val lastPause: Long get() = pauses.last()

    fun step(outcome: Outcome, found: Boolean = false) {
        starts += now
        if (outcome != Outcome.SKIP) {
            chatAttempts++
            if (admin) bugAttempts++
        }
        val next = policy(NotifySchedule.Tick(found, outcome), silentTicks, failures)
        pauses += next.pauseMs
        silentTicks = next.silentTicks
        failures = next.failures
        now += next.pauseMs
    }

    fun run(outcome: Outcome) {
        while (now < horizon) step(outcome)
    }

    fun requestsInHour(): Int = starts.count { it < horizon }

    /**
     * Исход тика: каналы (чат, жалобы) считаются отдельно от подготовки,
     * чтобы успешное продление токена не маскировало отказ каналов.
     */
    fun outcome(
        channelRequests: Int,
        channelFailures: Int,
        allRequests: Int = channelRequests,
        allFailures: Int = channelFailures,
    ): Outcome = NotifySchedule.outcome(
        channelRequests, channelFailures, allRequests, allFailures)
}

class NotifyScheduleBackoffTest {

    @Test
    fun `сбой сети растит паузу шагом 20 с до потолка 120 с, успех сразу даёт базу`() {
        val loop = Loop()
        loop.step(Outcome.FAIL)
        assertEquals("пауза после 1-го сбоя", 40_000L, loop.lastPause)
        loop.step(Outcome.FAIL)
        assertEquals("пауза после 2-го сбоя", 60_000L, loop.lastPause)
        loop.step(Outcome.FAIL)
        assertEquals("пауза после 3-го сбоя", 80_000L, loop.lastPause)
        loop.step(Outcome.FAIL)
        assertEquals("пауза после 4-го сбоя", 100_000L, loop.lastPause)
        loop.step(Outcome.FAIL)
        assertEquals("пауза после 5-го сбоя", 120_000L, loop.lastPause)
        loop.step(Outcome.FAIL)
        assertEquals("потолок держится", 120_000L, loop.lastPause)
        assertEquals("весь ряд пауз в сбое",
            listOf(40_000L, 60_000L, 80_000L, 100_000L, 120_000L, 120_000L), loop.pauses)

        loop.step(Outcome.OK)
        assertEquals("первый успех сразу возвращает базу №45", 20_000L, loop.lastPause)
        assertEquals("успех сбрасывает счётчик неудач", 0, loop.failures)

        loop.step(Outcome.FAIL)
        assertEquals("следующий сбой снова с первого шага", 40_000L, loop.lastPause)
        assertEquals("счётчик неудач не накапливает прошлое", 1, loop.failures)
    }

    @Test
    fun `длинная серия неудач не переполняет счётчик и держит потолок`() {
        val loop = Loop(horizon = 1L)
        repeat(5_000) { loop.step(Outcome.FAIL) }
        assertEquals("потолок на длинной серии", 120_000L, loop.lastPause)
        assertTrue("рост не выходит за [40 000, 120 000]",
            loop.pauses.all { it in 40_000L..120_000L })
        assertTrue("счётчик неудач ограничен, а не переполнен: ${loop.failures}",
            loop.failures in 1..1_000)
        assertEquals("паузы не растут дальше потолка", 120_000L, loop.pauses.maxOrNull())
    }

    @Test
    fun `час в полном сбое — 32 старта, попытки каналов считаются раздельно у обеих ролей`() {
        val silence = Loop().apply { run(Outcome.OK) }
        assertEquals("в тишине без сбоя остаётся расписание №45", 121, silence.requestsInHour())
        assertEquals("первые паузы тишины", listOf(20_000L, 25_000L, 30_000L),
            silence.pauses.take(3))

        // Мгновенный отказ, продления нет (access-токен ещё жив): старт тика
        // и попытка канала — разные величины. Обычному один канал, админу два.
        val normal = Loop().apply { run(Outcome.FAIL) }
        assertEquals("стартов тиков за час в полном сбое", 32, normal.starts.size)
        assertEquals("попыток чата", 32, normal.chatAttempts)
        assertEquals("жалобы обычному не опрашиваются", 0, normal.bugAttempts)
        assertEquals("всего попыток", 32, normal.chatAttempts + normal.bugAttempts)
        assertEquals("первые паузы сбоя",
            listOf(40_000L, 60_000L, 80_000L, 100_000L, 120_000L), normal.pauses.take(5))
        assertTrue("все паузы в час не больше потолка", normal.pauses.all { it <= 120_000L })

        val admin = Loop(admin = true).apply { run(Outcome.FAIL) }
        assertEquals("стартов тиков у администратора", 32, admin.starts.size)
        assertEquals("попыток чата у администратора", 32, admin.chatAttempts)
        assertEquals("второй канал опрашивается в каждом тике", 32, admin.bugAttempts)
        assertEquals("всего попыток у администратора", 64,
            admin.chatAttempts + admin.bugAttempts)
        assertEquals("старты у обеих ролей совпадают", normal.starts, admin.starts)
    }

    @Test
    fun `пропуск тика без сеанса или при выключенных уведомлениях — не сетевой сбой`() {
        val loop = Loop()
        repeat(3) { loop.step(Outcome.SKIP) }
        assertEquals("пропуск идёт по расписанию тишины",
            listOf(20_000L, 25_000L, 30_000L), loop.pauses)
        assertEquals("пропуск не считается неудачей", 0, loop.failures)

        loop.step(Outcome.FAIL)
        assertEquals("настоящий сбой распознан", 1, loop.failures)
        assertEquals("и пауза выросла", 40_000L, loop.lastPause)

        loop.step(Outcome.SKIP)
        assertEquals("пропуск не сбрасывает и не растит счётчик", 1, loop.failures)
        loop.step(Outcome.FAIL)
        assertEquals("серия неудач продолжается после пропуска", 2, loop.failures)
        assertEquals("и растёт со второго шага", 60_000L, loop.lastPause)
    }

    @Test
    fun `исход тика по счётчикам запросов отличает сбой от пропуска и частичного успеха`() {
        assertEquals("ни одного запроса — пропуск", Outcome.SKIP, Loop().outcome(0, 0))
        assertEquals("единственный запрос упал — сбой", Outcome.FAIL, Loop().outcome(1, 1))
        assertEquals("оба запроса упали — сбой", Outcome.FAIL, Loop().outcome(2, 2))
        assertEquals("чат ответил, жалобы нет — частичный успех",
            Outcome.OK, Loop().outcome(2, 1))
        assertEquals("единственный запрос ответил — успех", Outcome.OK, Loop().outcome(1, 0))
        assertEquals("никто не упал — успех", Outcome.OK, Loop().outcome(2, 0))
    }

    @Test
    fun `успех продления не маскирует полный отказ каналов`() {
        // Тик: продление токена ответило 200, единственный канал — 500.
        // Классификация «по всем запросам» видит 2 запроса и 1 сбой и даёт
        // OK, то есть полный отказ канала считается успехом расписания.
        assertEquals("успех подготовки не должен маскировать отказ канала",
            Outcome.FAIL, Loop().outcome(1, 1, allRequests = 2, allFailures = 1))
        // Администратор: продление 200, чат 200, жалобы 500 — частичный успех.
        assertEquals(Outcome.OK, Loop().outcome(2, 1, allRequests = 3, allFailures = 1))
        // Администратор: упали оба канала, продление ответило — всё равно сбой.
        assertEquals("два канала без ответа при успешной подготовке",
            Outcome.FAIL, Loop().outcome(2, 2, allRequests = 3, allFailures = 2))
    }

    @Test
    fun `подготовка не удалась и до опроса не дошло — исход считается отдельно`() {
        // Продление 500: каналов не было, но запрос был и не ответил — сбой.
        assertEquals("продление не ответило — сбой запроса",
            Outcome.FAIL, Loop().outcome(0, 0, allRequests = 1, allFailures = 1))
        // Запросов не было совсем: уведомления выключены, сеанса или токена нет.
        assertEquals("запросов не было — пропуск",
            Outcome.SKIP, Loop().outcome(0, 0, allRequests = 0, allFailures = 0))
        // Подготовка ответила, но до опроса тик не дошёл — сбоя нет.
        assertEquals("подготовка ответила без опроса — не сбой",
            Outcome.OK, Loop().outcome(0, 0, allRequests = 1, allFailures = 0))
        // Ошибка после успешной подготовки и ответа канала — не сбой канала.
        assertEquals("канал ответил до локальной ошибки",
            Outcome.OK, Loop().outcome(1, 0, allRequests = 2, allFailures = 0))
    }

    @Test
    fun `частичный успех не замедляет работающий канал`() {
        // Администратор: чат ответил, запрос жалоб упал. Счётчики тика —
        // 2 запроса, 1 сбой; работающий чат обязан идти по расписанию №45.
        val partial = Loop().outcome(2, 1, allRequests = 3, allFailures = 1)
        assertEquals("частичный успех распознан как рабочий канал", Outcome.OK, partial)
        val working = Loop(admin = true).apply { run(partial) }
        assertEquals("частичный успех не копит неудачи", 0, working.failures)
        assertEquals("паузы работающего канала", listOf(20_000L, 25_000L, 30_000L),
            working.pauses.take(3))
        assertTrue("работающий канал не замедлен сбоем второго",
            working.pauses.all { it <= 30_000L })
        assertEquals("за час столько же, сколько в тишине", 121, working.requestsInHour())
        assertEquals("чат опрашивался каждый тик", 121, working.chatAttempts)
        assertEquals("второй канал тоже опрашивался и падал", 121, working.bugAttempts)

        // Упали оба канала — это полный сбой, даже если продление ответило.
        val failed = Loop().outcome(2, 2, allRequests = 3, allFailures = 2)
        assertEquals("полный сбой распознан", Outcome.FAIL, failed)
        val full = Loop().apply {
            repeat(3) { step(failed) }
        }
        assertEquals("полный сбой растёт", 80_000L, full.lastPause)
        assertEquals(3, full.failures)
    }

    @Test
    fun `после восстановления связи событие снова доставляется сразу`() {
        val loop = Loop()
        repeat(8) { loop.step(Outcome.FAIL) }
        assertEquals("долгий сбой держит потолок", 120_000L, loop.lastPause)
        loop.step(Outcome.OK, found = true)
        assertEquals("первый успех с событием сразу база", 20_000L, loop.lastPause)
        assertEquals("тишина сброшена событием", 0, loop.silentTicks)
        assertEquals("неудачи сброшены", 0, loop.failures)
        repeat(3) { loop.step(Outcome.OK) }
        assertEquals("дальше штатное расписание №45", listOf(20_000L, 25_000L, 30_000L),
            loop.pauses.takeLast(3))
    }

    @Test
    fun `перезапуск службы начинает с базы, счётчик сбоев живёт в памяти`() {
        val first = Loop()
        repeat(3) { first.step(Outcome.FAIL) }
        assertEquals(3, first.failures)
        assertEquals(80_000L, first.lastPause)

        val restarted = Loop()
        assertEquals("новый запуск: счётчик с нуля", 0, restarted.failures)
        restarted.step(Outcome.OK)
        assertEquals("первый тик после перезапуска — база", 20_000L, restarted.lastPause)
        restarted.step(Outcome.FAIL)
        assertEquals("первый сбой после перезапуска снова 40 с", 40_000L, restarted.lastPause)
        assertEquals(1, restarted.failures)
    }

    @Test
    fun `сбой не стирает накопленную тишину — первый успех без события даёт 25 или 30 с`() {
        // Правило №45: сбой — не тишина и не находка, поэтому счётчик тишины
        // при FAIL сохраняется. Первый успешный тик после сбоя снимает только
        // неудачи: без события пауза продолжает тишину (здесь 30 с), а с
        // событием — сразу базовая 20 с.
        val loop = Loop()
        repeat(3) { loop.step(Outcome.OK) }
        assertEquals("тишина до сбоя", listOf(20_000L, 25_000L, 30_000L), loop.pauses)
        assertEquals("тишина накоплена", 3, loop.silentTicks)

        repeat(2) { loop.step(Outcome.FAIL) }
        assertEquals("сбой не тронул счётчик тишины", 3, loop.silentTicks)
        assertEquals("паузы сбоя", listOf(40_000L, 60_000L), loop.pauses.takeLast(2))

        loop.step(Outcome.OK)
        val afterOutageSilent = loop.lastPause
        assertEquals("первый успех без события продолжает тишину, а не 20 с",
            30_000L, afterOutageSilent)
        assertEquals("неудачи сняты", 0, loop.failures)
        assertEquals("тишина продолжилась", 4, loop.silentTicks)

        loop.step(Outcome.OK, found = true)
        assertEquals("успех с событием — сразу база", 20_000L, loop.lastPause)
        assertEquals("событие сбросило тишину", 0, loop.silentTicks)

        // Отрицательный контроль в памяти: политика, стирающая тишину при
        // сбое, дала бы 20 с вместо 30. Настоящие файлы не меняются.
        val wiping = Loop(policy = { tick, silent, failures ->
            val state = NotifySchedule.afterTick(tick, silent, failures)
            if (tick.outcome == Outcome.FAIL) NotifySchedule.State(state.pauseMs, 0, state.failures)
            else state
        })
        repeat(3) { wiping.step(Outcome.OK) }
        repeat(2) { wiping.step(Outcome.FAIL) }
        wiping.step(Outcome.OK)
        assertEquals("сломанная политика стирает тишину: 20 с", 20_000L, wiping.lastPause)
        assertNotEquals("правильная политика сохраняет тишину", 20_000L, afterOutageSilent)
    }

    @Test
    fun `ошибка без запросов не накапливает неудачи`() {
        val loop = Loop()
        repeat(2) { loop.step(Outcome.FAIL) }
        assertEquals("серия сбоев", 2, loop.failures)
        assertEquals(60_000L, loop.lastPause)

        // Такую ошибку цикл службы получает из своего перехвата: запросов не
        // было, значит исход — пропуск, а не сбой сети.
        val noRequests = loop.outcome(0, 0)
        assertEquals("без запросов это пропуск", Outcome.SKIP, noRequests)
        loop.step(noRequests)
        assertEquals("счётчик не вырос от ошибки без запросов", 2, loop.failures)
        assertEquals("пауза по расписанию тишины", 20_000L, loop.lastPause)
    }
}
