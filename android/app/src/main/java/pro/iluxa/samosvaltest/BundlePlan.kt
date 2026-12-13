package pro.iluxa.samosvaltest

import java.io.File
import java.security.MessageDigest
import java.util.Collections
import java.util.concurrent.Callable
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors

/**
 * Решения по комплекту оболочки, вынесенные из [BundleManager]: что скачивать,
 * полон ли комплект, совпадает ли сборка и как безопасно переключить указатель.
 *
 * Здесь нет android.* — только файлы и потоки, поэтому правила проверяются
 * обычными JVM-тестами (BundlePlanTest) без телефона и без Robolectric.
 *
 * Правило пункта 7 плана: комплект объявляется активным только после того, как
 * все файлы скачаны, номер сборки сверен, а SHA-256 каждого файла и наличие
 * обязательного входа проверены. Любой отказ оставляет прежний указатель,
 * значит прежний комплект продолжает работать офлайн.
 */
object BundlePlan {
    /** Файл, без которого комплект бесполезен офлайн: вход приложения. */
    const val REQUIRED_ENTRY = "index-working-test.html"

    /** Признак собранного комплекта внутри его каталога. */
    fun markerName(build: String) = ".complete-$build"

    data class Asset(val path: String, val sha256: String)

    data class Job(val path: String, val sha256: String, val localCopy: File?)

    sealed class Plan {
        data class Ready(val jobs: List<Job>) : Plan()
        data class Rejected(val reason: String) : Plan()
    }

    /** Какой комплект считать активным. */
    sealed class Active {
        data class Ready(val build: String) : Active()
        object None : Active()
    }

    /** Итог первичной установки комплекта из APK. */
    sealed class Install {
        data class Installed(val build: String) : Install()
        data class Failed(val reason: String) : Install()
    }

    /** Можно ли доверять каталогу комплекта: собран полностью, а не остался недокачанным. */
    sealed class Trust {
        data class Trusted(val build: String, val marked: Boolean) : Trust()
        data class Untrusted(val build: String, val reason: String) : Trust()
    }

    /**
     * Доверять ли каталогу комплекта. `marked` — комплект собран этой версией
     * (есть `.complete-<build>` и полная проверка SHA была при commit).
     */
    fun trust(
        dir: File,
        build: String,
        required: List<String> = listOf(REQUIRED_ENTRY)
    ): Trust {
        if (!dir.isDirectory) return Trust.Untrusted(build, "каталога комплекта нет")
        // Отсутствие маркера — не приговор: комплекты, установленные до его
        // появления, обязаны продолжать работать офлайн. Битым считаем только
        // тот, у которого нет обязательного входа: с ним офлайн пустой экран.
        val missing = required.firstOrNull { !File(dir, it).isFile }
        if (missing != null) return Trust.Untrusted(build, "в комплекте нет обязательного файла $missing")
        return Trust.Trusted(build, File(dir, markerName(build)).isFile)
    }

    /** Что делать с уже активным комплектом, когда сервер сообщил сборку `remote`. */
    sealed class Current {
        /** Комплект доверенный и актуален — ничего не делать. */
        data class UpToDate(val build: String) : Current()
        /** Старый комплект без маркера, но содержимое совпало с манифестом: принят и помечен. */
        data class Adopted(val build: String) : Current()
        /** Комплект неполон или чужой — собрать заново. */
        data class Rebuild(val reason: String) : Current()
    }

    /**
     * Решение по активному комплекту.
     *
     * Комплекты, установленные до появления маркера (legacy), нельзя объявлять
     * битыми только за отсутствие маркера: их сверяют с манифестом того же
     * номера сборки. Совпало — принимаем и помечаем; не совпало — пересобираем.
     */
    fun currentDecision(
        remoteBuild: String,
        currentBuild: String,
        trust: Trust,
        verifyAgainstManifest: (String) -> List<String>
    ): Current {
        if (remoteBuild != currentBuild) return Current.Rebuild("на сервере сборка $remoteBuild, на телефоне $currentBuild")
        return when (trust) {
            is Trust.Untrusted -> Current.Rebuild(trust.reason)
            // Собран этой версией и проверен при commit — сверять нечего.
            is Trust.Trusted -> if (trust.marked) {
                Current.UpToDate(currentBuild)
            } else {
                // Старый комплект: маркера нет, но содержимое могло быть полным.
                // Сверяем с манифестом той же сборки, ничего не скачивая.
                val problems = verifyAgainstManifest(currentBuild)
                if (problems.isEmpty()) Current.Adopted(currentBuild) else Current.Rebuild(problems.first())
            }
        }
    }

    /** Пометить комплект собранным, чтобы больше не сверять его с манифестом. */
    fun mark(dir: File, build: String): Boolean =
        runCatching { File(dir, markerName(build)).writeText(build) }.isSuccess

