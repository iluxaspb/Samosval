package pro.iluxa.samosvaltest

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.security.MessageDigest

/**
 * Пункт 7 плана аудита 106: комплект оболочки переключается только после того,
 * как все файлы скачаны, а номер сборки и SHA-256 каждого файла проверены.
 * При обрыве загрузки, пропуске файла в манифесте, чужой сборке или неверной
 * сумме остаётся прежний комплект, а временные данные удаляются.
 *
 * Проверяется чистый BundlePlan — без Android, Robolectric и сети.
 */
class BundlePlanTest {

    @get:Rule
    val folder = TemporaryFolder()

    private lateinit var www: File

    @org.junit.Before
    fun setUp() {
        www = folder.newFolder("www")
        File(www, "b").mkdirs()
    }

    // --- вспомогательное ---------------------------------------------------

    private fun sha(text: String): String =
        MessageDigest.getInstance("SHA-256").digest(text.toByteArray())
            .joinToString("") { "%02x".format(it) }

    private fun asset(path: String, content: String) = BundlePlan.Asset(path, sha(content))

    private fun pointer(initial: String = "old") = File(www, "current").apply { writeText(initial) }

    private fun tmp() = File(www, "incoming.tmp").apply { mkdirs() }

    private fun target(build: String = "new") = File(File(www, "b"), build)

    /** Загрузка из словаря «путь → содержимое»; неожиданный файл — ошибка теста. */
    private fun fetchFrom(files: Map<String, String>): (BundlePlan.Job, File) -> Unit =
        { job, out -> out.writeText(files[job.path] ?: error("неожиданная загрузка ${job.path}")) }

    private fun runBundle(
        remote: String = "new",
        manifestBuild: String = "new",
        assets: List<BundlePlan.Asset>,
        previous: File? = null,
        reuseRoots: List<File> = emptyList(),
        bytes: BundlePlan.ByteCounter = BundlePlan.ByteCounter(),
        pointer: File = pointer(),
        target: File = target(),
        required: List<String> = listOf(BundlePlan.REQUIRED_ENTRY),
        postWrite: (File) -> Unit = {},
        cache: BundlePlan.ActiveCache? = null,
        fetch: (BundlePlan.Job, File) -> Unit
    ): String? = BundlePlan.apply(
        remoteBuild = remote,
        manifestBuild = manifestBuild,
        assets = assets,
        tmp = tmp(),
        previous = previous,
        reuseRoots = reuseRoots,
        bytes = bytes,
        target = target,
        pointer = pointer,
        required = required,
        parallel = 2,
        postWrite = postWrite,
        cache = cache,
        fetch = fetch
    )

    /** Каталог сохранённого комплекта (как `filesDir/www/b/<build>`). */
    private fun bundleDir(name: String): File = File(File(www, "b"), name).apply { mkdirs() }

    /** Служебный индекс комплекта: SHA-256 и относительный путь, как пишет postWrite. */
    private fun writeIndex(dir: File, files: Map<String, String>) {
        assertTrue(
            "не удалось записать индекс комплекта ${dir.name}",
            BundlePlan.writeIndex(dir, files.map { (path, content) -> asset(path, content) })
        )
    }

    // --- отказ загрузки ----------------------------------------------------

    @Test
    fun `обрыв загрузки не переключает комплект`() {
        val assets = listOf(asset("index-working-test.html", "<html>new</html>"), asset("app.js", "code"))
        val pointer = pointer()
        val error = runBundle(assets = assets, pointer = pointer) { job, out ->
            if (job.path == "app.js") throw IOException("обрыв сети")
            out.writeText("<html>new</html>")
        }
        assertNotNull("обрыв загрузки принят за успех", error)
        assertEquals("указатель переключён на неполный комплект", "old", pointer.readText())
        assertFalse("неполный комплект остался на диске", target().exists())
    }

    @Test
    fun `задача, упавшая исключением, попадает в отказ`() {
        val failures = BundlePlan.runParallel(3, 2) { i ->
            if (i == 1) throw IOException("обрыв сети")
        }
        assertEquals("потерян отказ фоновой задачи: $failures", 1, failures.size)
        assertTrue("причина отказа не названа: $failures", failures.first().contains("обрыв сети"))
    }

