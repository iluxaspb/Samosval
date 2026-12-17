package pro.iluxa.samosvaltest

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * Фоновые уведомления без Firebase: своя служба сама спрашивает наш сервер.
 *
 * Уведомления — это перенос того, что уже есть в приложении: сообщения чата и
 * события жалоб. Сервер не меняется: служба использует те же маршруты
 * `/api/v1/chat` и `/api/v1/bugs/events` с токеном пользователя.
 *
 * Android не даёт держать вечное соединение дёшево, поэтому базовый такт
 * 20 секунд, а в тишине пауза растёт до 30 секунд (NotifySchedule). После сна
 * системы пропущенное догоняется по номеру последнего сообщения. Если сеть
 * не отвечает, пауза растёт до потолка 120 секунд и сразу возвращается к
 * базовой после первого ответа сервера (п.46).
 */
class NotifyService : Service() {
    private val scope = CoroutineScope(Dispatchers.IO + Job())
    private var loop: Job? = null

    // Сколько запросов сделал текущий тик, сколько из них осталось без
    // ответа и сколько из них были опросом самих каналов (чат, жалобы), а не
    // подготовкой (продление токена). По этим числам тик понимает, был ли это
    // сетевой сбой или тишина (п.46). Пишутся только из тика этого же цикла.
    private var tickRequests = 0
    private var tickFailures = 0
    private var tickChannelRequests = 0
    private var tickChannelFailures = 0

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startForeground(FOREGROUND_ID, serviceNotification())
        loop = scope.launch {
            var silentTicks = 0
            var failures = 0
            while (isActive) {
                // Отмена службы — не сетевой сбой: раньше runCatching ловил
                // и её. Любая другая ошибка тика классифицируется по
                // фактически сделанным запросам: без запросов это пропуск,
                // ответил хотя бы один канал — успех, и только если все
                // сделанные запросы остались без ответа — сбой. Успех
                // подготовки (продление токена) не маскирует отказ каналов.
                val tick = try {
                    tick()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    Log.d(TAG, "tick failed: ${e.message}")
                    NotifySchedule.Tick(
                        false,
                        NotifySchedule.outcome(
                            tickChannelRequests, tickChannelFailures,
                            tickRequests, tickFailures
                        )
                    )
                }
                val plan = NotifySchedule.afterTick(tick, silentTicks, failures)
                silentTicks = plan.silentTicks
                failures = plan.failures
                delay(plan.pauseMs)
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_STICKY

    override fun onDestroy() {
        loop?.cancel()
        super.onDestroy()
    }

    private fun serviceNotification(): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, SamosvalApp.CHANNEL_SERVICE)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(getString(R.string.notify_service_title))
            .setContentText(getString(R.string.notify_service_text))
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(open)
            .build()
    }

    /**
     * Один обход: нашлось ли событие чата или жалоб и чем он кончился по
     * сети. Пропуск (уведомления выключены, сеанса или токена нет) — не сбой;
     * сбой — только когда все сделанные запросы остались без ответа.
     */
    private suspend fun tick(): NotifySchedule.Tick {
        tickRequests = 0
        tickFailures = 0
        tickChannelRequests = 0
        tickChannelFailures = 0
        if (!Prefs.notificationsEnabled(this)) return skipTick()
        if (!ShellSession.hasSession(this)) return skipTick()
        // Отметки лент живут по uid (п.47). Без пользователя их не к чему
        // привязать: опрос только тратил бы сеть, а ответ нельзя было бы ни
        // сохранить, ни доставить.
        val uid = ShellSession.uid(this)
        if (uid.isEmpty()) return skipTick()
        val token = validToken()
        if (token == null) {
            val outcome = NotifySchedule.outcome(
                tickChannelRequests, tickChannelFailures, tickRequests, tickFailures)
            return NotifySchedule.Tick(false, outcome)
        }

        val chat = checkChat(token, uid)
        var bugs = false
        if (ShellSession.isAdmin(this)) bugs = checkBugs(token, uid)
        val outcome = NotifySchedule.outcome(
            tickChannelRequests, tickChannelFailures, tickRequests, tickFailures)
        return NotifySchedule.Tick(chat || bugs, outcome)
    }

    /** Запросов не делали — считаем, что тик пропущен, а не что сеть упала. */
    private fun skipTick(): NotifySchedule.Tick =
        NotifySchedule.Tick(false, NotifySchedule.Outcome.SKIP)

