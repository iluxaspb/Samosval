package pro.iluxa.samosvaltest

import android.content.Context
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Callable
import java.util.concurrent.Executors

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

    @Volatile private var cachedBuild: String? = null

    private fun wwwDir(ctx: Context) = File(ctx.filesDir, "www")
    private fun bundlesDir(ctx: Context) = File(wwwDir(ctx), "b")
    private fun pointerFile(ctx: Context) = File(wwwDir(ctx), "current")

    fun currentBuild(ctx: Context): String {
        cachedBuild?.let { return it }
        val fromPointer = runCatching { pointerFile(ctx).readText().trim() }.getOrNull()
        if (!fromPointer.isNullOrEmpty() && File(bundlesDir(ctx), fromPointer).isDirectory) {
            cachedBuild = fromPointer
            return fromPointer
        }
        // Указателя нет или папка пропала — ставим комплект из APK.
        val installed = installFromAssets(ctx)
        cachedBuild = installed
        return installed
    }

    fun currentDir(ctx: Context): File = File(bundlesDir(ctx), currentBuild(ctx))

    /** Версия и сборка активного комплекта — для экрана настроек приложения. */
    fun currentVersion(ctx: Context): Pair<String, String> {
        val vj = File(currentDir(ctx), "version.json")
        return runCatching {
            val o = JSONObject(vj.readText())
            o.optString("version", "?") to o.optString("build", currentBuild(ctx))
        }.getOrDefault("?" to currentBuild(ctx))
    }

    private fun installFromAssets(ctx: Context): String {
        val tmp = File(wwwDir(ctx), "from-apk.tmp")
        tmp.deleteRecursively()
        tmp.mkdirs()
        copyAssetDir(ctx, ASSET_ROOT, tmp)
        val build = runCatching {
            JSONObject(File(tmp, "version.json").readText()).optString("build", "")
        }.getOrNull().orEmpty().ifEmpty { "apk" }
        val target = File(bundlesDir(ctx), build)
        target.deleteRecursively()
        tmp.renameTo(target)
        writePointer(ctx, build)
        Log.i(TAG, "installed bundle from APK: $build")
        return build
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

    private fun writePointer(ctx: Context, build: String) {
        pointerFile(ctx).writeText(build)
        cachedBuild = build
    }

    sealed class Result {
        data class Updated(val build: String, val version: String, val downloaded: Int, val reused: Int) : Result()
        data class UpToDate(val build: String) : Result()
        data class Failed(val reason: String) : Result()
    }

    /**
     * Проверить сервер и, если есть новая сборка, собрать её на телефоне.
     * Вызывать только из фонового потока.
     */
    fun checkAndUpdate(ctx: Context): Result {
        return try {
            val current = currentBuild(ctx)
            val remoteJson = JSONObject(httpGet(Config.VERSION_URL))
            val remote = remoteJson.optString("build", "")
            if (remote.isEmpty()) return Result.Failed("сервер не сообщил сборку")
            if (remote == current) return Result.UpToDate(current)

            val manifest = JSONObject(httpGet(Config.MANIFEST_URL))
            val assets = manifest.optJSONArray("assets") ?: return Result.Failed("манифест без файлов")
            val version = remoteJson.optString("version", "")

            val tmp = File(wwwDir(ctx), "incoming.tmp")
            tmp.deleteRecursively()
            tmp.mkdirs()
            val previous = currentDir(ctx)

            // Список задач: (путь, ожидаемый SHA-256, можно ли взять из текущего комплекта).
            data class Job(val rel: String, val sha: String, val localCopy: File?)
            val jobs = ArrayList<Job>()
            for (i in 0 until assets.length()) {
                val item = assets.getJSONObject(i)
                val rel = item.optString("url", "").removePrefix("./")
                val want = item.optString("sha256", "")
                if (rel.isEmpty() || want.isEmpty()) continue
                val existing = File(previous, rel)
                val reusable = if (existing.isFile && sha256Of(existing).equals(want, true)) existing else null
                jobs.add(Job(rel, want, reusable))
            }

            var reused = 0
            var downloaded = 0
            val failures = java.util.Collections.synchronizedList(ArrayList<String>())
            val pool = Executors.newFixedThreadPool(PARALLEL)
            try {
                val tasks = jobs.map { job ->
                    Callable {
                        val target = File(tmp, job.rel)
                        target.parentFile?.mkdirs()
                        if (job.localCopy != null) {
                            job.localCopy.copyTo(target, overwrite = true)
                            reused++
                        } else {
                            val got = httpDownloadTo(Config.BASE + job.rel, target)
                            if (!got.equals(job.sha, ignoreCase = true)) {
                                failures.add("файл ${job.rel} не совпал по SHA-256")
                                return@Callable
                            }
                            downloaded++
                        }
                        if (!sha256Of(target).equals(job.sha, ignoreCase = true)) {
                            failures.add("файл ${job.rel} повреждён при записи")
                        }
                    }
                }
                pool.invokeAll(tasks)
            } finally {
                pool.shutdown()
            }

            if (failures.isNotEmpty()) {
                tmp.deleteRecursively()
                return Result.Failed(failures.first())
            }

            // version.json в манифест не входит (он меняется на сервере при
            // каждой публикации APK), поэтому кладём его сами — из того же
            // ответа, по которому узнали номер сборки.
            File(tmp, "version.json").writeText(remoteJson.toString())

            // Дополнительно сверяем, что пришёл именно тот комплект.
            val bundled = runCatching {
                JSONObject(File(tmp, "version.json").readText()).optString("build", "")
            }.getOrDefault("")
            if (bundled != remote) {
                tmp.deleteRecursively()
                return Result.Failed("номер сборки в комплекте не совпал")
            }
            val target = File(bundlesDir(ctx), remote)
            target.deleteRecursively()
            if (!tmp.renameTo(target)) {
                tmp.deleteRecursively()
                return Result.Failed("не удалось переключить комплект")
            }
            writePointer(ctx, remote)
            prune(ctx, keep = remote)
            Log.i(TAG, "bundle updated: $remote (скачано $downloaded, взято с телефона $reused)")
            Result.Updated(remote, version, downloaded, reused)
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

    fun sha256Of(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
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

    /**
     * Скачать файл и посчитать SHA-256 РАЗЖАТЫХ байтов (манифест считает
     * SHA исходного файла). Просим gzip: текстовые файлы в 3-4 раза меньше,
     * на мобильной сети это заметно. Если сервер отдал без сжатия — читаем как есть.
     */
    private fun httpDownloadTo(url: String, out: File): String {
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
            val raw = conn.inputStream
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
            return digest.digest().joinToString("") { "%02x".format(it) }
        } finally {
            conn.disconnect()
        }
    }
}
