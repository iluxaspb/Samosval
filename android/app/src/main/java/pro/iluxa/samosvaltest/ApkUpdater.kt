package pro.iluxa.samosvaltest

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * Обновление самого APK-файла. Содержимое приложения обновляется без нажатий
 * (BundleManager), а оболочка меняется редко — здесь одно нажатие «Установить»
 * на системном экране.
 *
 * Решение владельца 06.12.2026: наличие обновления обязано быть видимым.
 * Поэтому:
 *  - «уже предлагали» больше не глушит проверку навсегда: прежний
 *    apkCodeSeen не давал предложить ту же версию второй раз, и после
 *    смахнутого уведомления обновление пропадало молча;
 *  - скачанный файл остаётся на телефоне, а его код — в настройках, поэтому
 *    страница (ShellBridge.info → apkUpdate) видит обновление и показывает
 *    своё окно с кнопкой «Установить» даже без разрешения на уведомления;
 *  - установку запускает и само приложение (install), а не только уведомление.
 */
object ApkUpdater {
    private const val TAG = "ApkUpdater"
    private const val NOTIFY_ID = 4101

    /**
     * Проверить обновление оболочки, скачать файл и предложить установку.
     * Возвращает состояние для журнала и моста: state = none | ready | error.
     * Вызывается из фонового потока — здесь сеть и диск.
     */
    @Synchronized
    fun checkAndOffer(ctx: Context): JSONObject {
        // Сборка для Google Play не обновляет себя: Play запрещает
        // самообновление вне магазина. Обновления такой сборки приходят
        // только через Play (BuildConfig.PLAY_BUILD, flavor "play").
        if (BuildConfig.PLAY_BUILD) return state("none")
        return try {
            val json = JSONObject(httpGet(Config.VERSION_URL))
            val apk = json.optJSONObject("apk") ?: return state("none")
            val code = apk.optInt("code", 0)
            val url = apk.optString("url", "")
            val sha = apk.optString("sha256", "")
            if (code <= BuildConfig.VERSION_CODE) {
                // Установленная оболочка уже не старше серверной: запомненное
                // предложение больше не нужно.
                Prefs.setApkCodeSeen(ctx, BuildConfig.VERSION_CODE)
                return state("none")
            }
            if (url.isEmpty() || sha.isEmpty()) return state("error", "в version.json нет адреса APK")
            val target = apkFile(ctx, code)
            // Повторная проверка не качает файл заново: он уже лежит и совпал
            // по SHA-256 при прошлой загрузке.
            if (!target.isFile || !sha256Of(target).equals(sha, ignoreCase = true)) {
                val got = download(url, target)
                if (!got.equals(sha, ignoreCase = true)) {
                    target.delete()
                    Log.w(TAG, "APK sha256 mismatch")
                    return state("error", "скачанный файл не совпал по контрольной сумме")
                }
            }
            Prefs.setApkCodeSeen(ctx, code)
            offerInstall(ctx, target, code)
            state("ready", null, code)
        } catch (e: Exception) {
            Log.w(TAG, "apk check failed: ${e.message}")
            state("error", e.message ?: e.javaClass.simpleName)
        }
    }

    /** Есть ли уже скачанное обновление оболочки — для окна в приложении. */
    fun availableUpdate(ctx: Context): JSONObject? {
        // В сборке Play обновлений APK не бывает: их приносит магазин.
        if (BuildConfig.PLAY_BUILD) return null
        val code = Prefs.apkCodeSeen(ctx)
        if (code <= BuildConfig.VERSION_CODE) return null
        if (!apkFile(ctx, code).isFile) return null
        return JSONObject().put("code", code).put("version", "1.0.$code")
    }

    /**
     * Запустить установку скачанного обновления из самого приложения.
     * Возвращает false, если файла нет — тогда страница предложит проверить.
     */
    fun install(ctx: Context): Boolean {
        if (BuildConfig.PLAY_BUILD) return false
        val code = Prefs.apkCodeSeen(ctx)
        if (code <= BuildConfig.VERSION_CODE) return false
        val file = apkFile(ctx, code)
        if (!file.isFile) return false
        return try {
            ctx.startActivity(installIntent(ctx, file))
            true
        } catch (e: Exception) {
            Log.w(TAG, "install failed: ${e.message}")
            false
        }
    }

    private fun apkFile(ctx: Context, code: Int): File =
        File(File(ctx.filesDir, "updates").apply { mkdirs() }, "samosval-test-$code.apk")

    private fun state(kind: String, message: String? = null, code: Int = 0): JSONObject {
        val out = JSONObject().put("state", kind)
        if (code > 0) out.put("code", code).put("version", "1.0.$code")
        if (message != null) out.put("message", message)
        return out
    }

    private fun installIntent(ctx: Context, apk: File): Intent {
        val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.files", apk)
        return Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }

    private fun offerInstall(ctx: Context, apk: File, code: Int) {
        val pending = PendingIntent.getActivity(
            ctx, 0, installIntent(ctx, apk),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notification = NotificationCompat.Builder(ctx, SamosvalApp.CHANNEL_EVENTS)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Обновление приложения")
            .setContentText("Нажмите, чтобы установить версию 1.0.$code")
            .setStyle(NotificationCompat.BigTextStyle().bigText(
                "Вышла новая версия приложения 1.0.$code. Нажмите, чтобы установить. " +
                    "Данные и вход сохранятся."
            ))
            .setAutoCancel(true)
            // Одна и та же новость не должна звенеть при каждой проверке.
            .setOnlyAlertOnce(true)
            .setContentIntent(pending)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .build()
        if (Build.VERSION.SDK_INT < 33 ||
            ctx.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) ==
            android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            ctx.getSystemService(NotificationManager::class.java).notify(NOTIFY_ID, notification)
        }
    }

    private fun sha256Of(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(128 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                digest.update(buf, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun httpGet(url: String): String {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 15_000
            readTimeout = 30_000
            setRequestProperty("Cache-Control", "no-cache")
            setRequestProperty("User-Agent", "SamosvalTest-APK")
        }
        try {
            if (conn.responseCode !in 200..299) error("HTTP ${conn.responseCode}")
            return conn.inputStream.bufferedReader().use { it.readText() }
        } finally {
            conn.disconnect()
        }
    }

    private fun download(url: String, out: File): String {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 15_000
            readTimeout = 300_000
            useCaches = false
            setRequestProperty("Cache-Control", "no-cache")
            setRequestProperty("User-Agent", "SamosvalTest-APK")
            // APK — уже сжатый архив, но заголовок просим: сервер может отдать
            // его как есть, а если сжал — разожмём и проверим SHA.
            setRequestProperty("Accept-Encoding", "gzip")
        }
        try {
            if (conn.responseCode !in 200..299) error("HTTP ${conn.responseCode}")
            val gzipped = conn.contentEncoding?.contains("gzip", ignoreCase = true) == true
            val digest = MessageDigest.getInstance("SHA-256")
            val raw = conn.inputStream
            val input = if (gzipped) java.util.zip.GZIPInputStream(raw) else raw
            input.use { stream ->
                FileOutputStream(out).use { output ->
                    val buf = ByteArray(128 * 1024)
                    while (true) {
                        val n = stream.read(buf)
                        if (n <= 0) break
                        digest.update(buf, 0, n)
                        output.write(buf, 0, n)
                    }
                }
            }
            return digest.digest().joinToString("") { "%02x".format(it) }
        } finally {
            conn.disconnect()
        }
    }
}
