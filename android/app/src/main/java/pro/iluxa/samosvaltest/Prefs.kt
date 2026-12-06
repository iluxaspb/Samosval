package pro.iluxa.samosvaltest

import android.content.Context

/** Маленькое хранилище настроек оболочки (не данные приложения). */
object Prefs {
    private const val FILE = "shell"
    private const val K_NOTIFY = "notifications_enabled"
    private const val K_LAST_SEQ = "last_seq"
    private const val K_APK_CODE = "apk_code_seen"

    private fun p(ctx: Context) = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    fun notificationsEnabled(ctx: Context): Boolean = p(ctx).getBoolean(K_NOTIFY, true)
    fun setNotificationsEnabled(ctx: Context, value: Boolean) =
        p(ctx).edit().putBoolean(K_NOTIFY, value).apply()

    fun lastSeq(ctx: Context): Long = p(ctx).getLong(K_LAST_SEQ, 0)
    fun setLastSeq(ctx: Context, value: Long) = p(ctx).edit().putLong(K_LAST_SEQ, value).apply()

    fun apkCodeSeen(ctx: Context): Int = p(ctx).getInt(K_APK_CODE, 0)
    fun setApkCodeSeen(ctx: Context, value: Int) = p(ctx).edit().putInt(K_APK_CODE, value).apply()
}
