package pro.iluxa.samosvaltest

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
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
 */
object ApkUpdater {
    private const val TAG = "ApkUpdater"
    private const val NOTIFY_ID = 4101

    fun checkAndOffer(ctx: Context, silent: Boolean = false) {
        try {
            val json = JSONObject(httpGet(Config.VERSION_URL))
            val apk = json.optJSONObject("apk") ?: return
            val code = apk.optInt("code", 0)
            val url = apk.optString("url", "")
            val sha = apk.optString("sha256", "")
            if (code <= BuildConfig.VERSION_CODE) return
            if (code <= Prefs.apkCodeSeen(ctx)) return // уже предлагали — не навязываемся
            if (url.isEmpty() || sha.isEmpty()) return

            val dir = File(ctx.filesDir, "updates").apply { mkdirs() }
            val target = File(dir, "samosval-test-$code.apk")
            val got = download(url, target)
            if (!got.equals(sha, ignoreCase = true)) {
                target.delete()
                Log.w(TAG, "APK sha256 mismatch")
                return
            }
            Prefs.setApkCodeSeen(ctx, code)
            offerInstall(ctx, target)
        } catch (e: Exception) {
            Log.w(TAG, "apk check failed: ${e.message}")
        }
    }

    private fun offerInstall(ctx: Context, apk: File) {
        val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.files", apk)
        val install = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        val pending = PendingIntent.getActivity(
            ctx, 0, install,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notification = NotificationCompat.Builder(ctx, SamosvalApp.CHANNEL_EVENTS)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Обновление приложения")
            .setContentText("Нажмите, чтобы установить новую версию")
            .setAutoCancel(true)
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