    private suspend fun checkChat(token: String, uid: String): Boolean {
        // Отметка и признак «уже было успешное чтение» — этого пользователя.
        val known = NotifyMarks.Chat(
            after = ShellSession.chatAfter(this, uid),
            ready = ShellSession.chatReady(this, uid),
        )
        val url = Config.BASE + "api/v1/chat?limit=20" +
            (if (known.after.isNotEmpty()) "&after=" + enc(known.after) else "")
        val body = getJson(url, token, channel = true) ?: return false
        val messages = body.optJSONArray("messages") ?: body.optJSONArray("rows") ?: return false
        // Ответ на опрос А мог прийти, когда человек уже вышел или вошёл
        // другим. Чужому пользователю его не приписываем: ни уведомление, ни
        // отметку (п.47).
        if (!NotifyMarks.owned(uid, ShellSession.uid(this))) return false
        val ids = ArrayList<String>(messages.length())
        var foreign = 0
        var author = ""
        var text = ""
        for (i in 0 until messages.length()) {
            val m = messages.getJSONObject(i)
            val id = m.optString("id", "")
            if (id.isNotEmpty()) ids += id
            // Ответ /api/v1/chat — camelCase (chat-store.mjs). Прежние
            // author_uid/author_name не существуют, поэтому свои сообщения
            // считались чужими, а имя автора приходило пустым (жалоба №81).
            if (m.optString("authorUid", "") == uid) continue
            foreign++
            author = m.optString("authorName", author)
            text = m.optString("body", text)
        }
        val plan = NotifyMarks.chatPlan(known, ids, foreign)
        if (plan.after != known.after) ShellSession.setChatAfter(this, uid, plan.after)
        if (!known.ready) ShellSession.markChatReady(this, uid)
        // Самый первый успешный опрос — это не «новые сообщения»: иначе после
        // установки телефон получал бы пачку уведомлений обо всей ленте. Но
        // признак первого чтения ставится и на пустом ответе, поэтому следующее
        // новое сообщение уже видно (п.47).
        if (!plan.notify) return plan.count > 0
        notifyEvent(
            id = 4201,
            title = if (plan.count == 1) "Чат: $author" else "Чат: ${plan.count} новых сообщений",
            body = text.take(160),
            route = "chat"
        )
        return true
    }

    private suspend fun checkBugs(token: String, uid: String): Boolean {
        // Курсор — пара «миллисекунды + номер». Раньше время читалось из поля
        // created_at, которого в ответе нет (там `at` числом), поэтому курсор
        // не сохранялся и каждые 20 секунд приходили все 20 событий с пометкой
        // «null» (жалоба №82, 06.12.2026). Пара и признак первого чтения — свои
        // у каждого пользователя (п.47).
        val known = NotifyMarks.Bugs(
            ms = ShellSession.bugSinceMs(this, uid),
            id = ShellSession.bugSinceId(this, uid),
            ready = ShellSession.bugsReady(this, uid),
        )
        val url = Config.BASE + "api/v1/bugs/events?limit=20" +
            (if (known.ms > 0L) "&since=" + enc(isoFromMs(known.ms)) else "")
        val body = getJson(url, token, channel = true) ?: return false
        val events = body.optJSONArray("events") ?: body.optJSONArray("rows") ?: return false
        // Как и в чате: ответ, начатый одним человеком, не принадлежит тому,
        // кто вошёл следом.
        if (!NotifyMarks.owned(uid, ShellSession.uid(this))) return false
        val list = ArrayList<NotifyMarks.BugEvent>(events.length())
        for (i in 0 until events.length()) {
            val e = events.getJSONObject(i)
            list += NotifyMarks.BugEvent(
                at = e.optLong("at", 0L),
                id = e.optLong("id", 0L),
                // Служебный ход работы (анализ по шагам, этапы выпуска) виден в
                // админке, но не будит телефон. Тот же отбор, что у серверной
                // очереди push (bug-push.mjs).
                notify = e.optString("kind", "") in BUG_NOTIFY_KINDS,
            )
        }
        val plan = NotifyMarks.bugsPlan(known, list)
        if (plan.ms != known.ms || plan.id != known.id) {
            ShellSession.setBugCursor(this, uid, plan.ms, plan.id)
        }
        if (!known.ready) ShellSession.markBugsReady(this, uid)
        // Первый успешный опрос — только ставит отметку, без пачки старых
        // уведомлений; признак ставится и на пустой истории.
        if (!plan.notify) return plan.count > 0
        val e = events.getJSONObject(plan.firstIndex)
        val title = textOf(e, "title")
        val detail = textOf(e, "detail").ifEmpty { textOf(e, "reportTitle") }
        // Карточка, к которой ведёт уведомление: нажатие должно открыть
        // именно её, а не просто приложение (замечание владельца 06.12.2026).
        val reportId = textOf(e, "reportId")
        val head = title.ifEmpty { "новое событие" }
        notifyEvent(
            id = 4202,
            title = if (plan.count == 1) "Жалобы: $head" else "Жалобы: ${plan.count} событий",
            body = detail.take(160),
            route = "bugs",
            reportId = reportId
        )
        return true
    }

