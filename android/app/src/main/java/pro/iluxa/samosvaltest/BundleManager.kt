package pro.iluxa.samosvaltest

import android.content.Context
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * Комплект приложения: копия сборки сайта, лежащая на телефоне.
 *
 * Два источника:
 *  1) assets/www — комплект, вшитый в APK (работает офлайн с первого запуска);
 *  2) сервер — обновления по воздуху (version.json + build-manifest.json).
 *
 * Раскладка на диске:
 *   filesDir/www/b/<build>/   — комплекты, каждый проверен по SHA-256;
 *   filesDir/www/current      — текстовый файл с именем активного комплекта.
 *
 * Переключение версии атомарное: сначала весь новый комплект собран и проверен,
 * и только потом меняется указатель. Битое обновление не может испортить
 * рабочую версию.
 *
 * Важное для скорости: файлы, которые не изменились, НЕ скачиваются — они
 * копируются из текущего комплекта с проверкой SHA-256. Обычно в новой сборке
 * меняется десяток файлов из 160, значит обновление занимает секунды.
 */
object BundleManager {
    private const val TAG = "BundleManager"
    private const val ASSET_ROOT = "www"
    private const val PARALLEL = 4

    private val activeCache = BundlePlan.ActiveCache()

    private fun wwwDir(ctx: Context) = File(ctx.filesDir, "www")
    private fun bundlesDir(ctx: Context) = File(wwwDir(ctx), "b")
    private fun pointerFile(ctx: Context) = File(wwwDir(ctx), "current")

    fun currentBuild(ctx: Context): String {
        activeCache.build?.let { return it }
        val fromPointer = runCatching { pointerFile(ctx).readText().trim() }.getOrNull()
        val active = BundlePlan.resolveActive(
            pointer = fromPointer,
            trust = { BundlePlan.trust(File(bundlesDir(ctx), it), it, listOf(Config.START_PATH)) },
            cache = activeCache,
            // Указателя нет или папка пропала — ставим комплект из APK.
            install = { installFromAssets(ctx) }
        )
        return when (active) {
            is BundlePlan.Active.Ready -> active.build
            // Ни прежнего, ни нового комплекта нет: активным ничего не
            // объявляем и не запоминаем — иначе отказ выглядел бы установкой.
            BundlePlan.Active.None -> ""
        }
    }

    fun currentDir(ctx: Context): File {
        val build = currentBuild(ctx)
        // Комплект не установлен (например, не удалось распаковать из APK):
        // каталога нет, запрос уйдёт в сеть, но активным ничего не объявлено.
        if (build.isEmpty()) return File(wwwDir(ctx), "no-bundle")
        return File(bundlesDir(ctx), build)
    }

    /** Версия и сборка активного комплекта — для экрана настроек приложения. */
    fun currentVersion(ctx: Context): Pair<String, String> {
        val vj = File(currentDir(ctx), "version.json")
        return runCatching {
            val o = JSONObject(vj.readText())
            o.optString("version", "?") to o.optString("build", currentBuild(ctx))
        }.getOrDefault("?" to currentBuild(ctx))
    }

    private fun installFromAssets(ctx: Context): BundlePlan.Install {
        val tmp = File(wwwDir(ctx), "from-apk.tmp")
        tmp.deleteRecursively()
        tmp.mkdirs()
        copyAssetDir(ctx, ASSET_ROOT, tmp)
        val build = runCatching {
            JSONObject(File(tmp, "version.json").readText()).optString("build", "")
        }.getOrNull().orEmpty().ifEmpty { "apk" }
        // Комплект из APK тоже не объявляем активным, пока он не собран целиком:
        // без входа приложения он даёт пустой экран офлайн.
        val problems = BundlePlan.verify(tmp, emptyList(), required = listOf(Config.START_PATH))
        if (problems.isNotEmpty()) {
            tmp.deleteRecursively()
            Log.w(TAG, "bundle from APK is incomplete: ${problems.first()}")
            return BundlePlan.Install.Failed(problems.first())
        }
        val target = File(bundlesDir(ctx), build)
        val error = BundlePlan.commit(tmp, target, pointerFile(ctx), build)
        if (error != null) {
            Log.w(TAG, "bundle from APK not activated: $error")
            return BundlePlan.Install.Failed(error)
        }
        Log.i(TAG, "installed bundle from APK: $build")
        return BundlePlan.Install.Installed(build)
    }

    private fun copyAssetDir(ctx: Context, assetPath: String, outDir: File) {
        val children = ctx.assets.list(assetPath).orEmpty()
        if (children.isEmpty()) {
            // Файл, а не каталог.
            ctx.assets.open(assetPath).use { input ->
                val out = File(outDir, File(assetPath).name)
                out.parentFile?.mkdirs()
                FileOutputStream(out).use { input.copyTo(it) }
            }
            return
        }
        for (name in children) {
            val childAsset = "$assetPath/$name"
            val grand = ctx.assets.list(childAsset).orEmpty()
            if (grand.isEmpty()) {
                val out = File(outDir, name)
                out.parentFile?.mkdirs()
                ctx.assets.open(childAsset).use { input -> FileOutputStream(out).use { input.copyTo(it) } }
            } else {
                val dir = File(outDir, name)
                dir.mkdirs()
                copyAssetDir(ctx, childAsset, dir)
            }
        }
    }

