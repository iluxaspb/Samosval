package pro.iluxa.samosvaltest

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Адрес файла обновления в version.json относительный («/apk/…»).
 * `URL("/apk/…")` падает с MalformedURLException, и из-за этого обновление APK
 * не приходило вовсе (версия 1.17.90). Здесь закреплено правило: любой адрес
 * без схемы склеивается с адресом сервера.
 */
class ApkUpdaterUrlTest {

    @Test
    fun `относительный адрес склеивается с адресом сервера`() {
        assertEquals(
            "https://samosval-test.iluxa.pro/apk/samosval-test-1258.apk",
            ApkUpdater.resolveUrl("/apk/samosval-test-1258.apk")
        )
    }

    @Test
    fun `адрес без ведущего слеша тоже склеивается`() {
        assertEquals(
            "https://samosval-test.iluxa.pro/apk/samosval-test-1258.apk",
            ApkUpdater.resolveUrl("apk/samosval-test-1258.apk")
        )
    }

    @Test
    fun `полный адрес не меняется`() {
        val absolute = "https://cdn.example.test/apk/samosval-test-1258.apk"
        assertEquals(absolute, ApkUpdater.resolveUrl(absolute))
    }

    @Test
    fun `пустой адрес остаётся пустым`() {
        assertEquals("", ApkUpdater.resolveUrl("   "))
    }

    @Test
    fun `лишние слеши не удваиваются`() {
        assertEquals(
            "https://samosval-test.iluxa.pro/apk/x.apk",
            ApkUpdater.resolveUrl("//apk/x.apk", "https://samosval-test.iluxa.pro/")
        )
    }
}