    // --- неполный манифест -------------------------------------------------

    @Test
    fun `манифест без SHA-256 отклоняется, а не пропускается`() {
        var fetched = 0
        val pointer = pointer()
        val error = runBundle(
            assets = listOf(BundlePlan.Asset("index-working-test.html", "")),
            pointer = pointer
        ) { _, _ -> fetched += 1 }
        assertNotNull("файл без SHA-256 молча пропущен", error)
        assertTrue("причина не названа: $error", error!!.contains("SHA-256"))
        assertEquals("скачивание началось до проверки манифеста", 0, fetched)
        assertEquals("old", pointer.readText())
    }

    @Test
    fun `манифест без адреса файла отклоняется`() {
        val error = runBundle(assets = listOf(BundlePlan.Asset("", sha("x")))) { _, _ -> }
        assertNotNull("запись без адреса принята", error)
        assertEquals("old", pointer().readText())
    }

    @Test
    fun `путь с двумя точками отклоняется`() {
        val error = runBundle(assets = listOf(asset("../evil.js", "x"))) { _, out -> out.writeText("x") }
        assertNotNull("запись вне каталога комплекта разрешена", error)
    }

    // --- чужая сборка ------------------------------------------------------

    @Test
    fun `манифест другой сборки отклоняется`() {
        val pointer = pointer()
        var fetched = 0
        val error = runBundle(
            remote = "new",
            manifestBuild = "old-build",
            assets = listOf(asset("index-working-test.html", "x")),
            pointer = pointer
        ) { _, _ -> fetched += 1 }
        assertNotNull("манифест чужой сборки принят", error)
        assertEquals("скачивание началось до сверки сборки", 0, fetched)
        assertEquals("old", pointer.readText())
    }

    @Test
    fun `манифест без номера сборки отклоняется`() {
        val error = runBundle(manifestBuild = "", assets = listOf(asset("index-working-test.html", "x"))) { _, _ -> }
        assertNotNull("манифест без номера сборки принят", error)
    }

    // --- полнота и SHA -----------------------------------------------------

    @Test
    fun `без обязательного входа комплект не переключается`() {
        val pointer = pointer()
        val error = runBundle(assets = listOf(asset("app.js", "code")), pointer = pointer) { _, out ->
            out.writeText("code")
        }
        assertNotNull("комплект без входа приложения принят", error)
        assertTrue("причина не названа: $error", error!!.contains(BundlePlan.REQUIRED_ENTRY))
        assertEquals("old", pointer.readText())
        assertFalse("неполный комплект остался на диске", target().exists())
    }

    @Test
    fun `неверная сумма скачанного файла — отказ`() {
        val assets = listOf(asset("index-working-test.html", "<html>new</html>"))
        val pointer = pointer()
        val error = runBundle(assets = assets, pointer = pointer) { _, out -> out.writeText("<html>подмена</html>") }
        assertNotNull("файл с неверной суммой принят", error)
        assertEquals("old", pointer.readText())
        assertFalse("временные данные остались", File(www, "incoming.tmp").exists())
    }

    @Test
    fun `повреждение файла после сборки — отказ`() {
        val assets = listOf(asset("index-working-test.html", "<html>new</html>"))
        val pointer = pointer()
        val error = runBundle(assets = assets, pointer = pointer, postWrite = { dir ->
            File(dir, "index-working-test.html").writeText("<html>испорчено</html>")
        }) { _, out -> out.writeText("<html>new</html>") }
        assertNotNull("повреждение после сборки не замечено", error)
        assertEquals("old", pointer.readText())
    }

    // --- повторное использование файлов ------------------------------------

    @Test
    fun `файл из прошлого комплекта с тем же SHA не скачивается`() {
        val previous = folder.newFolder("previous")
        File(previous, "app.js").writeText("code")
        val plan = BundlePlan.plan(listOf(asset("app.js", "code")), previous)
        assertTrue(plan is BundlePlan.Plan.Ready)
        val job = (plan as BundlePlan.Plan.Ready).jobs.single()
        assertEquals("совпавший по SHA файл не взят с телефона", File(previous, "app.js"), job.localCopy)
    }

