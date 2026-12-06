package pro.iluxa.samosvaltest

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File

class MainActivity : AppCompatActivity() {

    private lateinit var web: WebView
    private lateinit var splash: View
    private lateinit var splashText: TextView
    private lateinit var progress: ProgressBar
    private var filePathCallback: ValueCallback<Array<Uri>>? = null

    private val assetLoader by lazy {
        WebViewAssetLoader.Builder()
            .setDomain(Config.HOST)
            .addPathHandler("/", BundlePathHandler())
            .build()
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = FrameLayout(this)
        web = WebView(this)
        root.addView(web, FrameLayout.LayoutParams(-1, -1))

        splash = layoutInflater.inflate(R.layout.splash, root, false)
        splashText = splash.findViewById(R.id.splash_text)
        progress = splash.findViewById(R.id.splash_progress)
        root.addView(splash)
        setContentView(root)

        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true)

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            loadsImagesAutomatically = true
            useWideViewPort = true
            loadWithOverviewMode = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = userAgentString + " SamosvalAPK/${BuildConfig.VERSION_NAME}"
        }
        web.setBackgroundColor(0xFF0F172A.toInt())
        web.addJavascriptInterface(ShellBridge(this, web), "SamosvalShell")

        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? = assetLoader.shouldInterceptRequest(request.url)

            override fun onPageFinished(view: WebView, url: String?) {
                splash.visibility = View.GONE
                handleRoute(intent)
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams
            ): Boolean {
                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
                return try {
                    startActivityForResult(Intent.createChooser(intent, "Выбрать файл"), REQ_FILE)
                    true
                } catch (e: ActivityNotFoundException) {
                    filePathCallback = null
                    false
                }
            }

            override fun onConsoleMessage(msg: ConsoleMessage): Boolean {
                android.util.Log.d("WebConsole", "${msg.message()} @${msg.lineNumber()}")
                return true
            }

            override fun onProgressChanged(view: WebView, newProgress: Int) {
                progress.progress = newProgress
                if (newProgress > 20) splashText.text = "Открываем приложение…"
            }
        }

        web.setDownloadListener { url, _, _, _, _ ->
            // Файлы из приложения сохраняет мост SamosvalShell.saveFile.
            // Здесь — только обычные ссылки: отдаём системному браузеру.
            if (url.startsWith("http")) {
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
            }
        }

        // Комплект из APK распаковывается при первом запуске — это быстро,
        // но показываем заглушку, чтобы не было чёрного экрана.
        splashText.text = "Готовим приложение…"
        web.post {
            BundleManager.currentBuild(this)
            web.loadUrl(Config.BASE + Config.START_PATH)
        }

        UpdateScheduler.schedule(this)
        requestNotificationPermission()
        maybeStartNotifications()
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return
        if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) ==
            android.content.pm.PackageManager.PERMISSION_GRANTED
        ) return
        requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIFY)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleRoute(intent)
    }

    private fun handleRoute(intent: Intent?) {
        // Нажатие на уведомление обязано вести туда, о чём оно: чат — в чат,
        // жалобу — в её карточку (замечание владельца 06.12.2026). Прежние
        // имена window.openChatWindow / window.openBugReport в странице не
        // существовали, поэтому приложение просто открывалось на прежнем экране.
        when (intent?.getStringExtra("route")) {
            "chat" -> js("window.openChatWindow&&window.openChatWindow()")
            "bugs" -> {
                val reportId = intent.getStringExtra("reportId") ?: ""
                js("window.openBugReport&&window.openBugReport(" + JSONObject.quote(reportId) + ")")
            }
            // Уведомление «Доступна новая версия»: сразу системный экран
            // установки, если система это разрешает; иначе — раздел
            // «Приложение» и экран разрешения установки (решение 06.12.2026).
            "update" -> openAppUpdate()
            "line" -> js("window.switchTab&&window.switchTab('line')")
        }
        intent?.removeExtra("route")
        intent?.removeExtra("reportId")
    }

    private fun js(code: String) {
        runCatching { web.evaluateJavascript(code, null) }
    }

    /**
     * Переход к обновлению приложения (нажатие на уведомление «Доступна новая
     * версия»). Если файл скачан и установка разрешена — сразу системный экран
     * установки. Иначе открываем раздел «Приложение» и, когда нужно, экран
     * разрешения установки из этого источника.
     */
    private fun openAppUpdate() {
        val result = ApkUpdater.install(this)
        if (result.optJSONObject("ready") != null) return
        js("window.openAppUpdate&&window.openAppUpdate()")
        if (!ApkUpdater.canInstall(this)) {
            runCatching {
                startActivity(
                    Intent(
                        android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:$packageName")
                    )
                )
            }
        }
    }

    private fun maybeStartNotifications() {
        if (Prefs.notificationsEnabled(this)) NotifyService.start(this)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQ_FILE) {
            val cb = filePathCallback ?: return
            filePathCallback = null
            val uris: Array<Uri>? = when {
                data == null -> null
                data.clipData != null -> {
                    val clip = data.clipData!!
                    Array(clip.itemCount) { clip.getItemAt(it).uri }
                }
                else -> data.data?.let { arrayOf(it) }
            }
            cb.onReceiveValue(uris)
            return
        }
        super.onActivityResult(requestCode, resultCode, data)
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (web.canGoBack()) web.goBack() else super.onBackPressed()
    }

    override fun onResume() {
        super.onResume()
        web.onResume()
        web.evaluateJavascript("window.SamosvalShell&&window.dispatchEvent(new Event('samosval-shell-resume'))", null)
    }

    override fun onPause() {
        web.onPause()
        super.onPause()
    }

    /** Отдаёт файлы комплекта и подмешивает метку «это APK» в HTML. */
    private inner class BundlePathHandler : WebViewAssetLoader.PathHandler {
        override fun handle(path: String): WebResourceResponse? {
            val clean = path.trimStart('/').ifEmpty { Config.START_PATH }
            // Никаких выходов за пределы комплекта: «..» в пути отдаём сети,
            // а не файловой системе.
            if (clean.split('/').any { it == ".." }) return null
            val file = File(BundleManager.currentDir(this@MainActivity), clean)
            if (!file.isFile) return null // нет в комплекте — пусть идёт в сеть
            val mime = mimeOf(clean)
            return if (clean.endsWith(".html")) {
                val html = file.readText()
                val marked = if (html.contains("SAMOSVAL_SHELL")) html else html.replaceFirst(
                    "<head>",
                    "<head><script>window.SAMOSVAL_SHELL='apk';</script>"
                )
                WebResourceResponse(mime, "utf-8", ByteArrayInputStream(marked.toByteArray()))
            } else {
                WebResourceResponse(mime, null, file.inputStream())
            }
        }
    }

    private fun mimeOf(path: String): String = when (path.substringAfterLast('.', "").lowercase()) {
        "html" -> "text/html"
        "js", "mjs" -> "text/javascript"
        "css" -> "text/css"
        "json", "webmanifest" -> "application/json"
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "webp" -> "image/webp"
        "ttf" -> "font/ttf"
        "woff2" -> "font/woff2"
        "txt", "md" -> "text/plain"
        else -> "application/octet-stream"
    }

    companion object {
        private const val REQ_FILE = 4711
        private const val REQ_NOTIFY = 4712
    }
}