    sealed class Result {
        data class Updated(
            val build: String,
            val version: String,
            /** Байты тела HTTP-ответов (при gzip — сжатые; без HTTP-заголовков и TLS). */
            val downloadedBytes: Long,
            /** Проверенные разжатые байты, взятые с телефона. */
            val reusedBytes: Long
        ) : Result()

        data class UpToDate(val build: String) : Result()
        data class Failed(val reason: String) : Result()
    }

    /**
     * Каталоги-кандидаты для повторного использования файлов по SHA-256:
     * активный комплект первым, дальше сохранённые доверенные. Порядок
     * постоянный (по имени), поэтому выбор кандидата детерминирован.
     */
    private fun reuseRoots(ctx: Context, active: String): List<File> {
        val dirs = bundlesDir(ctx).listFiles()
            ?.filter { it.isDirectory }
            ?.sortedBy { it.name }
            .orEmpty()
        val activeDir = dirs.firstOrNull { it.name == active }
        val others = dirs.filter {
            it.name != active && BundlePlan.trust(it, it.name, listOf(Config.START_PATH)) is BundlePlan.Trust.Trusted
        }
        return listOfNotNull(activeDir) + others
    }

    /**
     * Проверить сервер и, если есть новая сборка, собрать её на телефоне.
     * Вызывать только из фонового потока.
     *
     * Одновременные проверки (periodic + «проверить сейчас») выстроены в
     * очередь: у них общий `incoming.tmp`, иначе один прогон удалял каталог
     * другого.
     */
    @Synchronized
    fun checkAndUpdate(ctx: Context): Result {
        return try {
            val current = currentBuild(ctx)
            val remoteJson = JSONObject(httpGet(Config.VERSION_URL))
            val remote = remoteJson.optString("build", "")
            if (remote.isEmpty()) return Result.Failed("сервер не сообщил сборку")
            val currentDirNow = File(bundlesDir(ctx), current)
            val currentTrust = if (current.isEmpty()) {
                BundlePlan.Trust.Untrusted(current, "нет активного комплекта")
            } else {
                BundlePlan.trust(currentDirNow, current, listOf(Config.START_PATH))
            }
            // Быстрый путь: комплект собран этой версией и номер совпал —
            // манифест не нужен. Комплект без маркера (установлен до его
            // появления) так не принимаем: его содержимое надо сверить.
            if (remote == current && currentTrust is BundlePlan.Trust.Trusted && currentTrust.marked) {
                return Result.UpToDate(current)
            }

            val manifest = JSONObject(httpGet(Config.MANIFEST_URL))
            val assetsJson = manifest.optJSONArray("assets") ?: return Result.Failed("манифест без файлов")
            val manifestBuild = manifest.optString("version")
            BundlePlan.buildMismatch(remote, manifestBuild)?.let { return Result.Failed(it) }
            val version = remoteJson.optString("version", "")

            val assets = ArrayList<BundlePlan.Asset>(assetsJson.length())
            for (i in 0 until assetsJson.length()) {
                val item = assetsJson.getJSONObject(i)
                assets.add(BundlePlan.Asset(item.optString("url", ""), item.optString("sha256", "")))
            }

            // Старый комплект той же сборки без маркера: сверяем его на диске
            // с манифестом (все пути, SHA и обязательный вход) и ничего не
            // скачиваем. Полный — принимаем и помечаем; неполный — пересоберём,
            // прежний указатель до новой проверенной сборки не меняется.
            val decision = BundlePlan.currentDecision(remote, current, currentTrust) { _ ->
                val problems = ArrayList<String>()
                BundlePlan.buildMismatch(remote, manifestBuild)?.let { problems.add(it) }
                problems.addAll(BundlePlan.verify(currentDirNow, assets, listOf(Config.START_PATH)))
                problems
            }
            when (decision) {
                is BundlePlan.Current.UpToDate -> return Result.UpToDate(current)
                is BundlePlan.Current.Adopted -> {
                    if (BundlePlan.mark(currentDirNow, current)) {
                        Log.i(TAG, "bundle adopted: $current")
                        return Result.UpToDate(current)
                    }
                    // Не удалось пометить — не страшно: сверка повторится.
                    return Result.UpToDate(current)
                }
                is BundlePlan.Current.Rebuild -> Log.i(TAG, "bundle rebuild: ${decision.reason}")
            }

            val tmp = File(wwwDir(ctx), "incoming.tmp")
            tmp.deleteRecursively()
            tmp.mkdirs()
            val previous = currentDir(ctx)

            val bytes = BundlePlan.ByteCounter()
            val error = BundlePlan.apply(
                remoteBuild = remote,
                manifestBuild = manifestBuild,
                assets = assets,
                tmp = tmp,
                previous = previous,
                reuseRoots = reuseRoots(ctx, current),
                bytes = bytes,
                target = File(bundlesDir(ctx), remote),
                pointer = pointerFile(ctx),
                required = listOf(Config.START_PATH),
                parallel = PARALLEL,
                postWrite = { dir ->
                    // version.json в манифест не входит (он меняется на сервере
                    // при каждой публикации APK), поэтому кладём его сами — из
                    // того же ответа, по которому узнали номер сборки.
                    File(dir, "version.json").writeText(remoteJson.toString())
                    // Индекс строится из уже проверенного манифеста: ни один
                    // файл не перечитывается. Он только подсказка для поиска
                    // кандидатов — содержимое копии всё равно сверяется по SHA.
                    if (!BundlePlan.writeIndex(dir, assets)) {
                        Log.w(TAG, "bundle index not written: $remote")
                    }
                },
                cache = activeCache,
                fetch = { job, out ->
                    val got = httpDownloadTo(Config.BASE + job.path, out)
                    bytes.addNetwork(got.networkBytes)
                    if (!got.sha256.equals(job.sha256, ignoreCase = true)) {
                        error("файл ${job.path} не совпал по SHA-256")
                    }
                }
            )
            if (error != null) return Result.Failed(error)

            prune(ctx, keep = remote)
            Log.i(
                TAG,
                "bundle updated: $remote (тело HTTP-ответов ${bytes.downloadedBytes} Б, " +
                    "взято с телефона ${bytes.reusedBytes} Б)"
            )
            Log.d(
                TAG,
                "bundle bytes: тело HTTP-ответов ${bytes.downloadedBytes} Б, " +
                    "разжато ${bytes.receivedBytes} Б, с телефона ${bytes.reusedBytes} Б"
            )
            Result.Updated(remote, version, bytes.downloadedBytes, bytes.reusedBytes)
        } catch (e: Exception) {
            Log.w(TAG, "update failed", e)
            Result.Failed(e.message ?: e.javaClass.simpleName)
        }
    }

