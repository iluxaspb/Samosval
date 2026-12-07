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

    /** Сохранить файл (PNG листка, CSV) в общую память телефона. */
    @JavascriptInterface
    fun saveFile(name: String, base64: String, mime: String): String {
        return try {
            val bytes = Base64.decode(base64, Base64.DEFAULT)
            val safe = name.replace(Regex("[^\\p{L}\\p{N}._ -]"), "_").ifBlank { "samosval.bin" }
            val uri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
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
                val target = resolver.insert(collection, values)
                    ?: return errorJson("не удалось создать файл")
                resolver.openOutputStream(target)?.use { it.write(bytes) }
                target.toString()
            } else {
                val dir = File(
                    Environment.getExternalStoragePublicDirectory(
                        if (mime.startsWith("image/")) Environment.DIRECTORY_PICTURES
                        else Environment.DIRECTORY_DOWNLOADS
                    ), "Samosval"
                ).apply { mkdirs() }
                val out = File(dir, safe)
                FileOutputStream(out).use { it.write(bytes) }
                out.toURI().toString()
            }
            JSONObject().put("ok", true).put("uri", uri).put("name", safe).toString()
        } catch (e: Exception) {
            errorJson(e.message ?: e.javaClass.simpleName)
        }
    }

    /** Поделиться сохранённым файлом (Telegram, WhatsApp и т. п.). */
    @JavascriptInterface
    fun shareFile(name: String, base64: String, mime: String) {
        val saved = saveFile(name, base64, mime)
        runCatching {
            val uri = JSONObject(saved).optString("uri")
            if (uri.isEmpty()) return
            val intent = android.content.Intent(android.content.Intent.ACTION_SEND).apply {
                type = mime
                putExtra(android.content.Intent.EXTRA_STREAM, android.net.Uri.parse(uri))
                addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val chooser = android.content.Intent.createChooser(intent, "Поделиться")
                .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
            ctx.startActivity(chooser)
        }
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

    private fun errorJson(message: String) = JSONObject().put("ok", false).put("error", message).toString()
}
