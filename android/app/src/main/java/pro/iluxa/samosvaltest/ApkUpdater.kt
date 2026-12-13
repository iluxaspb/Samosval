package pro.iluxa.samosvaltest

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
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
 * Решение владельца 06.12.2026: наличие обновления обязано быть видимым, а
 * проверка — работать. Поэтому состояние проверки хранится целиком (установлено,
 * последняя версия на сервере, скачано, ошибка) и отдаётся странице: раздел
 * «Приложение» в настройках показывает его без догадок.
 *
 * Ошибка 1.17.90: в version.json адрес файла относительный («/apk/…»), а
 * `URL("/apk/…")` падает с MalformedURLException. Исключение глушилось в
 * журнал, страница ничего не показывала — обновление «не приходило» совсем.
 * Теперь адрес всегда склеивается с адресом сервера ([resolveUrl]).
 */
object ApkUpdater {
    private const val TAG = "ApkUpdater"
    private const val NOTIFY_ID = 4101

    /** Состояния проверки — те же слова понимает страница. */
    const val STATE_IDLE = "idle"
    const val STATE_CHECKING = "checking"
    const val STATE_DOWNLOADING = "downloading"
    const val STATE_READY = "ready"
    const val STATE_NONE = "none"
    const val STATE_ERROR = "error"
    const val STATE_PERMISSION = "permission"
    const val STATE_PLAY = "play"

    /**
     * Полный адрес файла обновления. В version.json он относительный
     * («/apk/samosval-test-1234.apk»), и `URL()` такой адрес не принимает —
     * именно из-за этого обновление APK не работало вовсе.
     */
    fun resolveUrl(raw: String, base: String = Config.BASE): String {
        val value = raw.trim()
        if (value.isEmpty()) return ""
        if (value.startsWith("https://") || value.startsWith("http://")) return value
        return base.trimEnd('/') + "/" + value.trimStart('/')
    }

    /**
     * Состояние без сети: что установлено, что последнее известно о сервере,
     * что скачано и можно ли ставить. Дёшево — только настройки и файл.
     */
    fun snapshot(ctx: Context): JSONObject {
        val out = JSONObject()
        val (contentVersion, contentBuild) = BundleManager.currentVersion(ctx)
        if (BuildConfig.PLAY_BUILD) {
            return out.put("installed", JSONObject()
                    .put("code", BuildConfig.VERSION_CODE)
                    .put("version", BuildConfig.VERSION_NAME))
                .put("content", JSONObject()
                    .put("version", contentVersion)
                    .put("build", contentBuild))
                .put("state", STATE_PLAY)
                .put("message", "Обновления этой сборки приносит Google Play")
        }
        val readyCode = Prefs.apkReady(ctx)
        val readyFile = if (readyCode > 0) apkFile(ctx, readyCode) else null
        val ready = if (readyCode > 0 && readyFile != null) {
            ApkPolicy.Ready(
                code = readyCode,
                sha256 = if (readyFile.isFile) sha256Of(readyFile) else "",
                fileExists = readyFile.isFile,
            )
        } else null
        val model = ApkPolicy.snapshotModel(
            installedCode = BuildConfig.VERSION_CODE,
            installedVersion = BuildConfig.VERSION_NAME,
            contentVersion = contentVersion,
            contentBuild = contentBuild,
            storedLatest = Prefs.apkLatest(ctx),
            record = approvedForSnapshot(ctx),
            ready = ready,
            state = Prefs.apkState(ctx),
            message = Prefs.apkMessage(ctx),
        )
        out.put("installed", JSONObject()
            .put("code", model.shellCode)
            .put("version", model.shellVersion))
        // Номер оболочки и версия содержимого — раздельно: откат содержимого
        // не должен выглядеть как откат приложения.
        out.put("content", JSONObject()
            .put("version", model.contentVersion)
            .put("build", model.contentBuild))
        if (model.latestCode > 0) {
            out.put("latest", JSONObject()
                .put("code", model.latestCode)
                .put("version", model.latestVersion ?: ApkPolicy.versionLabel(model.latestCode, "")))
        }
        if (model.readyCode != null) {
            out.put("ready", JSONObject()
                .put("code", model.readyCode)
                .put("version", model.readyVersion))
        }
        out.put("state", model.state)
            .put("message", model.message)
            .put("canInstall", canInstall(ctx))
        return out
    }

    /** Пометить, что проверка началась: страница сразу видит «Проверяю…». */
    fun beginCheck(ctx: Context) = mark(ctx, STATE_CHECKING, "Проверяю обновление…")