    /**
     * Текст поля события. JSON null — это пусто, а не строка «null»: Android
     * optString на null возвращает ровно «null» (жалоба №82).
     */
    private fun textOf(e: JSONObject, key: String): String =
        if (e.isNull(key)) "" else e.optString(key, "")

    /** Время сервера для параметра `since` — ISO-8601 с миллисекундами. */
    private fun isoFromMs(ms: Long): String = java.time.Instant.ofEpochMilli(ms).toString()

    private fun notifyEvent(id: Int, title: String, body: String, route: String, reportId: String = "") {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
            android.content.pm.PackageManager.PERMISSION_GRANTED
        ) return
        val intent = Intent(this, MainActivity::class.java).apply {
            putExtra("route", route)
            // Какую именно карточку жалобы открыть. Пусто — только раздел.
            if (reportId.isNotEmpty()) putExtra("reportId", reportId)
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        val pending = PendingIntent.getActivity(
            this, id, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val n = NotificationCompat.Builder(this, SamosvalApp.CHANNEL_EVENTS)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setContentIntent(pending)
            // Повторная публикация того же уведомления не должна звучать и
            // всплывать заново (жалоба №81: одно и то же сообщение приходило
            // каждые 10–15 секунд).
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .build()
        getSystemService(NotificationManager::class.java).notify(id, n)
    }

    /** Достаёт рабочий access-токен, при необходимости обновляет сеанс. */
    private suspend fun validToken(): String? {
        val access = ShellSession.access(this)
        val expires = ShellSession.expiresAt(this)
        val now = System.currentTimeMillis()
        if (access.isNotEmpty() && (expires == 0L || expires - now > 60_000)) return access
        val refresh = ShellSession.refresh(this)
        if (refresh.isEmpty()) return null
        val body = JSONObject().put("refreshToken", refresh).toString()
        val response = postJson(Config.BASE + "api/v1/auth/refresh", body, null) ?: return null
        val token = response.optString("accessToken", "")
        if (token.isEmpty()) return null
        ShellSession.save(this, response)
        return token
    }

    private fun getJson(url: String, token: String, channel: Boolean = false): JSONObject? =
        request("GET", url, null, token, channel)
    private fun postJson(url: String, body: String, token: String?): JSONObject? =
        request("POST", url, body, token)

    private fun request(
        method: String,
        url: String,
        body: String?,
        token: String?,
        channel: Boolean = false,
    ): JSONObject? {
        // П.46: любой запрос тика считается; без ответа (код не 2xx или
        // исключение) — это сбой. Так сеть отличается от тишины: раньше null
        // молча означал «событий нет». Отдельно считаются запросы самих
        // каналов: успешное продление токена не должно прятать их отказ.
        tickRequests++
        if (channel) tickChannelRequests++
        return try {
            val conn = (URL(url).openConnection() as HttpURLConnection).apply {
                connectTimeout = 12_000
                readTimeout = 20_000
                requestMethod = method
                setRequestProperty("User-Agent", "SamosvalTest-APK")
                if (token != null) setRequestProperty("Authorization", "Bearer $token")
                if (body != null) {
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                }
            }
            try {
                if (body != null) conn.outputStream.use { it.write(body.toByteArray()) }
                if (conn.responseCode !in 200..299) {
                    tickFailures++
                    if (channel) tickChannelFailures++
                    Log.d(TAG, "$method $url -> ${conn.responseCode}")
                    return null
                }
                JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
            } finally {
                conn.disconnect()
            }
        } catch (e: CancellationException) {
            // Отмена корутины не сбой сети: пробрасываем до цикла, иначе
            // остановка службы попадёт в счётчик неудач и в backoff.
            throw e
        } catch (e: Exception) {
            tickFailures++
            if (channel) tickChannelFailures++
            Log.d(TAG, "$method $url failed: ${e.message}")
            null
        }
    }

    private fun enc(value: String) = java.net.URLEncoder.encode(value, "UTF-8")

    companion object {
        private const val TAG = "NotifyService"
        private const val FOREGROUND_ID = 4100

        // События жалоб, о которых стоит уведомлять телефон: нужен выпуск,
        // выпуск готов, разбор закончен. Остальные виды — служебный ход работы
        // в админке (жалоба №82: «20 уведомлений от жалоб»).
        private val BUG_NOTIFY_KINDS = setOf("release_needed", "release_ready", "analysis")

        fun start(ctx: Context) {
            val intent = Intent(ctx, NotifyService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(intent)
            else ctx.startService(intent)
        }

        fun stop(ctx: Context) {
            ctx.stopService(Intent(ctx, NotifyService::class.java))
        }
    }
}