    /**
     * Кэш активной сборки для [BundleManager.currentBuild]: чтобы после
     * успешного обновления живой процесс сразу отдавал новый комплект, а
     * неудачная установка не запоминалась как «активная сборка».
     */
    class ActiveCache {
        @Volatile var build: String? = null
            private set

        fun remember(build: String) {
            this.build = build
        }

        fun forget() {
            this.build = null
        }
    }

    /**
     * Выбрать активный комплект: указатель, если его каталог на месте, иначе
     * первичная установка из APK.
     */
    fun resolveActive(
        pointer: String?,
        trust: (String) -> Trust,
        cache: ActiveCache? = null,
        install: () -> Install
    ): Active {
        if (!pointer.isNullOrBlank() && trust(pointer) is Trust.Trusted) {
            cache?.remember(pointer)
            return Active.Ready(pointer)
        }
        return when (val result = install()) {
            is Install.Installed -> {
                cache?.remember(result.build)
                Active.Ready(result.build)
            }
            // Установка не удалась: активного комплекта нет. Пустую сборку не
            // возвращаем и не кэшируем, иначе отказ выглядел бы установкой.
            is Install.Failed -> Active.None
        }
    }

    fun sha256(file: File): String {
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

    /** Путь из манифеста не должен выводить за пределы каталога комплекта. */
    private fun unsafePath(rel: String): Boolean =
        rel.startsWith("/") || rel.split('/').any { it == ".." }

    /**
     * Список задач по манифесту. Запись без адреса или без SHA-256 — отказ:
     * пропущенный файл означал бы «комплект собран», хотя файла нет.
     *
     * Файл, который уже есть в прошлом комплекте с тем же SHA-256, берётся с
     * телефона. Это единственное место с решением о повторном использовании:
     * пункт 20 плана меняет только этот предикат.
     */
    fun plan(assets: List<Asset>, previous: File?, sha: (File) -> String = ::sha256): Plan {
        if (assets.isEmpty()) return Plan.Rejected("манифест без файлов")
        val jobs = ArrayList<Job>(assets.size)
        for (asset in assets) {
            val rel = asset.path.removePrefix("./")
            if (rel.isBlank()) return Plan.Rejected("манифест: запись без адреса файла")
            if (asset.sha256.isBlank()) return Plan.Rejected("манифест: файл $rel без SHA-256")
            if (unsafePath(rel)) return Plan.Rejected("манифест: недопустимый путь $rel")
            val existing = previous?.let { File(it, rel) }
            val reusable = if (existing != null && existing.isFile && sha(existing).equals(asset.sha256, true)) {
                existing
            } else {
                null
            }
            jobs.add(Job(rel, asset.sha256, reusable))
        }
        return Plan.Ready(jobs)
    }

    /**
     * Проблемы полноты комплекта: отсутствующие файлы, несовпавшие SHA-256 и
     * отсутствие обязательного входа. Пустой список — комплект полон.
     */
    fun verify(
        dir: File,
        assets: List<Asset>,
        required: List<String> = listOf(REQUIRED_ENTRY),
        sha: (File) -> String = ::sha256
    ): List<String> {
        val problems = ArrayList<String>()
        for (path in required) {
            if (!File(dir, path).isFile) problems.add("в комплекте нет обязательного файла $path")
        }
        for (asset in assets) {
            val rel = asset.path.removePrefix("./")
            val file = File(dir, rel)
            if (!file.isFile) {
                problems.add("в комплекте нет файла $rel")
            } else if (!sha(file).equals(asset.sha256, true)) {
                problems.add("файл $rel не совпал по SHA-256")
            }
        }
        return problems
    }

    /**
     * Текст ошибки, если манифест описывает не ту сборку, которую сообщил
     * version.json. Без этой сверки файлы качались бы по SHA из чужого
     * манифеста, а указатель получал бы новый номер сборки.
     */
    fun buildMismatch(remoteBuild: String, manifestBuild: String): String? {
        if (manifestBuild.isBlank()) return "манифест не сообщил номер сборки"
        if (!manifestBuild.equals(remoteBuild, ignoreCase = true)) {
            return "манифест описывает сборку $manifestBuild, а сервер — $remoteBuild"
        }
        return null
    }

    /**
     * Запись указателя активного комплекта. Пишем во временный файл и
     * переименовываем: обрыв в момент записи не оставит пустой или обрезанный
     * `current`, из-за которого прежний комплект перестал бы быть активным.
     */
    fun writePointer(pointer: File, build: String): Boolean {
        val tmp = File(pointer.parentFile, pointer.name + ".tmp")
        return try {
            tmp.deleteRecursively()
            java.io.FileOutputStream(tmp).use { out ->
                out.write(build.toByteArray())
                out.flush()
                // Сбрасываем на диск до переименования: иначе после обрыва
                // питания переименованный файл может оказаться пустым.
                out.fd.sync()
            }
            if (tmp.renameTo(pointer)) {
                true
            } else {
                tmp.deleteRecursively()
                false
            }
        } catch (e: Exception) {
            runCatching { tmp.deleteRecursively() }
            false
        }
    }

    /**
     * Переключение собранного комплекта: каталог, признак готовности, указатель.
     * null — успех. Иначе текст отказа; указатель при отказе не меняется.
     */
    fun commit(tmp: File, target: File, pointer: File, build: String): String? {
        // Прежний каталог с тем же именем (пересборка той же сборки) не удаляем
        // сразу: если новый не встанет на место, офлайн останется рабочим.
        val backup = File(target.parentFile, target.name + ".old")
        backup.deleteRecursively()
        val hadTarget = target.isDirectory
        if (hadTarget && !target.renameTo(backup)) {
            tmp.deleteRecursively()
            return "не удалось освободить каталог комплекта"
        }
        // Откат к прежнему комплекту: пока новый не принят полностью, копия
        // остаётся на диске, поэтому любой отказ не оставляет телефон без
        // рабочего комплекта офлайн.
        fun rollback(reason: String): String {
            target.deleteRecursively()
            if (hadTarget) backup.renameTo(target)
            tmp.deleteRecursively()
            return reason
        }
        if (!tmp.renameTo(target)) {
            return rollback("не удалось переключить комплект")
        }
        val marked = runCatching { File(target, markerName(build)).writeText(build) }.isSuccess
        if (!marked) return rollback("не удалось отметить комплект собранным")
        if (!writePointer(pointer, build)) return rollback("не удалось записать указатель активного комплекта")
        backup.deleteRecursively()
        return null
    }

    /**
     * Выполнить задачи в пуле и вернуть отказы. Результат каждой задачи
     * читается: исключение внутри задачи (обрыв сети, таймаут, конец потока)
     * раньше терялось в Future, и неполный комплект считался собранным.
     */
    fun runParallel(count: Int, parallel: Int, block: (Int) -> Unit): List<String> {
        if (count <= 0) return emptyList()
        val failures = Collections.synchronizedList(ArrayList<String>())
        val pool = Executors.newFixedThreadPool(if (parallel < count) parallel else count)
        try {
            val tasks = (0 until count).map { i -> Callable { block(i) } }
            val futures = pool.invokeAll(tasks)
            for ((i, future) in futures.withIndex()) {
                try {
                    future.get()
                } catch (e: ExecutionException) {
                    val cause = e.cause ?: e
                    failures.add("задача ${i + 1} прервана: ${cause.message ?: cause.javaClass.simpleName}")
                }
            }
        } catch (e: InterruptedException) {
            failures.add("загрузка прервана: ${e.message ?: "прерывание"}")
            Thread.currentThread().interrupt()
        } finally {
            pool.shutdownNow()
        }
        return failures
    }

    /**
     * Собрать комплект в [tmp], проверить полноту и переключить его на
     * [target]/[pointer]. null — комплект собран, проверен и активен; иначе
     * текст отказа, временные данные удалены, прежний указатель не тронут.
     */
    fun apply(
        remoteBuild: String,
        manifestBuild: String,
        assets: List<Asset>,
        tmp: File,
        previous: File?,
        target: File,
        pointer: File,
        required: List<String> = listOf(REQUIRED_ENTRY),
        parallel: Int = 4,
        sha: (File) -> String = ::sha256,
        postWrite: (File) -> Unit = {},
        onReuse: (Job) -> Unit = {},
        cache: ActiveCache? = null,
        fetch: (Job, File) -> Unit
    ): String? {
        buildMismatch(remoteBuild, manifestBuild)?.let { return it }
        val planned = plan(assets, previous, sha)
        if (planned is Plan.Rejected) return planned.reason
        val jobs = (planned as Plan.Ready).jobs

        val failures = Collections.synchronizedList(ArrayList<String>())
        failures.addAll(
            runParallel(jobs.size, parallel) { i ->
                val job = jobs[i]
                val out = File(tmp, job.path)
                out.parentFile?.mkdirs()
                if (job.localCopy != null) {
                    job.localCopy.copyTo(out, overwrite = true)
                    onReuse(job)
                } else {
                    fetch(job, out)
                }
                if (!sha(out).equals(job.sha256, ignoreCase = true)) {
                    failures.add("файл ${job.path} не совпал по SHA-256")
                }
            }
        )
        if (failures.isNotEmpty()) {
            tmp.deleteRecursively()
            return failures.first()
        }

        try {
            postWrite(tmp)
        } catch (e: Exception) {
            tmp.deleteRecursively()
            return "не удалось подготовить служебные файлы комплекта: ${e.message ?: e.javaClass.simpleName}"
        }

        val problems = verify(tmp, assets, required, sha)
        if (problems.isNotEmpty()) {
            tmp.deleteRecursively()
            return problems.first()
        }
        val error = commit(tmp, target, pointer, remoteBuild)
        // Живой процесс обязан сразу видеть новый комплект: без этого
        // currentBuild() доверял бы прежнему кэшу до перезапуска.
        if (error == null) cache?.remember(remoteBuild)
        return error
    }
}