    /**
     * Проверить обновление оболочки, скачать файл и предложить установку.
     * Вызывается из фонового потока — здесь сеть и диск. Возвращает состояние.
     */
    @Synchronized
    fun checkAndOffer(ctx: Context): JSONObject {
        if (BuildConfig.PLAY_BUILD) return snapshot(ctx)
        mark(ctx, STATE_CHECKING, "Проверяю обновление…")
        return try {
            val json = JSONObject(httpGet(Config.VERSION_URL))
            val apk = json.optJSONObject("apk")
            if (apk == null) {
                mark(ctx, STATE_NONE, "Сервер не сообщает о версии приложения")
                return snapshot(ctx)
            }
            val code = apk.optInt("code", 0)
            val url = resolveUrl(apk.optString("url", ""))
            val sha = apk.optString("sha256", "")
            val version = apk.optString("version", "")
            // Номер оболочки только растёт: откат содержимого на сервере не
            // должен уменьшать «последнюю версию» на телефоне.
            Prefs.setApkLatest(ctx, ApkPolicy.approvedCode(Prefs.apkLatest(ctx), code))
            val record = ApkPolicy.Record(code, version, url, sha)
            when (val decision = ApkPolicy.decide(BuildConfig.VERSION_CODE, record, readyState(ctx))) {
                is ApkPolicy.Decision.Error -> mark(ctx, STATE_ERROR, decision.message)
                is ApkPolicy.Decision.None -> mark(ctx, STATE_NONE, decision.message)
                is ApkPolicy.Decision.Ready -> {
                    writeApproved(ctx, decision.record)
                    val label = ApkPolicy.versionLabel(decision.record.code, decision.record.version)
                    mark(ctx, STATE_READY, "Обновление $label скачано")
                    offerInstall(ctx, decision.record)
                }
                is ApkPolicy.Decision.Download -> {
                    // Файл прошлой одобренной версии не должен остаться и быть
                    // предложен как готовый: удаляем его и снимаем отметку.
                    decision.discard?.let { stale ->
                        apkFile(ctx, stale.code).delete()
                        if (Prefs.apkReady(ctx) == stale.code) Prefs.setApkReady(ctx, 0)
                    }
                    writeApproved(ctx, decision.record)
                    val label = ApkPolicy.versionLabel(decision.record.code, decision.record.version)
                    val target = apkFile(ctx, decision.record.code)
                    // Повторная проверка не качает файл заново: он уже лежит и
                    // совпал по SHA-256 при прошлой загрузке.
                    if (!target.isFile ||
                        !sha256Of(target).equals(decision.record.sha256, ignoreCase = true)
                    ) {
                        mark(ctx, STATE_DOWNLOADING, "Скачиваю обновление $label…")
                        val got = download(decision.record.url, target)
                        if (!got.equals(decision.record.sha256, ignoreCase = true)) {
                            target.delete()
                            mark(ctx, STATE_ERROR, "Скачанный файл не совпал по контрольной сумме")
                            return snapshot(ctx)
                        }
                    }
                    Prefs.setApkReady(ctx, decision.record.code)
                    mark(ctx, STATE_READY, "Обновление $label скачано")
                    offerInstall(ctx, decision.record)
                }
            }
            snapshot(ctx)
        } catch (e: Exception) {
            Log.w(TAG, "apk check failed: ${e.message}")
            mark(ctx, STATE_ERROR, e.message ?: e.javaClass.simpleName)
            snapshot(ctx)
        }
    }

    /**
     * Запустить установку скачанного обновления из самого приложения.
     * Если системе ещё не разрешена установка приложений из этого источника,
     * открываем нужный экран настроек и говорим об этом прямо.
     */
    fun install(ctx: Context): JSONObject {
        if (BuildConfig.PLAY_BUILD) return snapshot(ctx)
        val state = snapshot(ctx)
        val ready = state.optJSONObject("ready")
            ?: return snapshot(ctx).put("message", "Скачанного обновления нет — сначала проверьте обновление")
        val code = ready.optInt("code", 0)
        val file = apkFile(ctx, code)
        if (!file.isFile) {
            mark(ctx, STATE_IDLE, "Файл обновления не найден — проверьте обновление заново")
            return snapshot(ctx)
        }
        if (!canInstall(ctx)) {
            runCatching {
                ctx.startActivity(unknownSourcesIntent(ctx).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
            mark(ctx, STATE_PERMISSION,
                "Разрешите установку приложений для «Самосвал Тест» и нажмите «Установить обновление» ещё раз")
            return snapshot(ctx)
        }
        return try {
            ctx.startActivity(installIntent(ctx, file))
            mark(ctx, STATE_READY, "Открыт системный экран установки")
            snapshot(ctx)
        } catch (e: Exception) {
            Log.w(TAG, "install failed: ${e.message}")
            mark(ctx, STATE_ERROR, e.message ?: "не удалось открыть установку")
            snapshot(ctx)
        }
    }

    /** Можно ли системе ставить APK из этого приложения. */
    fun canInstall(ctx: Context): Boolean = try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            ctx.packageManager.canRequestPackageInstalls()
        } else true
    } catch (_: Exception) {
        true
    }

