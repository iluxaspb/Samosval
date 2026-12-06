package pro.iluxa.samosvaltest

import android.content.Context

/** Маленькое хранилище настроек оболочки (не данные приложения). */
object Prefs {
    private const val FILE = "shell"
    private const val K_NOTIFY = "notifications_enabled"
    private const val K_LAST_SEQ = "last_seq"
    // Состояние проверки обновления оболочки: последняя версия на сервере,
    // что уже скачано и чем закончилась проверка. Хранится отдельно, чтобы
    // раздел «Приложение» показывал правду и после перезапуска.
    private const val K_APK_LATEST = "apk_latest_code"
    private const val K_APK_READY = "apk_ready_code"
    private const val K_APK_STATE = "apk_state"
    private const val K_APK_MESSAGE = "apk_message"

    private fun p(ctx: Context) = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    fun notificationsEnabled(ctx: Context): Boolean = p(ctx).getBoolean(K_NOTIFY, true)
    fun setNotificationsEnabled(ctx: Context, value: Boolean) =
        p(ctx).edit().putBoolean(K_NOTIFY, value).apply()

    fun lastSeq(ctx: Context): Long = p(ctx).getLong(K_LAST_SEQ, 0)
    fun setLastSeq(ctx: Context, value: Long) = p(ctx).edit().putLong(K_LAST_SEQ, value).apply()

    fun apkLatest(ctx: Context): Int = p(ctx).getInt(K_APK_LATEST, 0)
    fun setApkLatest(ctx: Context, value: Int) = p(ctx).edit().putInt(K_APK_LATEST, value).apply()

    fun apkReady(ctx: Context): Int = p(ctx).getInt(K_APK_READY, 0)
    fun setApkReady(ctx: Context, value: Int) = p(ctx).edit().putInt(K_APK_READY, value).apply()

    fun apkState(ctx: Context): String = p(ctx).getString(K_APK_STATE, "") ?: ""
    fun apkMessage(ctx: Context): String = p(ctx).getString(K_APK_MESSAGE, "") ?: ""

    fun setApkState(ctx: Context, state: String, message: String) =
        p(ctx).edit().putString(K_APK_STATE, state).putString(K_APK_MESSAGE, message).apply()
}
