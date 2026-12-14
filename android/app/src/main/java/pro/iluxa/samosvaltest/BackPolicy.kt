package pro.iluxa.samosvaltest

/**
 * Политика кнопки «Назад» (аудит 106, п.33).
 *
 * Одно нажатие — один запрос к веб-странице и ровно одно решение:
 *  * CLOSED — верхний слой закрыт штатным путём, историю и выход не трогаем;
 *  * NOTHING/UNAVAILABLE — закрывать нечего или страница не ответила:
 *    сначала штатная история WebView, затем прежний выход из приложения.
 *
 * Пока страница не ответила, повторное нажатие игнорируется: одно физическое
 * действие не запускает второй JS-вызов, а после ответа новое нажатие снова
 * работает штатно (закрывает следующий слой, историю или выходит).
 *
 * Чистая логика без Android: границы (загрузка, новый WebView, пауза,
 * новый intent, destroy) отменяют ожидающий ответ, чтобы запоздалый
 * ответ JavaScript не увёл пользователя с экрана.
 */
class BackPolicy {
    enum class Answer { CLOSED, NOTHING, UNAVAILABLE }

    enum class Decision { CLOSE_LAYER, GO_BACK, FINISH }

    class Request internal constructor(internal val id: Long)

    private var nextId = 0L
    private var pending: Request? = null
    private var destroyed = false

    /**
     * Нажатие «Назад». Возвращает запрос для страницы или null, если ждать
     * некого: уничтожено или предыдущий ответ ещё не пришёл. Быстрый повтор
     * не запускает второй JS-вызов и не подменяет первое нажатие.
     */
    fun press(): Request? {
        if (destroyed || pending != null) return null
        val request = Request(++nextId)
        pending = request
        return request
    }

    /** Ответ страницы на конкретное нажатие; устаревший или повторный ответ игнорируется. */
    fun resolve(request: Request, answer: Answer, canGoBack: Boolean): Decision? {
        if (destroyed) return null
        if (pending?.id != request.id) return null
        pending = null
        return when (answer) {
            Answer.CLOSED -> Decision.CLOSE_LAYER
            Answer.NOTHING, Answer.UNAVAILABLE ->
                if (canGoBack) Decision.GO_BACK else Decision.FINISH
        }
    }

    /** Началась загрузка (в том числе перезапуск той же страницы). */
    fun onLoadStarted() {
        pending = null
    }

    /** Создан новый экземпляр WebView после восстановления. */
    fun onWebViewCreated() {
        pending = null
    }

    fun onPause() {
        pending = null
    }

    fun onResume() {
        pending = null
    }

    fun onNewIntent() {
        pending = null
    }

    fun onDestroy() {
        destroyed = true
        pending = null
    }

    companion object {
        /** Строгий разбор результата evaluateJavascript: только "true"/"false". */
        fun parse(raw: String?): Answer = when (raw) {
            "true" -> Answer.CLOSED
            "false" -> Answer.NOTHING
            else -> Answer.UNAVAILABLE
        }
    }
}
