package pro.iluxa.samosvaltest

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/** Статус установки APK (диагностика в журнале оболочки). */
class ApkInstallReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        val status = intent.getIntExtra("status", -1)
        Log.i("ApkInstall", "install status=$status")
    }
}
