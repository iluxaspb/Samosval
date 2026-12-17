package pro.iluxa.samosvaltest

import org.junit.Assert.assertEquals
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
 * успешный тик сразу возвращает штатное расписание №45, частичный успех
 * (один канал ответил) не замедляет работающий канал, а пропуск тика без
 * сеанса или при выключенных уведомлениях — это не сетевой сбой.
 *
 * RED-версия этого файла (`task46-red.log`) гоняла те же проверки через
 * модель прежнего цикла: сбой считался тишиной (`NotifySchedule.afterTick`
 * по одному `foundEvent`), а исход тика всегда был «пропуск». После правки
 * продукта драйвер тот же, но политика и разбор исхода — настоящие:
 * `NotifySchedule.afterTick(Tick, …)` и `NotifySchedule.outcome`.
 */

private typealias Outcome = NotifySchedule.Outcome

/** Модель цикла службы на управляемых часах: тик, затем пауза из политики. */
private class Loop(private val horizon: Long = HOUR_MS) {
    val starts = mutableListOf<Long>()
    val pauses = mutableListOf<Long>()
    var silentTicks = 0
        private set
    var failures = 0
        private set
    private var now = 0L

    val lastPause: Long get() = pauses.last()

    fun step(outcome: Outcome, found: Boolean = false) {
        starts += now
        val next = NotifySchedule.afterTick(
            NotifySchedule.Tick(found, outcome), silentTicks, failures)
        pauses += next.pauseMs
        silentTicks = next.silentTicks
        failures = next.failures
        now += next.pauseMs
    }

    fun run(outcome: Outcome) {
        while (now < horizon) step(outcome)
    }

    fun requestsInHour(): Int = starts.count { it < horizon }
    fun outcome(requests: Int, failures: Int): Outcome =
        NotifySchedule.outcome(requests, failures)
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
    fun `час в полном сбое — 32 запроса вместо 121 в тишине`() {
        val outage = Loop().apply { run(Outcome.FAIL) }
        assertEquals("запросов за час при полном сбое сети", 32, outage.requestsInHour())
        assertEquals("первые паузы сбоя",
            listOf(40_000L, 60_000L, 80_000L, 100_000L, 120_000L), outage.pauses.take(5))
        assertTrue("все паузы в час не больше потолка", outage.pauses.all { it <= 120_000L })

        val silence = Loop().apply { run(Outcome.OK) }
        assertEquals("в тишине без сбоя остаётся расписание №45", 121, silence.requestsInHour())
        assertEquals("первые паузы тишины", listOf(20_000L, 25_000L, 30_000L), silence.pauses.take(3))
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
    fun `частичный успех не замедляет работающий канал`() {
        // Администратор: чат ответил, запрос жалоб упал. Счётчики тика —
        // 2 запроса, 1 сбой; работающий чат обязан идти по расписанию №45.
        val partial = Loop().outcome(2, 1)
        assertEquals("частичный успех распознан как рабочий канал", Outcome.OK, partial)
        val working = Loop().apply { run(partial) }
        assertEquals("частичный успех не копит неудачи", 0, working.failures)
        assertEquals("паузы работающего канала", listOf(20_000L, 25_000L, 30_000L),
            working.pauses.take(3))
        assertTrue("работающий канал не замедлен сбоем второго",
            working.pauses.all { it <= 30_000L })
        assertEquals("за час столько же, сколько в тишине", 121, working.requestsInHour())

        // Упали оба запроса — это полный сбой, интервал растёт.
        val failed = Loop().outcome(2, 2)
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
}