    @Test
    fun `файл с другой суммой в прошлом комплекте скачивается заново`() {
        val previous = folder.newFolder("previous")
        File(previous, "app.js").writeText("старый код")
        val plan = BundlePlan.plan(listOf(asset("app.js", "code")), previous)
        val job = (plan as BundlePlan.Plan.Ready).jobs.single()
        assertNull("повреждённая копия использована повторно", job.localCopy)
    }

    // --- пункт 20: повторное использование независимо от пути --------------

    @Test
    fun `файл с тем же SHA по другому пути берётся с телефона`() {
        // Прошлая сборка положила тот же модуль по другому адресу: build id
        // меняется при каждой сборке, а содержимое модуля — нет.
        val active = bundleDir("old")
        File(active, "build/1").mkdirs()
        File(active, "build/1/app.js").writeText("code")
        writeIndex(active, mapOf("build/1/app.js" to "code"))

        var fetched = 0
        val error = runBundle(
            assets = listOf(
                asset(BundlePlan.REQUIRED_ENTRY, "<html>new</html>"),
                asset("build/9/app.js", "code")
            ),
            reuseRoots = listOf(active)
        ) { job, out ->
            fetched += 1
            out.writeText(if (job.path.endsWith("app.js")) "code" else "<html>new</html>")
        }
        assertNull("полный комплект отклонён: $error", error)
        assertEquals("файл с тем же SHA по другому пути скачан заново", 1, fetched)
        assertEquals("code", File(target(), "build/9/app.js").readText())
    }

    @Test
    fun `файл из второго сохранённого комплекта используется`() {
        val active = bundleDir("old")
        File(active, BundlePlan.REQUIRED_ENTRY).writeText("<html>old</html>")
        writeIndex(active, mapOf(BundlePlan.REQUIRED_ENTRY to "<html>old</html>"))
        val older = bundleDir("older")
        File(older, "build/7").mkdirs()
        File(older, "build/7/app.js").writeText("code")
        writeIndex(older, mapOf("build/7/app.js" to "code"))

        var fetched = 0
        val error = runBundle(
            assets = listOf(
                asset(BundlePlan.REQUIRED_ENTRY, "<html>new</html>"),
                asset("build/9/app.js", "code")
            ),
            reuseRoots = listOf(active, older)
        ) { _, out ->
            fetched += 1
            out.writeText("<html>new</html>")
        }
        assertNull("комплект с кандидатом во втором каталоге отклонён: $error", error)
        assertEquals("файл из второго комплекта не взят с телефона", 1, fetched)
        assertEquals("code", File(target(), "build/9/app.js").readText())
    }

    @Test
    fun `повреждённая копия заменяется скачиванием`() {
        val active = bundleDir("old")
        File(active, "build/1").mkdirs()
        val source = File(active, "build/1/app.js").apply { writeText("code") }
        writeIndex(active, mapOf("build/1/app.js" to "code"))
        // Источник испорчен после того, как индекс был записан (недописанный
        // файл, обрезанный после сбоя питания, «оптимизация» чистильщиком).
        source.writeText("испорчено")

        val pointer = pointer()
        var fetchedApp = 0
        val error = runBundle(
            assets = listOf(
                asset(BundlePlan.REQUIRED_ENTRY, "<html>new</html>"),
                asset("build/9/app.js", "code")
            ),
            reuseRoots = listOf(active),
            pointer = pointer
        ) { job, out ->
            if (job.path.endsWith("app.js")) fetchedApp += 1
            out.writeText(if (job.path.endsWith("app.js")) "code" else "<html>new</html>")
        }
        assertNull("испорченная копия сорвала обновление: $error", error)
        assertEquals("испорченная копия не заменена скачиванием", 1, fetchedApp)
        assertEquals("в комплект попал испорченный файл", "code", File(target(), "build/9/app.js").readText())
        assertEquals("указатель не переключён на проверенный комплект", "new", pointer.readText())
    }

