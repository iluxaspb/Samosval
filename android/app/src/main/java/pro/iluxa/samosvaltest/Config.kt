package pro.iluxa.samosvaltest

/**
 * Единственное место с адресами. Домен тот же, что у API тестового канала:
 * один origin — значит вход, токены, синхронизация и проверка конфликтов
 * работают без правок сервера и без CORS.
 */
object Config {
    const val HOST = "samosval-test.iluxa.pro"
    const val BASE = "https://$HOST/"

    /** Тот же путь, что у PWA: от него зависят pwa.js и префиксы ключей storage.js. */
    const val START_PATH = "index-working-test.html"

    const val VERSION_URL = BASE + "version.json"
    const val MANIFEST_URL = BASE + "working-test/build-manifest.json"
    const val APK_PAGE_URL = BASE + "apk/"

    /** Сколько версий комплекта держим на диске (текущая + предыдущая для отката). */
    const val KEEP_BUNDLES = 2
}
