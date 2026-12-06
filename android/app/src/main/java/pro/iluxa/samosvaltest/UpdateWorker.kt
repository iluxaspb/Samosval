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
        // Оболочку (APK) проверяем отдельно и ненавязчиво: показываем только если
        // действительно есть новая версия.
        runCatching { ApkUpdater.checkAndOffer(applicationContext, silent = true) }
        return when (result) {
            is BundleManager.Result.Failed -> Result.retry()
            else -> Result.success()
        }
    }
}
