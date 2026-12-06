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
 * Android не даёт держать вечное соединение дёшево, поэтому такт 20 секунд,
 * а после сна системы пропущенное догоняется по номеру последнего сообщения.
 */
class NotifyService : Service() {
    private val scope = CoroutineScope(Dispatchers.IO + Job())
    private var loop: Job? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startForeground(FOREGROUND_ID, serviceNotification())
        loop = scope.launch {
            while (isActive) {
                runCatching { tick() }
                delay(TICK_MS)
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

    private suspend fun tick() {
        if (!Prefs.notificationsEnabled(this)) return
        if (!ShellSession.hasSession(this)) return
        val token = validToken() ?: return

        checkChat(token)
        if (ShellSession.isAdmin(this)) checkBugs(token)
    }

    private suspend fun checkChat(token: String) {
        val after = ShellSession.chatAfter(this)
        val url = Config.BASE + "api/v1/chat?limit=20" +
            (if (after.isNotEmpty()) "&after=" + enc(after) else "")
        val body = getJson(url, token) ?: return
        val messages = body.optJSONArray("messages") ?: body.optJSONArray("rows") ?: return
        val me = ShellSession.uid(this)
        var lastId = after
        var count = 0
        var author = ""
        var text = ""
        for (i in 0 until messages.length()) {
            val m = messages.getJSONObject(i)
            val id = m.optString("message_id", m.optString("id", ""))
            if (id.isNotEmpty()) lastId = id
            if (m.optString("author_uid") == me) continue
            count++
            author = m.optString("author_name", author)
            text = m.optString("body", text)
        }
        if (lastId.isNotEmpty() && lastId != after) ShellSession.setChatAfter(this, lastId)
        if (count > 0) {
            notifyEvent(
                id = 4201,
                title = if (count == 1) "Чат: $author" else "Чат: $count новых сообщений",
                body = text.take(160),
                route = "chat"
            )
        }
    }

    private suspend fun checkBugs(token: String) {
        val since = ShellSession.bugSince(this)
        val url = Config.BASE + "api/v1/bugs/events?limit=20" +
            (if (since.isNotEmpty()) "&since=" + enc(since) else "")
        val body = getJson(url, token) ?: return
        val events = body.optJSONArray("events") ?: body.optJSONArray("rows") ?: return
        var newest = since
        var count = 0
        var title = ""
        var detail = ""
        for (i in 0 until events.length()) {
            val e = events.getJSONObject(i)
            val at = e.optString("created_at", "")
            if (at.isNotEmpty() && (newest.isEmpty() || at > newest)) newest = at
            count++
            title = e.optString("title", title)
            detail = e.optString("detail", detail)
        }
        if (newest.isNotEmpty() && newest != since) ShellSession.setBugSince(this, newest)
        if (count > 0) {
            notifyEvent(
                id = 4202,
                title = if (count == 1) "Жалобы: $title" else "Жалобы: $count событий",
                body = detail.take(160),
                route = "bugs"
            )
        }
    }

    private fun notifyEvent(id: Int, title: String, body: String, route: String) {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
            android.content.pm.PackageManager.PERMISSION_GRANTED
        ) return
        val intent = Intent(this, MainActivity::class.java).apply {
            putExtra("route", route)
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

    private fun getJson(url: String, token: String): JSONObject? = request("GET", url, null, token)
    private fun postJson(url: String, body: String, token: String?): JSONObject? =
        request("POST", url, body, token)

    private fun request(method: String, url: String, body: String?, token: String?): JSONObject? {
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
                    Log.d("NotifyService", "$method $url -> ${conn.responseCode}")
                    return null
                }
                JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
            } finally {
                conn.disconnect()
            }
        } catch (e: Exception) {
            Log.d("NotifyService", "$method $url failed: ${e.message}")
            null
        }
    }

    private fun enc(value: String) = java.net.URLEncoder.encode(value, "UTF-8")

    companion object {
        private const val FOREGROUND_ID = 4100
        private const val TICK_MS = 20_000L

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
