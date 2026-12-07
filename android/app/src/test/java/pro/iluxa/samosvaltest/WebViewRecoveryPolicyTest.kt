package pro.iluxa.samosvaltest

import org.junit.Assert.assertEquals
import org.junit.Test

class WebViewRecoveryPolicyTest {
    private val policy = WebViewRecoveryPolicy()

    @Test
    fun `fresh heartbeat waits`() {
        assertEquals(
            WebViewRecoveryPolicy.Decision.WAIT,
            policy.evaluate(nowMillis = 10_000, pageLoaded = true, activityForeground = true,
                lastHeartbeatMillis = 9_000, lastAutomaticRecoveryMillis = null)
        )
    }

    @Test
    fun `page that never reported a heartbeat is not treated as hung`() {
        // Дефект, найденный на телефоне 07.12.2026: onPageFinished подставлял
        // отметку heartbeat, и комплект без heartbeat (собранный раньше)
        // объявлялся зависшим на живой странице. Пока страница ни разу не
        // отозвалась, решение обязано оставаться WAIT.
        assertEquals(
            WebViewRecoveryPolicy.Decision.WAIT,
            policy.evaluate(nowMillis = 600_000, pageLoaded = true, activityForeground = true,
                lastHeartbeatMillis = null, lastAutomaticRecoveryMillis = null)
        )
    }

    @Test
    fun `offline does not alter stale foreground decision`() {
        // Connectivity is deliberately not an input: an offline network cannot trigger this policy.
        assertEquals(
            WebViewRecoveryPolicy.Decision.RELOAD,
            policy.evaluate(nowMillis = 40_000, pageLoaded = true, activityForeground = true,
                lastHeartbeatMillis = 0, lastAutomaticRecoveryMillis = null)
        )
    }

    @Test
    fun `stale heartbeat waits while activity is in background`() {
        assertEquals(
            WebViewRecoveryPolicy.Decision.WAIT,
            policy.evaluate(nowMillis = 40_000, pageLoaded = true, activityForeground = false,
                lastHeartbeatMillis = 0, lastAutomaticRecoveryMillis = null)
        )
    }

    @Test
    fun `stale foreground heartbeat allows one reload`() {
        assertEquals(
            WebViewRecoveryPolicy.Decision.RELOAD,
            policy.evaluate(nowMillis = 40_000, pageLoaded = true, activityForeground = true,
                lastHeartbeatMillis = 0, lastAutomaticRecoveryMillis = null)
        )
    }

    @Test
    fun `stale heartbeat in recovery cooldown shows manual recovery`() {
        assertEquals(
            WebViewRecoveryPolicy.Decision.SHOW_RECOVERY,
            policy.evaluate(nowMillis = 40_000, pageLoaded = true, activityForeground = true,
                lastHeartbeatMillis = 0, lastAutomaticRecoveryMillis = 20_000)
        )
    }

    @Test
    fun `stale heartbeat after cooldown allows a new cycle`() {
        assertEquals(
            WebViewRecoveryPolicy.Decision.RELOAD,
            policy.evaluate(nowMillis = 100_000, pageLoaded = true, activityForeground = true,
                lastHeartbeatMillis = 0, lastAutomaticRecoveryMillis = 20_000)
        )
    }

    @Test
    fun `first renderer crash allows one automatic recovery`() {
        assertEquals(
            WebViewRecoveryPolicy.Decision.RELOAD,
            policy.evaluateRendererCrash(nowMillis = 10_000, lastAutomaticRecoveryMillis = null)
        )
    }

    @Test
    fun `repeated renderer crash in cooldown requires manual recovery`() {
        assertEquals(
            WebViewRecoveryPolicy.Decision.SHOW_RECOVERY,
            policy.evaluateRendererCrash(nowMillis = 40_000, lastAutomaticRecoveryMillis = 20_000)
        )
    }

    @Test
    fun `renderer crash after cooldown starts a new cycle`() {
        assertEquals(
            WebViewRecoveryPolicy.Decision.RELOAD,
            policy.evaluateRendererCrash(nowMillis = 100_000, lastAutomaticRecoveryMillis = 20_000)
        )
    }
}