    private fun prune(ctx: Context, keep: String) {
        val dirs = bundlesDir(ctx).listFiles()?.filter { it.isDirectory } ?: return
        val ordered = dirs.sortedByDescending { it.lastModified() }
        var kept = 0
        for (d in ordered) {
            if (d.name == keep) { kept++; continue }
            if (kept < Config.KEEP_BUNDLES) { kept++ } else d.deleteRecursively()
        }
    }

    /** SHA-256 файла — тот же расчёт, что и в проверке комплекта. */
    fun sha256Of(file: File): String = BundlePlan.sha256(file)

    private fun httpGet(url: String): String {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 15_000
            readTimeout = 30_000
            requestMethod = "GET"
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

    /** Что дала загрузка: SHA-256 разжатого содержимого и размер тела HTTP-ответа. */
    private data class Download(val sha256: String, val networkBytes: Long)

    /**
     * Скачать файл и посчитать SHA-256 РАЗЖАТЫХ байтов (манифест считает
     * SHA исходного файла). Просим gzip: текстовые файлы в 3-4 раза меньше,
     * на мобильной сети это заметно. Если сервер отдал без сжатия — читаем как есть.
     *
     * Считаются прочитанные байты тела HTTP-ответа: при gzip это сжатое тело,
     * без HTTP-заголовков, TLS и сетевых протокольных накладных расходов.
     */
    private fun httpDownloadTo(url: String, out: File): Download {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 15_000
            readTimeout = 60_000
            requestMethod = "GET"
            // Кэш на телефоне не должен отдать старый файл: сверка идёт по
            // SHA-256, но лишняя загрузка из кэша только путает.
            useCaches = false
            setRequestProperty("Cache-Control", "no-cache")
            setRequestProperty("User-Agent", "SamosvalTest-APK")
            setRequestProperty("Accept-Encoding", "gzip")
        }
        try {
            if (conn.responseCode !in 200..299) error("HTTP ${conn.responseCode} для $url")
            val gzipped = conn.contentEncoding?.contains("gzip", ignoreCase = true) == true
            val digest = MessageDigest.getInstance("SHA-256")
            val raw = CountingStream(conn.inputStream)
            val input = if (gzipped) java.util.zip.GZIPInputStream(raw) else raw
            input.use { stream ->
                FileOutputStream(out).use { output ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = stream.read(buf)
                        if (n <= 0) break
                        digest.update(buf, 0, n)
                        output.write(buf, 0, n)
                    }
                }
            }
            return Download(
                sha256 = digest.digest().joinToString("") { "%02x".format(it) },
                networkBytes = raw.count
            )
        } finally {
            conn.disconnect()
        }
    }

    /**
     * Поток с подсчётом прочитанных байтов тела HTTP-ответа. Для gzip считается
     * сжатый размер тела, для несжатого ответа — размер файла. Заголовки и TLS не входят.
     */
    private class CountingStream(input: java.io.InputStream) : java.io.FilterInputStream(input) {
        var count: Long = 0L
            private set

        override fun read(): Int {
            val b = super.read()
            if (b >= 0) count += 1
            return b
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            val n = super.read(b, off, len)
            if (n > 0) count += n
            return n
        }
    }
}