    @Test
    fun `copied candidate SHA mismatch falls back to network`() {
        val active = bundleDir("old")
        File(active, "build/1").mkdirs()
        val source = File(active, "build/1/app.js").apply { writeText("code") }
        writeIndex(active, mapOf("build/1/app.js" to "code"))
        val pointer = pointer()
        val tmp = tmp()
        val target = target()
        var fetchedApp = 0
        val selected = BundlePlan.plan(
            listOf(asset(BundlePlan.REQUIRED_ENTRY, "<html>new</html>"), asset("build/9/app.js", "code")),
            listOf(active)
        ) as BundlePlan.Plan.Ready
        assertEquals(source, selected.jobs.first { it.path == "build/9/app.js" }.localCopy)

        val error = BundlePlan.apply(
            remoteBuild = "new",
            manifestBuild = "new",
            assets = listOf(
                asset(BundlePlan.REQUIRED_ENTRY, "<html>new</html>"),
                asset("build/9/app.js", "code")
            ),
            tmp = tmp,
            previous = active,
            reuseRoots = listOf(active),
            target = target,
            pointer = pointer,
            required = listOf(BundlePlan.REQUIRED_ENTRY),
            parallel = 1,
            fetch = { job, out ->
                if (job.path.endsWith("app.js")) {
                    fetchedApp += 1
                    out.writeText("code")
                } else {
                    out.writeText("<html>new</html>")
                    source.writeText("испорчено после планирования")
                }
            }
        )

        assertNull("повреждение источника при копировании сорвало обновление: $error", error)
        assertEquals("после несовпадения SHA файл не скачан", 1, fetchedApp)
        assertFalse("индекс источника не был признан недействительным при несовпадении SHA", File(active, BundlePlan.INDEX_NAME).exists())
        assertEquals("в целевой комплект попало неверное содержимое", "code", File(target, "build/9/app.js").readText())
        assertEquals("переключён неверный указатель", "new", pointer.readText())
    }

    @Test
    fun `повреждённый источник не выбирается повторно`() {
        val active = bundleDir("old")
        File(active, "build/1").mkdirs()
        val source = File(active, "build/1/app.js").apply { writeText("code") }
        writeIndex(active, mapOf("build/1/app.js" to "code"))
        source.writeText("испорчено")

        val assets = listOf(
            asset(BundlePlan.REQUIRED_ENTRY, "<html>new</html>"),
            asset("build/9/app.js", "code")
        )
        val fetch = { job: BundlePlan.Job, out: File ->
            out.writeText(if (job.path.endsWith("app.js")) "code" else "<html>new</html>")
        }
        assertNull("первое обновление отклонено", runBundle(assets = assets, reuseRoots = listOf(active), fetch = fetch))

        val second = BundlePlan.plan(assets, listOf(active))
        val job = (second as BundlePlan.Plan.Ready).jobs.first { it.path == "build/9/app.js" }
        assertNull("испорченный источник выбран повторно", job.localCopy)
    }

    @Test
    fun `скачанные и взятые байты считаются отдельно`() {
        val code = "code"
        val active = bundleDir("old")
        File(active, "build/1").mkdirs()
        File(active, "build/1/app.js").writeText(code)
        writeIndex(active, mapOf("build/1/app.js" to code))

        val html = "<html>new</html>"
        val bytes = BundlePlan.ByteCounter()
        val error = runBundle(
            assets = listOf(asset(BundlePlan.REQUIRED_ENTRY, html), asset("build/9/app.js", code)),
            reuseRoots = listOf(active),
            bytes = bytes,
            postWrite = { dir -> File(dir, "version.json").writeText("{}") }
        ) { job, out ->
            out.writeText(if (job.path.endsWith("app.js")) code else html)
        }
        assertNull("полный комплект отклонён: $error", error)
        assertEquals("скачанные байты посчитаны неверно", html.toByteArray().size.toLong(), bytes.downloadedBytes)
        assertEquals("взятые с телефона байты посчитаны неверно", code.toByteArray().size.toLong(), bytes.reusedBytes)
        assertEquals(
            "сумма байтов не равна файлам манифеста (version.json не входит)",
            (html.length + code.length).toLong(),
            bytes.downloadedBytes + bytes.reusedBytes
        )
    }

