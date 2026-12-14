package pro.iluxa.samosvaltest

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.View
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.RenderProcessGoneDetail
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
    private var webGeneration = 0
    private lateinit var root: FrameLayout
    private lateinit var manualRetry: TextView
    private val generations = java.util.WeakHashMap<WebView, Int>()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val recoveryPolicy = WebViewRecoveryPolicy()
    private val backPolicy = BackPolicy()
    private var pageLoaded = false
    private var activityResumed = false
    private var lastHeartbeatMillis: Long? = null
    private var lastAutomaticRecoveryMillis: Long? = null
    private val watchdog = object : Runnable {
        override fun run() {
            if (!activityResumed || !pageLoaded) return
            when (recoveryPolicy.evaluate(
                SystemClock.elapsedRealtime(), pageLoaded, activityResumed,
                lastHeartbeatMillis, lastAutomaticRecoveryMillis
            )) {
                WebViewRecoveryPolicy.Decision.WAIT -> Unit
                WebViewRecoveryPolicy.Decision.RELOAD -> {
                    lastAutomaticRecoveryMillis = SystemClock.elapsedRealtime()
                    lastHeartbeatMillis = null
                    pageLoaded = false
                    backPolicy.onLoadStarted()
                    splash.visibility = View.VISIBLE
                    splashText.text = "Перезапускаем приложение…"
                    web.loadUrl(Config.BASE + Config.START_PATH)
                }
                WebViewRecoveryPolicy.Decision.SHOW_RECOVERY -> {
                    pageLoaded = false
                    splash.visibility = View.VISIBLE
                    splashText.text = "Приложение не отвечает. Перезапустите его вручную."
                }
            }
            if (activityResumed && pageLoaded) mainHandler.postDelayed(this, WATCHDOG_INTERVAL_MILLIS)
        }
    }

    private fun configureWebView(view: WebView) {
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, true)
        view.settings.apply {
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
        view.setBackgroundColor(0xFF0F172A.toInt())
        view.addJavascriptInterface(ShellBridge(this, view), "SamosvalShell")
    }

    private fun generationOf(view: WebView): Int = generations[view] ?: -1

    private fun createWebView(): WebView {
        val view = WebView(this)
        webGeneration += 1
        backPolicy.onWebViewCreated()
        generations[view] = webGeneration
        configureWebView(view)
        bindWebView(view)
        return view
    }

    private fun bindWebView(view: WebView) {
        val generation = webGeneration
        view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                assetLoader.shouldInterceptRequest(request.url)

            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                if (view !== web || generation != webGeneration) return
                backPolicy.onLoadStarted()
            }

            override fun onPageFinished(view: WebView, url: String?) {
                if (view !== web || generation != webGeneration) return
                pageLoaded = true
                // Признак жизни здесь НЕ подставляем: его даёт только сама
                // страница. Комплект, собранный до появления heartbeat (или
                // страница без скриптов), иначе считался бы зависшим через
                // 30 секунд, хотя с ним всё в порядке. Пока страница ни разу не
                // отозвалась, сторожевой таймер молчит; настоящий обрыв ловит
                // onRenderProcessGone.
                lastHeartbeatMillis = null
                splash.visibility = View.GONE
                manualRetry.visibility = View.GONE
                handleRoute(intent)
                scheduleWatchdog()
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (view !== web || generation != webGeneration) return true
                recoverRenderer(view)
                return true
            }
        }
        view.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(msg: ConsoleMessage): Boolean {
                android.util.Log.d("WebConsole", "${msg.message()} @${msg.lineNumber()}")
                return true
            }

            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback
                val chooser = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
                return try {
                    startActivityForResult(Intent.createChooser(chooser, "Выбрать файл"), REQ_FILE)
                    true
                } catch (e: ActivityNotFoundException) {
                    filePathCallback = null
                    false
                }
            }

            override fun onProgressChanged(view: WebView, newProgress: Int) {
                if (view !== web || generation != webGeneration) return
                progress.progress = newProgress
                if (newProgress > 20) splashText.text = "Открываем приложение…"
            }
        }
        view.setDownloadListener { url, _, _, _, _ ->
            if (view === web && generation == webGeneration && url.startsWith("http")) {
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
            }
        }
    }

    private fun recoverRenderer(dead: WebView) {
        mainHandler.removeCallbacks(watchdog)
        pageLoaded = false
        lastHeartbeatMillis = null
        filePathCallback?.onReceiveValue(null)
        filePathCallback = null
        val decision = recoveryPolicy.evaluateRendererCrash(
            SystemClock.elapsedRealtime(), lastAutomaticRecoveryMillis
        )
        val parent = dead.parent as? android.view.ViewGroup
        parent?.removeView(dead)
        runCatching { dead.stopLoading() }
        runCatching { dead.removeJavascriptInterface("SamosvalShell") }
        runCatching { dead.destroy() }
        generations[dead] = -1
        // Никогда не оставляем web указывающим на уничтоженный экземпляр:
        // даже экран ручного восстановления получает свой пустой WebView,
        // иначе onResume/onPause и мост трогают мёртвый объект.
        val replacement = createWebView()
        web = replacement
        root.addView(replacement, 0, FrameLayout.LayoutParams(-1, -1))
        splash.visibility = View.VISIBLE
        if (decision == WebViewRecoveryPolicy.Decision.SHOW_RECOVERY) {
            showManualRecovery("Приложение остановилось. Нажмите, чтобы запустить его снова.")
            return
        }
        lastAutomaticRecoveryMillis = SystemClock.elapsedRealtime()
        splashText.text = "Восстанавливаем приложение…"
        replacement.loadUrl(Config.BASE + Config.START_PATH)
    }

    private fun showManualRecovery(message: String) {
        splash.visibility = View.VISIBLE
        splashText.text = message
        manualRetry.visibility = View.VISIBLE
    }

    private fun recoverManually() {
        // Ручной повтор не запускает циклический таймер: watchdog снимается,
        // состояние загрузки сбрасывается, и только потом создаётся новый экран.
        mainHandler.removeCallbacks(watchdog)
        pageLoaded = false
        lastHeartbeatMillis = null
        filePathCallback?.onReceiveValue(null)
        filePathCallback = null
        manualRetry.visibility = View.GONE
        splash.visibility = View.VISIBLE
        splashText.text = "Запускаем приложение…"
        val previous = web
        val parent = previous.parent as? android.view.ViewGroup
        parent?.removeView(previous)
        runCatching { previous.destroy() }
        generations[previous] = -1
        val replacement = createWebView()
        web = replacement
        root.addView(replacement, 0, FrameLayout.LayoutParams(-1, -1))
        replacement.loadUrl(Config.BASE + Config.START_PATH)
    }

    private val assetLoader by lazy {
        WebViewAssetLoader.Builder()
            .setDomain(Config.HOST)
            .addPathHandler("/", BundlePathHandler())
            .build()
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Отладка WebView — только в debug-сборке: нужна, чтобы проверять
        // восстановление после падения renderer через Chrome DevTools Protocol
        // (Page.crash). В тестовой и рабочей сборке отладка выключена.
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)

        root = FrameLayout(this)
        web = WebView(this)
        webGeneration += 1
        generations[web] = webGeneration
        // Стартовый экземпляр обязан пройти ту же настройку, что и созданные
        // при восстановлении: иначе у него нет JavaScript и моста SamosvalShell,
        // страница показывает только статическую разметку, heartbeat не приходит
        // и сторожевой таймер ложно объявляет зависание.
        configureWebView(web)
        root.addView(web, FrameLayout.LayoutParams(-1, -1))

        splash = layoutInflater.inflate(R.layout.splash, root, false)
        splashText = splash.findViewById(R.id.splash_text)
        progress = splash.findViewById(R.id.splash_progress)
        root.addView(splash)
        manualRetry = TextView(this).apply {
            text = "Повторить запуск"
            visibility = View.GONE
            setPadding(32, 20, 32, 20)
            setOnClickListener { recoverManually() }
        }
        root.addView(manualRetry, FrameLayout.LayoutParams(-1, -2, android.view.Gravity.BOTTOM))
        setContentView(root)

        bindWebView(web)

        // Комплект из APK распаковывается при первом запуске — это быстро,
        // но показываем заглушку, чтобы не было чёрного экрана.
        splashText.text = "Готовим приложение…"
        val startupWebView = web
        web.post {
            BundleManager.currentBuild(this)
            if (web === startupWebView && generationOf(startupWebView) == webGeneration) {
                startupWebView.loadUrl(Config.BASE + Config.START_PATH)
            }
        }

        UpdateScheduler.schedule(this)
        requestNotificationPermission()
        requestStoragePermission()
        maybeStartNotifications()
    }

    internal fun currentWebView(): WebView = web

    internal fun onPageHeartbeat(source: WebView) {
        if (source !== web || !pageLoaded) return
        lastHeartbeatMillis = SystemClock.elapsedRealtime()
    }

    private fun scheduleWatchdog() {
        mainHandler.removeCallbacks(watchdog)
        if (activityResumed && pageLoaded) mainHandler.postDelayed(watchdog, WATCHDOG_INTERVAL_MILLIS)
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return
        if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) ==
            android.content.pm.PackageManager.PERMISSION_GRANTED
        ) return
        requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIFY)
    }

    /**
     * Android 8–9 (API 26–28): запись отчётов в общую папку требует
     * WRITE_EXTERNAL_STORAGE. На Android 10+ это право не нужно (MediaStore),
     * поэтому просим только там и только один раз — если ещё не выдано.
     * Без запроса право не выдаётся само, и сохранение PNG/CSV падало всегда.
     */
    private fun requestStoragePermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) return
        if (checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE) ==
            android.content.pm.PackageManager.PERMISSION_GRANTED
        ) return
        requestPermissions(arrayOf(android.Manifest.permission.WRITE_EXTERNAL_STORAGE), REQ_STORAGE)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        backPolicy.onNewIntent()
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
        val request = backPolicy.press() ?: return
        val target = web
        val generation = webGeneration
        val script = "(function(){try{return !!(window.__wtCloseTopLayer&&window.__wtCloseTopLayer())}catch(e){return false}})()"
        runCatching {
            target.evaluateJavascript(script) { raw ->
                if (target !== web || generationOf(target) != generation || generation != webGeneration) {
                    return@evaluateJavascript
                }
                when (backPolicy.resolve(request, BackPolicy.parse(raw), target.canGoBack())) {
                    BackPolicy.Decision.CLOSE_LAYER -> Unit
                    BackPolicy.Decision.GO_BACK -> runCatching { target.goBack() }
                    BackPolicy.Decision.FINISH -> legacyExit()
                    null -> Unit
                }
            }
        }.onFailure {
            when (backPolicy.resolve(request, BackPolicy.Answer.UNAVAILABLE, target.canGoBack())) {
                BackPolicy.Decision.GO_BACK -> runCatching { target.goBack() }
                BackPolicy.Decision.FINISH -> legacyExit()
                else -> Unit
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun legacyExit() {
        super.onBackPressed()
    }

    override fun onResume() {
        super.onResume()
        activityResumed = true
        backPolicy.onResume()
        web.onResume()
        scheduleWatchdog()
        web.evaluateJavascript("window.SamosvalShell&&window.dispatchEvent(new Event('samosval-shell-resume'))", null)
    }

    override fun onPause() {
        activityResumed = false
        backPolicy.onPause()
        mainHandler.removeCallbacks(watchdog)
        web.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(watchdog)
        backPolicy.onDestroy()
        filePathCallback?.onReceiveValue(null)
        filePathCallback = null
        super.onDestroy()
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
        private const val REQ_STORAGE = 4713
        private const val WATCHDOG_INTERVAL_MILLIS = 10_000L
    }
}
