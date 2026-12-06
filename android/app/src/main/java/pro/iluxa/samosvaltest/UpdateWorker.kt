package pro.iluxa.samosvaltest

import android.content.Context
import android.util.Log
import androidx.work.Worker
import androidx.work.WorkerParameters

/**
 * Фоновая проверка обновлений: скачивает новый комплект, проверяет SHA-256 и
 * переключает его. Применяется при следующем запуске приложения.
 */
class UpdateWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {
    override fun doWork(): Result {
        val result = BundleManager.checkAndUpdate(applicationContext)
        Log.i("UpdateWorker", "bundle check: $result")
        // Оболочку (APK) проверяем отдельно. Наличие новой версии обязано быть
        // видимым (решение владельца 06.12.2026): уведомление одно, не звенит
        // повторно, а страница дополнительно показывает своё окно с кнопкой.
        runCatching {
            val state = ApkUpdater.checkAndOffer(applicationContext)
            Log.i("UpdateWorker", "apk check: $state")
        }
        return when (result) {
            is BundleManager.Result.Failed -> Result.retry()
            else -> Result.success()
        }
    }
}