    @Test
    fun `пустой или битый индекс не ломает обновление`() {
        val active = bundleDir("old")
        File(active, "build/1").mkdirs()
        File(active, "build/1/app.js").writeText("code")
        // Индекса нет вовсе.
        assertNull(
            "комплект без индекса отклонён",
            runBundle(
                assets = listOf(asset(BundlePlan.REQUIRED_ENTRY, "<html>new</html>"), asset("build/9/app.js", "code")),
                reuseRoots = listOf(active)
            ) { job, out -> out.writeText(if (job.path.endsWith("app.js")) "code" else "<html>new</html>") }
        )

        val broken = bundleDir("broken")
        File(broken, "build/1").mkdirs()
        File(broken, "build/1/app.js").writeText("code")
        File(broken, BundlePlan.INDEX_NAME).writeText("мусор без суммы\n\n../../evil.js x\n")
        assertNull(
            "битый индекс отклонён",
            runBundle(
                assets = listOf(asset(BundlePlan.REQUIRED_ENTRY, "<html>new</html>"), asset("build/9/app.js", "code")),
                reuseRoots = listOf(broken),
                target = target("new2"),
                pointer = pointer()
            ) { job, out -> out.writeText(if (job.path.endsWith("app.js")) "code" else "<html>new</html>") }
        )
    }

    @Test
    fun `несколько кандидатов с одним SHA — активный первым и выбор постоянен`() {
        val active = bundleDir("old")
        File(active, "a").mkdirs()
        File(active, "a/app.js").writeText("code")
        writeIndex(active, mapOf("a/app.js" to "code"))
        val older = bundleDir("older")
        File(older, "b").mkdirs()
        File(older, "b/app.js").writeText("code")
        writeIndex(older, mapOf("b/app.js" to "code"))

        val assets = listOf(asset("build/9/app.js", "code"))
        val first = (BundlePlan.plan(assets, listOf(active, older)) as BundlePlan.Plan.Ready).jobs.single()
        val second = (BundlePlan.plan(assets, listOf(active, older)) as BundlePlan.Plan.Ready).jobs.single()
        assertEquals("выбран не активный комплект", File(active, "a/app.js"), first.localCopy)
        assertEquals("повторный выбор дал другой файл", first.localCopy, second.localCopy)
    }

    // --- указатель и переключение -----------------------------------------

    @Test
    fun `указатель не портится, если запись не удалась`() {
        // root пишет в любой каталог — тогда сбой записи не воспроизвести.
        org.junit.Assume.assumeFalse("root пишет в любой каталог", System.getProperty("user.name") == "root")
        val pointer = pointer("old")
        assertTrue("не удалось закрыть каталог на запись", www.setWritable(false))
        try {
            assertFalse("сбой записи указателя принят за успех", BundlePlan.writePointer(pointer, "new"))
            assertEquals("прежний указатель испорчен", "old", pointer.readText())
        } finally {
            www.setWritable(true)
        }
    }

    @Test
    fun `сбой переименования не пишет указатель`() {
        val pointer = pointer()
        val error = BundlePlan.commit(File(www, "нет-такого"), target(), pointer, "new")
        assertNotNull("сбой переименования принят за успех", error)
        assertEquals("указатель переключён на несуществующий комплект", "old", pointer.readText())
    }

    // --- активный комплект и кэш сборки ------------------------------------

    // --- доверие комплекту: legacy против неполного -------------------------

    @Test
    fun `каталог без обязательного входа не доверенный`() {
        val dir = folder.newFolder("b", "old")
        File(dir, "app.js").writeText("code")
        val trust = BundlePlan.trust(dir, "old", listOf(BundlePlan.REQUIRED_ENTRY))
        assertTrue("неполный каталог признан доверенным: $trust", trust is BundlePlan.Trust.Untrusted)
    }

    @Test
    fun `каталог с входом без маркера — legacy, доверенный офлайн`() {
        val dir = folder.newFolder("b", "old")
        File(dir, BundlePlan.REQUIRED_ENTRY).writeText("<html>old</html>")
        val trust = BundlePlan.trust(dir, "old", listOf(BundlePlan.REQUIRED_ENTRY))
        assertTrue("legacy-комплект объявлен битым: $trust", trust is BundlePlan.Trust.Trusted)
        assertFalse("legacy ошибочно помечен собранным", (trust as BundlePlan.Trust.Trusted).marked)
    }

