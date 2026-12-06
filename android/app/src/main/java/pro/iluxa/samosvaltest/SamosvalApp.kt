package pro.iluxa.samosvaltest

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Build

class SamosvalApp : Application() {
    override fun onCreate() {
        super.onCreate()
        createChannels()
    }

    private fun createChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = getSystemService(NotificationManager::class.java)
        // Служба связи: постоянное уведомление низкого приоритета.
        nm.createNotificationChannel(
            NotificationChannel(
                CHANNEL_SERVICE, getString(R.string.notify_channel_name),
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = getString(R.string.notify_channel_desc)
                setShowBadge(false)
            }
        )
        // События: обычные уведомления со звуком.
        nm.createNotificationChannel(
            NotificationChannel(
                CHANNEL_EVENTS, getString(R.string.notify_channel_name),
                NotificationManager.IMPORTANCE_DEFAULT
            ).apply { description = getString(R.string.notify_channel_desc) }
        )
    }

    companion object {
        const val CHANNEL_SERVICE = "samosval-service"
        const val CHANNEL_EVENTS = "samosval-events"
    }
}
