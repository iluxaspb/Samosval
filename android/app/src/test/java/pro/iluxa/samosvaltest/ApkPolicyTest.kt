package pro.iluxa.samosvaltest

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Номер оболочки APK и версия веб-содержимого — разные вещи.
 *
 * План аудита 106, п.8. Сервер может откатить содержимое на 1278, оставив
 * одобренную оболочку 1287. Телефон не должен ни понижать «последнюю версию»
 * до 1278, ни показывать скачанный файл, который не совпадает с одобренной
 * записью по номеру, адресу и SHA-256.
 *
 * Проверяется чистая политика [ApkPolicy] без android.*, сети и Robolectric.
 */
class ApkPolicyTest {

    private val base = "https://samosval-test.iluxa.pro"

    private fun record(code: Int, version: String = "1.0.$code", url: String = "$base/apk/samosval-test-$code.apk",
                       sha: String = "sha-$code") = ApkPolicy.Record(code, version, url, sha)

    @Test
    fun `K1 последняя версия не уменьшается после отката контента`() {
        // Установлено 1287, сервер (после отката содержимого) сообщает 1278.
        assertEquals(1287, ApkPolicy.approvedCode(1287, 1278))

        val decision = ApkPolicy.decide(installed = 1287, record = record(1278), ready = null)
        assertTrue("запись 1278 не должна предлагаться поверх 1287: $decision",
            decision is ApkPolicy.Decision.None)

        val snapshot = ApkPolicy.snapshotModel(
            installedCode = 1287,
            installedVersion = "1.0.1287",
            contentVersion = "1.17.78",
            contentBuild = "b1278",
            storedLatest = 1287,
            record = record(1278),
            ready = null,
            state = "none",
            message = "Установлена последняя версия",
        )
        assertEquals(1287, snapshot.latestCode)
        assertEquals("1.0.1287", snapshot.latestVersion)
    }

    @Test
    fun `K2 чужой или неполный APK не предлагается`() {
        // Запись 1278 с чужим URL/SHA не должна ничего скачивать поверх 1287.
        val foreign = ApkPolicy.Record(1278, "1.0.1278", "https://evil.test/x.apk", "evil")
        assertTrue(ApkPolicy.decide(1287, foreign, null) is ApkPolicy.Decision.None)

        // Запись новее установленной, но без адреса или SHA — ошибка, а не загрузка.
        assertTrue(ApkPolicy.decide(1287, record(1288, url = ""), null) is ApkPolicy.Decision.Error)
        assertTrue(ApkPolicy.decide(1287, record(1288, sha = ""), null) is ApkPolicy.Decision.Error)
    }

    @Test
    fun `K3 подпись версии берётся из записи, а не синтезируется`() {
        assertEquals("1.0.1287", ApkPolicy.versionLabel(1287, "1.0.1287"))
        assertEquals("1.0.1287-shell", ApkPolicy.versionLabel(1287, "1.0.1287-shell"))
        assertEquals("1.0.1287", ApkPolicy.versionLabel(1287, ""))

        val snapshot = ApkPolicy.snapshotModel(
            installedCode = 1287,
            installedVersion = "1.0.1287",
            contentVersion = "1.17.88",
            contentBuild = "b1288",
            storedLatest = 1287,
            record = record(1288, version = "1.0.1288-shell"),
            ready = null,
            state = "none",
            message = "",
        )
        assertEquals("1.0.1288-shell", snapshot.latestVersion)
    }

    @Test
    fun `K4 скачанный файл прошлой версии не показывается и подлежит удалению`() {
        val approved = record(1288)
        val stale = ApkPolicy.Ready(code = 1287, sha256 = "sha-1287", fileExists = true)

        val decision = ApkPolicy.decide(installed = 1287, record = approved, ready = stale)
        assertTrue("скачанный 1287 не совпадает с одобренным 1288: $decision",
            decision is ApkPolicy.Decision.Download)
        assertNotNull("устаревший файл обязан быть помечен к удалению",
            (decision as ApkPolicy.Decision.Download).discard)

        // Файл с тем же номером, но другим SHA — тоже устарел.
        val sameCode = ApkPolicy.Ready(code = 1288, sha256 = "old-sha", fileExists = true)
        val bySha = ApkPolicy.decide(1287, approved, sameCode)
        assertTrue(bySha is ApkPolicy.Decision.Download)
        assertNotNull((bySha as ApkPolicy.Decision.Download).discard)

        // Совпали номер и SHA — файл готов к установке.
        val matching = ApkPolicy.Ready(code = 1288, sha256 = "sha-1288", fileExists = true)
        assertTrue(ApkPolicy.decide(1287, approved, matching) is ApkPolicy.Decision.Ready)

        // В снимке устаревший файл не выдаётся за готовый, состояние — не ready.
        val snapshot = ApkPolicy.snapshotModel(
            installedCode = 1287,
            installedVersion = "1.0.1287",
            contentVersion = "1.17.88",
            contentBuild = "b1288",
            storedLatest = 1287,
            record = approved,
            ready = stale,
            state = "ready",
            message = "Обновление 1.0.1287 скачано",
        )
        assertNull(snapshot.readyCode)
        assertEquals("idle", snapshot.state)
    }

    @Test
    fun `K5 снимок различает номер оболочки и версию содержимого`() {
        val snapshot = ApkPolicy.snapshotModel(
            installedCode = 1287,
            installedVersion = "1.0.1287",
            contentVersion = "1.17.78",
            contentBuild = "b1278",
            storedLatest = 1287,
            record = record(1287),
            ready = null,
            state = "none",
            message = "",
        )
        assertEquals(1287, snapshot.shellCode)
        assertEquals("1.0.1287", snapshot.shellVersion)
        assertEquals("1.17.78", snapshot.contentVersion)
        assertEquals("b1278", snapshot.contentBuild)
    }
}