    @Test
    fun `каталог с маркером — доверенный и помеченный`() {
        val dir = folder.newFolder("b", "old")
        File(dir, BundlePlan.REQUIRED_ENTRY).writeText("<html>old</html>")
        BundlePlan.mark(dir, "old")
        val trust = BundlePlan.trust(dir, "old", listOf(BundlePlan.REQUIRED_ENTRY)) as BundlePlan.Trust.Trusted
        assertTrue("маркер не прочитан", trust.marked)
    }

    @Test
    fun `отсутствующий каталог не доверенный`() {
        val trust = BundlePlan.trust(File(www, "b/net-takogo"), "old", listOf(BundlePlan.REQUIRED_ENTRY))
        assertTrue(trust is BundlePlan.Trust.Untrusted)
    }

    @Test
    fun `помеченный комплект актуален без сверки с манифестом`() {
        val trust = BundlePlan.Trust.Trusted("same", marked = true)
        var verified = false
        val decision = BundlePlan.currentDecision("same", "same", trust) { verified = true; emptyList() }
        assertEquals(BundlePlan.Current.UpToDate("same"), decision)
        assertFalse("помеченный комплект зачем-то сверяли с манифестом", verified)
    }

    @Test
    fun `непомеченный legacy сверяется с манифестом и принимается`() {
        val trust = BundlePlan.Trust.Trusted("same", marked = false)
        val decision = BundlePlan.currentDecision("same", "same", trust) { emptyList() }
        assertEquals("legacy-комплект принят без сверки: $decision", BundlePlan.Current.Adopted("same"), decision)
    }

    @Test
    fun `неполный legacy требует пересборки`() {
        val trust = BundlePlan.Trust.Trusted("same", marked = false)
        val decision = BundlePlan.currentDecision("same", "same", trust) {
            listOf("в комплекте нет файла app.js")
        }
        assertTrue("неполный legacy оставлен активным: $decision", decision is BundlePlan.Current.Rebuild)
    }

    @Test
    fun `недоверенный комплект требует пересборки`() {
        val trust = BundlePlan.Trust.Untrusted("same", "нет обязательного файла")
        val decision = BundlePlan.currentDecision("same", "same", trust) { emptyList() }
        assertTrue("недоверенный комплект оставлен активным: $decision", decision is BundlePlan.Current.Rebuild)
    }

    @Test
    fun `другая сборка на сервере требует пересборки`() {
        val trust = BundlePlan.Trust.Trusted("same", marked = true)
        val decision = BundlePlan.currentDecision("newer", "same", trust) { emptyList() }
        assertTrue(decision is BundlePlan.Current.Rebuild)
    }

    @Test
    fun `полный legacy принимается по фактическому содержимому каталога`() {
        // Комплект, установленный до появления маркера: файлы на диске полные.
        val dir = folder.newFolder("b", "same")
        File(dir, BundlePlan.REQUIRED_ENTRY).writeText("<html>same</html>")
        File(dir, "app.js").writeText("code")
        val assets = listOf(
            asset(BundlePlan.REQUIRED_ENTRY, "<html>same</html>"),
            asset("app.js", "code")
        )
        val trust = BundlePlan.trust(dir, "same", listOf(BundlePlan.REQUIRED_ENTRY))
        val decision = BundlePlan.currentDecision("same", "same", trust) {
            BundlePlan.verify(dir, assets, listOf(BundlePlan.REQUIRED_ENTRY))
        }
        assertEquals("полный legacy не принят: $decision", BundlePlan.Current.Adopted("same"), decision)
    }

