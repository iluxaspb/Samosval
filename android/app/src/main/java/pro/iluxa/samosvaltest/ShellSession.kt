package pro.iluxa.samosvaltest

import android.content.Context
import org.json.JSONObject

/**
 * Сеанс пользователя для фоновых уведомлений. Страница отдаёт его оболочке
 * через мост, когда человек входит, обновляет токен или выходит. Токены
 * лежат только на этом телефоне, в приватном хранилище приложения.
 *
 * Отметки лент (что уже показано) хранятся по uid — см. [NotifyMarks]. Раньше
 * они были общими на телефон, и смена пользователя переносила чужую отметку:
 * новый человек получал пачку показанных другому сообщений, а вернувшийся терял
 * пришедшее без него (п.47).
 */
object ShellSession {
    private const val FILE = "session"
    private const val K_ACCESS = "access"
    private const val K_REFRESH = "refresh"
    private const val K_EXPIRES = "expires"
    private const val K_UID = "uid"
    private const val K_NAME = "name"
    private const val K_ADMIN = "admin"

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

    /**
     * Выход: токены и профиль. Отметки лент стирать не нужно — они привязаны к
     * uid ([NotifyMarks]), поэтому после выхода ни одна не читается: опрос без
     * пользователя не идёт, а следующий вошедший увидит только свои ключи.
     * Если удалять их при выходе, вернувшийся человек молча терял бы то, что
     * пришло в его отсутствие. Прежние общие ключи на диске остаются
     * нетронутыми: их владельца доказать нельзя, и они просто не читаются.
     */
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

    fun chatAfter(ctx: Context, uid: String): String =
        str(ctx, NotifyMarks.chatAfterKey(uid))

    fun setChatAfter(ctx: Context, uid: String, id: String) {
        val key = NotifyMarks.chatAfterKey(uid)
        if (key.isEmpty() || id.isEmpty()) return
        p(ctx).edit().putString(key, id).apply()
    }

    fun chatReady(ctx: Context, uid: String): Boolean = flag(ctx, NotifyMarks.chatReadyKey(uid))

    fun markChatReady(ctx: Context, uid: String) = setFlag(ctx, NotifyMarks.chatReadyKey(uid))

    // Курсор ленты жалоб — пара «миллисекунды события + его номер»: время
    // сервер отдаёт числом `at`, а номер `id` разделяет события одной
    // миллисекунды (жалоба №82, 06.12.2026; п.47).
    fun bugSinceMs(ctx: Context, uid: String): Long =
        p(ctx).getLong(NotifyMarks.bugSinceMsKey(uid), 0L)

    fun bugSinceId(ctx: Context, uid: String): Long =
        p(ctx).getLong(NotifyMarks.bugSinceIdKey(uid), 0L)

    fun setBugCursor(ctx: Context, uid: String, atMs: Long, eventId: Long) {
        val msKey = NotifyMarks.bugSinceMsKey(uid)
        val idKey = NotifyMarks.bugSinceIdKey(uid)
        if (msKey.isEmpty() || idKey.isEmpty()) return
        p(ctx).edit().putLong(msKey, atMs).putLong(idKey, eventId).apply()
    }

    fun bugsReady(ctx: Context, uid: String): Boolean = flag(ctx, NotifyMarks.bugsReadyKey(uid))

    fun markBugsReady(ctx: Context, uid: String) = setFlag(ctx, NotifyMarks.bugsReadyKey(uid))

    private fun str(ctx: Context, key: String): String =
        if (key.isEmpty()) "" else p(ctx).getString(key, "").orEmpty()

    private fun flag(ctx: Context, key: String): Boolean =
        key.isNotEmpty() && p(ctx).getBoolean(key, false)

    private fun setFlag(ctx: Context, key: String) {
        if (key.isNotEmpty()) p(ctx).edit().putBoolean(key, true).apply()
    }

    fun hasSession(ctx: Context): Boolean = access(ctx).isNotEmpty() || refresh(ctx).isNotEmpty()
}
