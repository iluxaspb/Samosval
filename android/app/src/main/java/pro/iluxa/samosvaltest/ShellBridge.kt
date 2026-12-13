package pro.iluxa.samosvaltest

import android.app.Activity
import android.content.ContentValues
import android.content.Context
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream

/**
 * Мост между страницей и оболочкой. В браузере его нет — там всё работает как
 * раньше. Страница проверяет наличие моста через `window.SamosvalShell`.
 */
class ShellBridge(private val ctx: Context, private val web: WebView) {

    /**
     * Сохранить файл (PNG листка, CSV) в общую память телефона.
     *
     * Возвращает JSON-результат, и страница читает именно его:
     *   {"ok":true,"uri":…,"name":…,"bytes":N}
     *   {"ok":false,"code":"empty|denied|no-space|io|bad-data","error":…}
     * Сообщение об успехе показывается только при ok:true. Раньше результат
     * никто не читал, поэтому любой отказ (нет места, запрет, сбой провайдера)
     * выглядел как «Сохранено», а пустой файл 0 байт — тоже успехом.
     */
    @JavascriptInterface
    fun saveFile(name: String, base64: String, mime: String): String {
        val safe = name.replace(Regex("[^\\p{L}\\p{N}._ -]"), "_").ifBlank { "samosval.bin" }
        // Параметры типа ("text/csv;charset=utf-8") в MIME_TYPE MediaStore не нужны.
        val type = mime.substringBefore(';').trim().ifEmpty { "application/octet-stream" }
        val bytes = try {
            Base64.decode(base64, Base64.DEFAULT)
        } catch (e: IllegalArgumentException) {
            return errorJson("bad-data", "Файл повреждён")
        }
        // Пустой base64 раньше писал файл 0 байт и отвечал «ok».
        if (bytes.isEmpty()) return errorJson("empty", "Файл пустой — сохранять нечего")
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            saveToMediaStore(safe, type, bytes)
        } else {
            saveToPublicDir(safe, type, bytes)
        }
    }

    /** Android 10+: запись через MediaStore в «Картинки/Самосвал» или «Загрузки/Самосвал». */
    private fun saveToMediaStore(safe: String, mime: String, bytes: ByteArray): String {
        val isImage = mime.startsWith("image/")
        val collection = if (isImage)
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        else MediaStore.Downloads.EXTERNAL_CONTENT_URI
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, safe)
            put(MediaStore.MediaColumns.MIME_TYPE, mime)
            if (isImage) put(
                MediaStore.MediaColumns.RELATIVE_PATH,
                Environment.DIRECTORY_PICTURES + "/Samosval"
            ) else put(
                MediaStore.MediaColumns.RELATIVE_PATH,
                Environment.DIRECTORY_DOWNLOADS + "/Samosval"
            )
        }
        val resolver = ctx.contentResolver
        val target = try {
            resolver.insert(collection, values)
        } catch (e: SecurityException) {
            return errorJson("denied", e.message ?: "нет разрешения на запись")
        } ?: return errorJson("io", "не удалось создать файл")
        var saved = false
        try {
            // openOutputStream может вернуть null: тогда запись не выполнена, и
            // отвечать «ok» нельзя.
            val stream = resolver.openOutputStream(target)
                ?: return errorJson("io", "не удалось открыть файл для записи")
            stream.use { it.write(bytes); it.flush() }
            // Проверяем, что записано столько же байт: обрезанная запись — не успех.
            // null здесь значит «размер прочитать не удалось» (openFileDescriptor
            // вернул null или бросил исключение) — запись не подтверждена, поэтому
            // это отказ, а не успех.
            val size = runCatching {
                resolver.openFileDescriptor(target, "r")?.use { it.statSize }
            }.getOrNull()
            if (size == null || size != bytes.size.toLong()) {
                return errorJson("io", "не удалось подтвердить запись файла")
            }
            saved = true
            return JSONObject()
                .put("ok", true).put("uri", target.toString())
                .put("name", safe).put("bytes", bytes.size).toString()
        } catch (e: SecurityException) {
            return errorJson("denied", e.message ?: "нет разрешения на запись")
        } catch (e: Exception) {
            return errorJson("io", e.message ?: e.javaClass.simpleName)
        } finally {
            // При любом отказе запись MediaStore не оставляем сиротой в галерее.
            if (!saved) runCatching { resolver.delete(target, null, null) }
        }
    }

    /** Android 8–9: прямая запись в общую папку. Без права записи её нет — говорим честно. */
    private fun saveToPublicDir(safe: String, mime: String, bytes: ByteArray): String {
        if (!hasLegacyStoragePermission()) {
            return errorJson("denied", "Разрешите доступ к файлам в настройках телефона")
        }
        return try {
            val dir = File(
                Environment.getExternalStoragePublicDirectory(
                    if (mime.startsWith("image/")) Environment.DIRECTORY_PICTURES
                    else Environment.DIRECTORY_DOWNLOADS
                ), "Samosval"
            )
            if (!dir.exists() && !dir.mkdirs()) return errorJson("io", "не удалось создать папку")
            val out = File(dir, safe)
            FileOutputStream(out).use { it.write(bytes); it.flush() }
            if (out.length() != bytes.size.toLong()) {
                runCatching { out.delete() }
                return errorJson("no-space", "файл записан не полностью")
            }
            JSONObject()
                .put("ok", true).put("uri", out.toURI().toString())
                .put("name", safe).put("bytes", bytes.size).toString()
        } catch (e: SecurityException) {
            errorJson("denied", e.message ?: "нет разрешения на запись")
        } catch (e: Exception) {
            errorJson("io", e.message ?: e.javaClass.simpleName)
        }
    }

    /** Право WRITE_EXTERNAL_STORAGE нужно только на Android 8–9. */
    private fun hasLegacyStoragePermission(): Boolean =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ||
            ctx.checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE) ==
            android.content.pm.PackageManager.PERMISSION_GRANTED

    /** Поделиться сохранённым файлом (Telegram, WhatsApp и т. п.). */
    @JavascriptInterface
    fun shareFile(name: String, base64: String, mime: String): String {
        val saved = saveFile(name, base64, mime)
        val uri = runCatching { JSONObject(saved).optString("uri") }.getOrDefault("")
        if (uri.isEmpty()) return saved
        return runCatching {
            val intent = android.content.Intent(android.content.Intent.ACTION_SEND).apply {
                type = mime
                putExtra(android.content.Intent.EXTRA_STREAM, android.net.Uri.parse(uri))
                addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val chooser = android.content.Intent.createChooser(intent, "Поделиться")
                .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
            ctx.startActivity(chooser)
            saved
        }.getOrElse { errorJson("io", "не удалось открыть «Поделиться»: " + (it.message ?: it.javaClass.simpleName)) }
    }

    /** Heartbeat страницы; обработчик обязательно сверяет актуальный экземпляр WebView на UI-потоке. */
    @JavascriptInterface
    fun heartbeat() {
        (ctx as? Activity)?.runOnUiThread {
            if (web === (ctx as? MainActivity)?.currentWebView()) {
                (ctx as? MainActivity)?.onPageHeartbeat(web)
            }
        }
    }

    /** Сведения об оболочке и комплекте — для экрана настроек. */
    @JavascriptInterface
    fun info(): String {
        val (version, build) = BundleManager.currentVersion(ctx)
        val out = JSONObject()
            .put("shell", true)
            .put("appVersion", BuildConfig.VERSION_NAME)
            .put("appCode", BuildConfig.VERSION_CODE)
            .put("bundleVersion", version)
            .put("bundleBuild", build)
            .put("notifications", Prefs.notificationsEnabled(ctx))
            .put("android", Build.VERSION.RELEASE)
            // Сборка из Google Play: обновление самой оболочки приносит магазин,
            // поэтому страница не показывает кнопку «Обновить приложение».
            .put("play", BuildConfig.PLAY_BUILD)
        // Полное состояние проверки обновления оболочки: установлено, последняя
        // версия на сервере, что скачано, ошибка. Страница показывает его в
        // разделе «Приложение» без догадок.
        val apk = ApkUpdater.snapshot(ctx)
        out.put("apk", apk)
        // Совместимость: окно о новой версии читает apkUpdate.
        apk.optJSONObject("ready")?.let { out.put("apkUpdate", it) }
        return out.toString()
    }

    /** Состояние обновления оболочки — для раздела «Приложение». */
    @JavascriptInterface
    fun appUpdateStatus(): String = ApkUpdater.snapshot(ctx).toString()

    /** Проверить обновление комплекта прямо сейчас. */
    @JavascriptInterface
    fun checkUpdates() {
        UpdateScheduler.runNow(ctx)
    }

    /**
     * Проверить обновление оболочки (APK). Загрузка идёт в своём потоке: на
     * потоке моста страница не получила бы info(), пока качаются мегабайты.
     * Сразу возвращаем то, что уже скачано; остальное страница дочитает из info().
     */
    @JavascriptInterface
    fun checkAppUpdate(): String {
        if (!BuildConfig.PLAY_BUILD) {
            ApkUpdater.beginCheck(ctx)
            Thread {
                runCatching { ApkUpdater.checkAndOffer(ctx) }
            }.apply { isDaemon = true }.start()
        }
        return ApkUpdater.snapshot(ctx).toString()
    }

    /** Установить уже скачанное обновление оболочки — одно нажатие. */
    @JavascriptInterface
    fun installAppUpdate(): String = ApkUpdater.install(ctx).toString()

    @JavascriptInterface
    fun setNotificationsEnabled(value: Boolean) {
        Prefs.setNotificationsEnabled(ctx, value)
        if (value) NotifyService.start(ctx) else NotifyService.stop(ctx)
    }

    /**
     * Страница отдаёт оболочке сеанс — из него служба уведомлений берёт токен.
     * Токены не покидают телефон и не пишутся в журналы.
     */
    @JavascriptInterface
    fun setSession(json: String) {
        runCatching { ShellSession.save(ctx, JSONObject(json)) }
        if (Prefs.notificationsEnabled(ctx)) NotifyService.start(ctx)
    }

    /**
     * Страница забирает сеанс, который служба уведомлений продлила в фоне.
     * Без этого два продления одной пары отзывают друг друга, и после возврата
     * из фона страница остаётся с мёртвым токеном (жалоба №85, 06.12.2026).
     */
    @JavascriptInterface
    fun getSession(): String {
        if (!ShellSession.hasSession(ctx)) return "{}"
        return JSONObject()
            .put("accessToken", ShellSession.access(ctx))
            .put("refreshToken", ShellSession.refresh(ctx))
            .put("expiresAt", ShellSession.expiresAt(ctx))
            .put("uid", ShellSession.uid(ctx))
            .put("name", ShellSession.name(ctx))
            .put("admin", ShellSession.isAdmin(ctx))
            .toString()
    }

    @JavascriptInterface
    fun clearSession() {
        ShellSession.clear(ctx)
    }

    @JavascriptInterface
    fun openInBrowser(url: String) {
        runCatching {
            (ctx as? Activity)?.startActivity(
                android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(url))
            )
        }
    }

    private fun errorJson(code: String, message: String) =
        JSONObject().put("ok", false).put("code", code).put("error", message).toString()
}