    @Test
    fun `legacy с испорченным файлом уходит в пересборку`() {
        val dir = folder.newFolder("b", "same")
        File(dir, BundlePlan.REQUIRED_ENTRY).writeText("<html>same</html>")
        File(dir, "app.js").writeText("испорчено")
        val assets = listOf(
            asset(BundlePlan.REQUIRED_ENTRY, "<html>same</html>"),
            asset("app.js", "code")
        )
        val trust = BundlePlan.trust(dir, "same", listOf(BundlePlan.REQUIRED_ENTRY))
        val decision = BundlePlan.currentDecision("same", "same", trust) {
            BundlePlan.verify(dir, assets, listOf(BundlePlan.REQUIRED_ENTRY))
        }
        assertTrue("испорченный legacy оставлен активным: $decision", decision is BundlePlan.Current.Rebuild)
    }

    @Test
    fun `legacy без входа в пересборку, сверка даже не нужна`() {
        val dir = folder.newFolder("b", "same")
        File(dir, "app.js").writeText("code")
        val trust = BundlePlan.trust(dir, "same", listOf(BundlePlan.REQUIRED_ENTRY))
        val decision = BundlePlan.currentDecision("same", "same", trust) {
            error("недоверенный каталог нельзя сверять по манифесту")
        }
        assertTrue("комплект без входа оставлен активным: $decision", decision is BundlePlan.Current.Rebuild)
    }

    @Test
    fun `пересборка сохраняет прежний каталог, если новый не встал`() {
        val dir = folder.newFolder("b", "same")
        File(dir, BundlePlan.REQUIRED_ENTRY).writeText("<html>old</html>")
        val pointer = pointer("same")
        val error = BundlePlan.commit(File(www, "нет-такого"), dir, pointer, "same")
        assertNotNull("сбой переключения принят за успех", error)
        assertTrue(
            "прежний комплект удалён — офлайн сломался",
            File(dir, BundlePlan.REQUIRED_ENTRY).isFile
        )
        assertEquals("same", pointer.readText())
    }

    @Test
    fun `сбой записи маркера при пересборке не стирает прежний комплект`() {
        // Активный legacy той же сборки; пересборка дошла до маркера и упала.
        val target = folder.newFolder("b", "same")
        File(target, BundlePlan.REQUIRED_ENTRY).writeText("<html>old</html>")
        val pointer = pointer("same")
        val tmp = tmp()
        File(tmp, BundlePlan.REQUIRED_ENTRY).writeText("<html>new</html>")
        // Маркер в новом комплекте записать нельзя: на его месте каталог.
        File(tmp, BundlePlan.markerName("same")).mkdirs()

        val error = BundlePlan.commit(tmp, target, pointer, "same")
        assertNotNull("сбой записи маркера принят за успех", error)
        assertTrue(
            "прежний комплект стёрт — офлайн недоступен",
            File(target, BundlePlan.REQUIRED_ENTRY).isFile
        )
        assertEquals("указатель сменился при отказе", "same", pointer.readText())
        assertFalse("временный каталог остался", tmp.exists())
    }

    @Test
    fun `сбой записи указателя при пересборке не стирает прежний комплект`() {
        val target = folder.newFolder("b", "same")
        File(target, BundlePlan.REQUIRED_ENTRY).writeText("<html>old</html>")
        // Указатель записать нельзя: его родитель — обычный файл.
        val blocked = File(www, "not-a-dir").apply { writeText("x") }
        val pointer = File(blocked, "current")
        val tmp = tmp()
        File(tmp, BundlePlan.REQUIRED_ENTRY).writeText("<html>new</html>")

        val error = BundlePlan.commit(tmp, target, pointer, "same")
        assertNotNull("сбой записи указателя принят за успех", error)
        assertTrue(
            "прежний комплект стёрт — офлайн недоступен",
            File(target, BundlePlan.REQUIRED_ENTRY).isFile
        )
        assertFalse("временный каталог остался", tmp.exists())
    }

    @Test
    fun `успешная пересборка заменяет комплект и убирает копию`() {
        val target = folder.newFolder("b", "same")
        File(target, BundlePlan.REQUIRED_ENTRY).writeText("<html>old</html>")
        val pointer = pointer("same")
        val tmp = tmp()
        File(tmp, BundlePlan.REQUIRED_ENTRY).writeText("<html>new</html>")

        assertNull("полная пересборка отклонена", BundlePlan.commit(tmp, target, pointer, "same"))
        assertEquals("<html>new</html>", File(target, BundlePlan.REQUIRED_ENTRY).readText())
        assertFalse(
            "резервная копия осталась на диске",
            File(target.parentFile, target.name + ".old").exists()
        )
        assertEquals("same", pointer.readText())
    }

