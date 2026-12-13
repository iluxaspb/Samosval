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
        target = target,
        pointer = pointer,
        required = required,
        parallel = 2,
        postWrite = postWrite,
        cache = cache,
        fetch = fetch
    )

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

    // --- повторное использование файлов (пункт 20 не реализуется) ----------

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
            bundleExists = { false },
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
            bundleExists = { it == "old" },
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
            bundleExists = { false },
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