    private fun mark(ctx: Context, state: String, message: String) {
        Prefs.setApkState(ctx, state, message)
    }

    private fun updatesDir(ctx: Context): File =
        File(ctx.filesDir, "updates").apply { mkdirs() }

    private fun apkFile(ctx: Context, code: Int): File =
        File(updatesDir(ctx), "samosval-test-$code.apk")

    /** Что уже скачано: номер, SHA-256 файла и его наличие. */
    private fun readyState(ctx: Context): ApkPolicy.Ready? {
        val code = Prefs.apkReady(ctx)
        if (code <= 0) return null
        val file = apkFile(ctx, code)
        return ApkPolicy.Ready(
            code = code,
            sha256 = if (file.isFile) sha256Of(file) else "",
            fileExists = file.isFile,
        )
    }

    /**
     * Одобренная запись об APK. Хранится отдельным файлом рядом со скачанными
     * APK и переживает перезапуск. Старые установки, где файла ещё нет,
     * продолжают работать по прежним настройкам (номер + скачанный файл).
     */
    private fun approvedForSnapshot(ctx: Context): ApkPolicy.Record? {
        readApproved(ctx)?.let { return it }
        val ready = Prefs.apkReady(ctx)
        if (ready <= 0) return null
        val file = apkFile(ctx, ready)
        if (!file.isFile) return null
        // Старая оболочка не знала URL/SHA одобренной записи: для показа
        // «скачано» достаточно номера и фактического SHA файла.
        return ApkPolicy.Record(ready, "", "legacy", sha256Of(file))
    }

    private fun approvedFile(ctx: Context): File = File(updatesDir(ctx), "approved.json")

    private fun readApproved(ctx: Context): ApkPolicy.Record? = runCatching {
        val o = JSONObject(approvedFile(ctx).readText())
        val code = o.optInt("code", 0)
        if (code <= 0) return@runCatching null
        ApkPolicy.Record(
            code = code,
            version = o.optString("version", ""),
            url = o.optString("url", ""),
            sha256 = o.optString("sha256", ""),
        )
    }.getOrNull()

    /** Записать одобренную запись атомарно: временный файл + переименование. */
    private fun writeApproved(ctx: Context, record: ApkPolicy.Record) {
        val target = approvedFile(ctx)
        val tmp = File(target.parentFile, ".approved.json.tmp")
        val json = JSONObject()
            .put("code", record.code)
            .put("version", record.version)
            .put("url", record.url)
            .put("sha256", record.sha256)
            .put("file", "samosval-test-${record.code}.apk")
        tmp.writeText(json.toString())
        if (!tmp.renameTo(target)) {
            tmp.delete()
            Log.w(TAG, "не удалось сохранить одобренную запись APK")
        }
    }

    private fun installIntent(ctx: Context, apk: File): Intent {
        val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.files", apk)
        return Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }

    private fun unknownSourcesIntent(ctx: Context): Intent =
        Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${ctx.packageName}"))

    private fun offerInstall(ctx: Context, record: ApkPolicy.Record) {
        // Нажатие на уведомление ведёт прямо к обновлению: приложение откроет
        // системный экран установки, а если система ещё не разрешает установку
        // из этого источника — раздел «Приложение» и экран разрешения
        // (замечание владельца 06.12.2026).
        val open = Intent(ctx, MainActivity::class.java).apply {
            putExtra("route", "update")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        val pending = PendingIntent.getActivity(
            ctx, 1, open,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val version = ApkPolicy.versionLabel(record.code, record.version)
        val notification = NotificationCompat.Builder(ctx, SamosvalApp.CHANNEL_EVENTS)
            .setSmallIcon(R.mipmap.ic_launcher)
            // Решение владельца 06.12.2026: в уведомлении прямо сказано, что
            // доступна новая версия и что нажать — значит обновить.
            .setContentTitle("Доступна новая версия $version")
            .setContentText("Нажмите, чтобы обновить приложение")
            .setStyle(NotificationCompat.BigTextStyle().bigText(
                "Доступна новая версия приложения $version. Нажмите, чтобы обновить. " +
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
        } else {
            // Разрешение не выдано — молчать нельзя: страница покажет окно сама.
            Log.i(TAG, "уведомление об обновлении не показано: нет разрешения POST_NOTIFICATIONS")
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
            if (conn.responseCode !in 200..299) error("HTTP ${conn.responseCode} для $url")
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
            if (conn.responseCode !in 200..299) error("HTTP ${conn.responseCode} для $url")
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