    @Test
    fun `принятый legacy помечается и больше не сверяется`() {
        val dir = folder.newFolder("b", "same")
        File(dir, BundlePlan.REQUIRED_ENTRY).writeText("<html>same</html>")
        assertTrue("не удалось пометить принятый legacy", BundlePlan.mark(dir, "same"))
        val trust = BundlePlan.trust(dir, "same", listOf(BundlePlan.REQUIRED_ENTRY)) as BundlePlan.Trust.Trusted
        assertTrue("принятый legacy не помечен", trust.marked)
        assertEquals(
            BundlePlan.Current.UpToDate("same"),
            BundlePlan.currentDecision("same", "same", trust) { error("сверка не нужна") }
        )
    }


    @Test
    fun `успешное обновление запоминает новую сборку в кэше`() {
        val cache = BundlePlan.ActiveCache().apply { remember("old") }
        val assets = listOf(asset("index-working-test.html", "<html>new</html>"))
        val error = runBundle(assets = assets, cache = cache) { _, out -> out.writeText("<html>new</html>") }
        assertNull("полный комплект отклонён: $error", error)
        assertEquals("живой процесс остался на прежней сборке", "new", cache.build)
    }

    @Test
    fun `неудачное обновление не меняет кэш активной сборки`() {
        val cache = BundlePlan.ActiveCache().apply { remember("old") }
        val assets = listOf(asset("index-working-test.html", "<html>new</html>"))
        val error = runBundle(assets = assets, cache = cache) { _, out -> out.writeText("<html>подмена</html>") }
        assertNotNull("файл с неверной суммой принят", error)
        assertEquals("неудачное обновление сменило активную сборку", "old", cache.build)
    }

    @Test
    fun `сбой первичной установки не объявляет комплект активным`() {
        val cache = BundlePlan.ActiveCache()
        val active = BundlePlan.resolveActive(
            pointer = null,
            trust = { BundlePlan.Trust.Untrusted(it, "каталога нет") },
            cache = cache,
            install = { BundlePlan.Install.Failed("нет места") }
        )
        assertEquals("сбой установки объявлен активным комплектом", BundlePlan.Active.None, active)
        assertNull("сбой установки закэширован как активная сборка", cache.build)
    }

    @Test
    fun `сбой первичной установки не трогает прежний указатель`() {
        val pointer = File(www, "current").apply { writeText("old") }
        val active = BundlePlan.resolveActive(
            pointer = pointer.readText(),
            trust = { BundlePlan.Trust.Trusted(it, marked = false) },
            install = { BundlePlan.Install.Failed("нет места") }
        )
        assertEquals("прежний комплект перестал быть активным", BundlePlan.Active.Ready("old"), active)
        assertEquals("прежний указатель изменён", "old", pointer.readText())
    }

    @Test
    fun `успешная первичная установка объявляет установленную сборку`() {
        val cache = BundlePlan.ActiveCache()
        val active = BundlePlan.resolveActive(
            pointer = null,
            trust = { BundlePlan.Trust.Untrusted(it, "каталога нет") },
            cache = cache,
            install = { BundlePlan.Install.Installed("apk-1") }
        )
        assertEquals(BundlePlan.Active.Ready("apk-1"), active)
        assertEquals("установленная сборка не запомнена", "apk-1", cache.build)
    }

    @Test
    fun `успешная сборка — маркер готовности и новый указатель`() {
        val assets = listOf(
            asset("index-working-test.html", "<html>new</html>"),
            asset("app.js", "code")
        )
        val pointer = pointer()
        val error = runBundle(assets = assets, pointer = pointer) { job, out ->
            out.writeText(if (job.path == "app.js") "code" else "<html>new</html>")
        }
        assertNull("полный комплект отклонён: $error", error)
        assertEquals("new", pointer.readText())
        assertTrue("файлы не переехали", File(target(), "app.js").isFile)
        assertTrue(
            "нет признака собранного комплекта",
            File(target(), ".complete-new").isFile
        )
    }
}
