package pro.iluxa.samosvaltest

/** Pure decision policy for the foreground WebView watchdog. */
class WebViewRecoveryPolicy {
    enum class Decision {
        WAIT,
        RELOAD,
        SHOW_RECOVERY
    }

    /**
     * Uses monotonic millisecond timestamps (for example, SystemClock.elapsedRealtime()).
     * Network connectivity is intentionally not an input: offline alone is not a hang.
     */
    fun evaluate(
        nowMillis: Long,
        pageLoaded: Boolean,
        activityForeground: Boolean,
        lastHeartbeatMillis: Long?,
        lastAutomaticRecoveryMillis: Long?
    ): Decision {
        if (!pageLoaded || !activityForeground || lastHeartbeatMillis == null) {
            return Decision.WAIT
        }

        // A short grace period avoids reloading on ordinary scheduling and rendering delays.
        if (nowMillis - lastHeartbeatMillis < HEARTBEAT_STALE_AFTER_MILLIS) {
            return Decision.WAIT
        }

        val lastRecovery = lastAutomaticRecoveryMillis ?: return Decision.RELOAD
        return if (nowMillis - lastRecovery < AUTOMATIC_RECOVERY_COOLDOWN_MILLIS) {
            Decision.SHOW_RECOVERY
        } else {
            Decision.RELOAD
        }
    }

    /**
     * Renderer crash is a different signal from a stale heartbeat: the page
     * process is already gone, so there is nothing to wait for. One automatic
     * rebuild per cooldown window; a repeat inside the window is manual only.
     */
    fun evaluateRendererCrash(nowMillis: Long, lastAutomaticRecoveryMillis: Long?): Decision {
        val lastRecovery = lastAutomaticRecoveryMillis ?: return Decision.RELOAD
        return if (nowMillis - lastRecovery < AUTOMATIC_RECOVERY_COOLDOWN_MILLIS) {
            Decision.SHOW_RECOVERY
        } else {
            Decision.RELOAD
        }
    }

    companion object {
        /** A missing page heartbeat must persist for 30s before we treat the page as hung. */
        const val HEARTBEAT_STALE_AFTER_MILLIS = 30_000L

        /** After one automatic reload, suppress another for 60s and require manual recovery. */
        const val AUTOMATIC_RECOVERY_COOLDOWN_MILLIS = 60_000L
    }
}
