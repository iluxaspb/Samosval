package pro.iluxa.samosvaltest

import android.content.Context
import org.json.JSONObject

/**
 * Сеанс пользователя для фоновых уведомлений. Страница отдаёт его оболочке
 * через мост, когда человек входит, обновляет токен или выходит. Токены
 * лежат только на этом телефоне, в приватном хранилище приложения.
 */
object ShellSession {
    private const val FILE = "session"
    private const val K_ACCESS = "access"
    private const val K_REFRESH = "refresh"
    private const val K_EXPIRES = "expires"
    private const val K_UID = "uid"
    private const val K_NAME = "name"
    private const val K_ADMIN = "admin"
    private const val K_CHAT_AFTER = "chat_after"
    // Курсор ленты жалоб — пара «миллисекунды события + его номер»: время
    // сервер отдаёт числом `at`, а номер `id` разделяет события одной
    // миллисекунды (жалоба №82, 06.12.2026).
    private const val K_BUG_SINCE_MS = "bug_since_ms"
    private const val K_BUG_SINCE_ID = "bug_since_id"

    private fun p(ctx: Context) = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    fun save(ctx: Context, json: JSONObject) {
        val e = p(ctx).edit()
        if (json.has("accessToken")) e.putString(K_ACCESS, json.optString("accessToken"))
        if (json.has("refreshToken")) e.putString(K_REFRESH, json.optString("refreshToken"))
        if (json.has("expiresAt")) e.putLong(K_EXPIRES, json.optLong("expiresAt"))
        if (json.has("uid")) e.putString(K_UID, json.optString("uid"))
        if (json.has("name")) e.putString(K_NAME, json.optString("name"))
        if (json.has("admin")) e.putBoolean(K_ADMIN, json.optBoolean("admin", false))
        e.apply()
    }

    fun clear(ctx: Context) {
        p(ctx).edit()
            .remove(K_ACCESS).remove(K_REFRESH).remove(K_EXPIRES)
            .remove(K_UID).remove(K_NAME).remove(K_ADMIN).apply()
    }

    fun access(ctx: Context): String = p(ctx).getString(K_ACCESS, "").orEmpty()
    fun refresh(ctx: Context): String = p(ctx).getString(K_REFRESH, "").orEmpty()
    fun uid(ctx: Context): String = p(ctx).getString(K_UID, "").orEmpty()
    fun isAdmin(ctx: Context): Boolean = p(ctx).getBoolean(K_ADMIN, false)
    fun name(ctx: Context): String = p(ctx).getString(K_NAME, "").orEmpty()
    fun expiresAt(ctx: Context): Long = p(ctx).getLong(K_EXPIRES, 0)

    fun chatAfter(ctx: Context): String = p(ctx).getString(K_CHAT_AFTER, "").orEmpty()
    fun setChatAfter(ctx: Context, id: String) = p(ctx).edit().putString(K_CHAT_AFTER, id).apply()
    fun bugSinceMs(ctx: Context): Long = p(ctx).getLong(K_BUG_SINCE_MS, 0L)
    fun bugSinceId(ctx: Context): Long = p(ctx).getLong(K_BUG_SINCE_ID, 0L)
    fun setBugCursor(ctx: Context, atMs: Long, eventId: Long) = p(ctx).edit()
        .putLong(K_BUG_SINCE_MS, atMs).putLong(K_BUG_SINCE_ID, eventId).apply()

    fun hasSession(ctx: Context): Boolean = access(ctx).isNotEmpty() || refresh(ctx).isNotEmpty()
}
