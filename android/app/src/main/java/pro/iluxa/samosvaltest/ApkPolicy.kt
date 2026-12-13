package pro.iluxa.samosvaltest

/**
 * Чистая политика обновления оболочки APK: без android.*, сети и Robolectric.
 *
 * План аудита 106, п.8: номер оболочки и версия веб-содержимого — разные вещи.
 * После отката содержимого сервер может сообщить 1278, хотя одобренная
 * оболочка — 1287. Поэтому:
 *  - «последняя версия» только растёт (`approvedCode`), откат записи её не
 *    уменьшает;
 *  - скачанный файл считается готовым, только если совпал с одобренной
 *    записью по номеру и SHA-256 (адрес уже проверен сервером);
 *  - подпись версии берётся из записи, а не синтезируется как «1.0.<код>»;
 *  - снимок состояния отдельно отдаёт номер оболочки и версию содержимого.
 *
 * Решения — чистые функции: их проверяет `ApkPolicyTest` в обычной JVM, где
 * нет ни Gradle-плагина Android, ни телефона.
 */
object ApkPolicy {

    /** Одобренная сервером запись об APK из version.json. */
    data class Record(
        val code: Int,
        val version: String,
        val url: String,
        val sha256: String,
    )

    /** Что уже скачано на телефон: номер, SHA-256 файла и его наличие. */
    data class Ready(
        val code: Int,
        val sha256: String,
        val fileExists: Boolean,
    )

    sealed class Decision {
        /** Предлагать нечего: сервер молчит или установлена та же/более новая версия. */
        data class None(val message: String) : Decision()

        /** Запись испорчена: нет адреса или SHA-256. */
        data class Error(val message: String) : Decision()

        /**
         * Нужно скачать файл. [discard] — прежний скачанный файл, который не
         * совпал с одобренной записью и должен быть удалён.
         */
        data class Download(val record: Record, val discard: ApkPolicy.Ready?) : Decision()

        /** Файл уже скачан и совпадает с одобренной записью. */
        data class Ready(val record: Record) : Decision()
    }

    /**
     * «Последняя известная версия» только растёт. После отката содержимого
     * сервер присылает меньший номер — он не должен затирать 1287.
     */
    fun approvedCode(stored: Int, remote: Int): Int = maxOf(stored, remote)

    /** Подпись версии: из записи, и только при её отсутствии — «1.0.<код>». */
    fun versionLabel(code: Int, version: String): String {
        val value = version.trim()
        if (value.isNotEmpty()) return value
        return if (code > 0) "1.0.$code" else "?"
    }

    fun decide(installed: Int, record: Record?, ready: Ready?): Decision {
        if (record == null) {
            return Decision.None("Сервер не сообщает о версии приложения")
        }
        // Содержимое откатили, а оболочка на телефоне новее — ничего не предлагаем.
        if (record.code <= installed) {
            return Decision.None("Установлена последняя версия")
        }
        if (record.url.isBlank() || record.sha256.isBlank()) {
            return Decision.Error("В version.json нет адреса файла обновления")
        }
        val matches = ready != null &&
            ready.code == record.code &&
            ready.sha256.equals(record.sha256, ignoreCase = true) &&
            ready.fileExists
        if (matches) return Decision.Ready(record)
        // Всё, что не совпало с одобренной записью, — устарело и подлежит удалению.
        return Decision.Download(record, ready)
    }

    /**
     * Готовый снимок для страницы: номер оболочки и версия содержимого —
     * раздельно, «последняя версия» не уменьшается, устаревший файл не
     * выдаётся за готовый.
     */
    data class Snapshot(
        val shellCode: Int,
        val shellVersion: String,
        val contentVersion: String,
        val contentBuild: String,
        val latestCode: Int,
        val latestVersion: String?,
        val readyCode: Int?,
        val readyVersion: String?,
        val state: String,
        val message: String,
    )

    fun snapshotModel(
        installedCode: Int,
        installedVersion: String,
        contentVersion: String,
        contentBuild: String,
        storedLatest: Int,
        record: Record?,
        ready: Ready?,
        state: String,
        message: String,
    ): Snapshot {
        val latest = maxOf(storedLatest, record?.code ?: 0)
        val latestVersion = when {
            latest <= 0 -> null
            record != null && record.code == latest -> versionLabel(record.code, record.version)
            else -> versionLabel(latest, "")
        }
        val decision = decide(installedCode, record, ready)
        val readyOk = decision is Decision.Ready
        val effectiveState = if (state == "ready" && !readyOk) "idle" else state
        return Snapshot(
            shellCode = installedCode,
            shellVersion = installedVersion,
            contentVersion = contentVersion,
            contentBuild = contentBuild,
            latestCode = latest,
            latestVersion = latestVersion,
            readyCode = if (readyOk) (decision as Decision.Ready).record.code else null,
            readyVersion = if (readyOk) {
                val approved = (decision as Decision.Ready).record
                versionLabel(approved.code, approved.version)
            } else null,
            state = effectiveState,
            message = message,
        )
    }
}
