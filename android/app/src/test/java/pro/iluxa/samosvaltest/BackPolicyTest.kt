package pro.iluxa.samosvaltest

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class BackPolicyTest {
    private val policy = BackPolicy()

    private fun pressAndAnswer(answer: BackPolicy.Answer, canGoBack: Boolean): BackPolicy.Decision? {
        val request = policy.press()
        assertNotNull("нажатие должно породить запрос к странице", request)
        return policy.resolve(request!!, answer, canGoBack)
    }

    @Test
    fun `closed layer wins over history and exit`() {
        // Верхний слой закрыт — ни истории, ни выхода быть не должно.
        assertEquals(BackPolicy.Decision.CLOSE_LAYER, pressAndAnswer(BackPolicy.Answer.CLOSED, canGoBack = true))
        assertEquals(BackPolicy.Decision.CLOSE_LAYER, pressAndAnswer(BackPolicy.Answer.CLOSED, canGoBack = false))
    }

    @Test
    fun `nothing closed uses history then legacy exit`() {
        assertEquals(BackPolicy.Decision.GO_BACK, pressAndAnswer(BackPolicy.Answer.NOTHING, canGoBack = true))
        assertEquals(BackPolicy.Decision.FINISH, pressAndAnswer(BackPolicy.Answer.NOTHING, canGoBack = false))
    }

    @Test
    fun `unavailable web layer uses history then legacy exit`() {
        // Ошибка, недоступность WebView или отсутствие обработчика не ломают «Назад».
        assertEquals(BackPolicy.Decision.GO_BACK, pressAndAnswer(BackPolicy.Answer.UNAVAILABLE, canGoBack = true))
        assertEquals(BackPolicy.Decision.FINISH, pressAndAnswer(BackPolicy.Answer.UNAVAILABLE, canGoBack = false))
    }

    @Test
    fun `raw javascript result is parsed strictly`() {
        assertEquals(BackPolicy.Answer.CLOSED, BackPolicy.parse("true"))
        assertEquals(BackPolicy.Answer.NOTHING, BackPolicy.parse("false"))
        // Прежняя веб-версия без обработчика вернёт false (обёртка проверяет наличие).
        assertEquals(BackPolicy.Answer.NOTHING, BackPolicy.parse("false"))
        // null/undefined/ошибка/мусор — недоступность, а не «слой закрыт».
        assertEquals(BackPolicy.Answer.UNAVAILABLE, BackPolicy.parse(null))
        assertEquals(BackPolicy.Answer.UNAVAILABLE, BackPolicy.parse(""))
        assertEquals(BackPolicy.Answer.UNAVAILABLE, BackPolicy.parse("null"))
        assertEquals(BackPolicy.Answer.UNAVAILABLE, BackPolicy.parse("undefined"))
        assertEquals(BackPolicy.Answer.UNAVAILABLE, BackPolicy.parse("\"boom\""))
    }

    @Test
    fun `old web version without handler falls back to history and exit`() {
        val onHistory = policy.press()!!
        assertEquals(
            BackPolicy.Decision.GO_BACK,
            policy.resolve(onHistory, BackPolicy.parse("false"), canGoBack = true)
        )
        val noHistory = policy.press()!!
        assertEquals(
            BackPolicy.Decision.FINISH,
            policy.resolve(noHistory, BackPolicy.parse("false"), canGoBack = false)
        )
    }

    @Test
    fun `one press produces exactly one decision`() {
        val request = policy.press()!!
        assertEquals(
            BackPolicy.Decision.CLOSE_LAYER,
            policy.resolve(request, BackPolicy.Answer.CLOSED, canGoBack = true)
        )
        // Повторный ответ на то же нажатие не должен вызвать второе действие.
        assertNull(policy.resolve(request, BackPolicy.Answer.NOTHING, canGoBack = true))
        assertNull(policy.resolve(request, BackPolicy.Answer.CLOSED, canGoBack = false))
    }

    @Test
    fun `rapid repeat while pending is ignored and first answer still applies`() {
        val first = policy.press()!!
        // Быстрый повтор, пока первый ответ ещё не пришёл, не запускает второй JS.
        assertNull("повтор во время ожидания ответа не должен порождать запрос", policy.press())
        // Запоздалый ответ первого нажатия — единственное действие этого нажатия.
        assertEquals(
            BackPolicy.Decision.CLOSE_LAYER,
            policy.resolve(first, BackPolicy.Answer.CLOSED, canGoBack = true)
        )
        // Повтор после ответа снова работает: новый экран/следующий слой.
        val next = policy.press()!!
        assertEquals(
            BackPolicy.Decision.GO_BACK,
            policy.resolve(next, BackPolicy.Answer.NOTHING, canGoBack = true)
        )
    }

    @Test
    fun `rapid repeat during pending does not turn first press into exit`() {
        val first = policy.press()!!
        assertNull(policy.press())
        // Первый ответ NOTHING при отсутствии истории даёт штатный выход ровно один раз.
        assertEquals(
            BackPolicy.Decision.FINISH,
            policy.resolve(first, BackPolicy.Answer.NOTHING, canGoBack = false)
        )
        // После решения ожидание снято — следующее нажатие снова спрашивает страницу.
        val next = policy.press()!!
        assertNotNull(next)
        assertEquals(
            BackPolicy.Decision.CLOSE_LAYER,
            policy.resolve(next, BackPolicy.Answer.CLOSED, canGoBack = false)
        )
    }

    @Test
    fun `late answer after reloading same url in same webview is ignored`() {
        // Watchdog перезапускает страницу в том же экземпляре WebView: одного
        // поколения экземпляра недостаточно, нужна граница загрузки.
        val stale = policy.press()!!
        policy.onLoadStarted()
        assertNull(policy.resolve(stale, BackPolicy.Answer.NOTHING, canGoBack = false))
        // Новое нажатие на новом экране работает.
        val fresh = policy.press()!!
        assertEquals(
            BackPolicy.Decision.CLOSE_LAYER,
            policy.resolve(fresh, BackPolicy.Answer.CLOSED, canGoBack = true)
        )
    }

    @Test
    fun `late answer after webview replacement is ignored`() {
        val stale = policy.press()!!
        policy.onWebViewCreated()
        assertNull(policy.resolve(stale, BackPolicy.Answer.NOTHING, canGoBack = false))
        val fresh = policy.press()!!
        assertEquals(
            BackPolicy.Decision.FINISH,
            policy.resolve(fresh, BackPolicy.Answer.NOTHING, canGoBack = false)
        )
    }

    @Test
    fun `pause then resume ignores old answer and next press works`() {
        // activityResumed снова true после onResume: старый ответ не должен
        // увести пользователя с экрана, а второе нажатие обязано работать.
        val stale = policy.press()!!
        policy.onPause()
        policy.onResume()
        assertNull(policy.resolve(stale, BackPolicy.Answer.NOTHING, canGoBack = false))
        val fresh = policy.press()!!
        assertEquals(
            BackPolicy.Decision.GO_BACK,
            policy.resolve(fresh, BackPolicy.Answer.NOTHING, canGoBack = true)
        )
    }

    @Test
    fun `pause alone invalidates pending press`() {
        val stale = policy.press()!!
        policy.onPause()
        assertNull(policy.resolve(stale, BackPolicy.Answer.CLOSED, canGoBack = true))
        val fresh = policy.press()!!
        assertEquals(
            BackPolicy.Decision.FINISH,
            policy.resolve(fresh, BackPolicy.Answer.NOTHING, canGoBack = false)
        )
    }

    @Test
    fun `new notification intent invalidates pending press`() {
        val stale = policy.press()!!
        policy.onNewIntent()
        assertNull(policy.resolve(stale, BackPolicy.Answer.NOTHING, canGoBack = false))
        val fresh = policy.press()!!
        assertEquals(
            BackPolicy.Decision.CLOSE_LAYER,
            policy.resolve(fresh, BackPolicy.Answer.CLOSED, canGoBack = false)
        )
    }

    @Test
    fun `destroy is a hard boundary for pending and new presses`() {
        val stale = policy.press()!!
        policy.onDestroy()
        assertNull(policy.resolve(stale, BackPolicy.Answer.CLOSED, canGoBack = false))
        assertNull(policy.press())
    }
}
