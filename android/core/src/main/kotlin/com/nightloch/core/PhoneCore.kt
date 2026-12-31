package com.nightloch.core

import com.google.gson.JsonArray
import com.google.gson.JsonNull
import com.google.gson.JsonObject
import java.time.Instant

internal const val HEARTBEAT_PATH = "/v1/heartbeat"

interface PhoneProbe {
    fun existingApps(): List<ExistingApp>
    fun appFacts(packageName: String): AppFacts?
    fun changedPackages(since: Int): PackageChanges?
    fun bootCount(): Int
    fun now(): Instant
    /** Time since startup, including sleep. */
    fun elapsedRealtimeMillis(): Long
    /** Time since startup, not counting sleep. */
    fun uptimeMillis(): Long
    /** Whether the Phone has any network connection, even one that Nightloch can't use. */
    fun hasNetwork(): Boolean
    fun lastStop(): LastStop
    fun heartbeatSnapshot(): PhoneSnapshot
}

data class AppFacts(
    val packageName: String,
    val displayName: String? = null,
    val opensWebLinks: Boolean? = null,
    val installSource: String? = null,
    val signingCertificateFingerprint: String? = null,
)

data class ExistingApp(val facts: AppFacts, val enabled: Boolean)

data class PackageChanges(val nextSequence: Int, val packageNames: Set<String>)

data class WebLinkHandler(
    val exported: Boolean,
    val requiresPermission: Boolean,
    val restrictsUri: Boolean,
) {
    val opensAnyWebLink: Boolean
        get() = exported && !requiresPermission && !restrictsUri
}

/** What Android and Nightloch know about why checks stopped and started again. */
data class LastStop(
    /** When Nightloch last saw the Phone shutting down. It may be from an earlier startup. */
    val shutdownAt: Instant? = null,
    /** When Android says that Nightloch's earlier processes ended. */
    val exitsAt: List<Instant> = emptyList(),
    /** Android started Nightloch because the Phone was unlocked for the first time since startup. */
    val startedAtUnlock: Boolean = false,
)

data class MonitorReading(val healthy: Boolean, val changedAt: Instant)

data class PhoneSnapshot(
    val observedAt: Instant,
    val uptimeSeconds: Long,
    val agentVersion: String,
    val nightlochBatteryExempt: Boolean,
    val deviceAdminEnabled: Boolean? = null,
    val everAccountableInstalled: MonitorReading? = null,
    val everAccountableAccessibilityEnabled: MonitorReading? = null,
    val separateSpacePresent: Boolean? = null,
)

class PhoneEnrollment(val phoneName: String, val phoneId: String, val signingKey: String)

class PhoneCore(private val probe: PhoneProbe, private val clocks: ClockLedger? = null) {
    private var heartbeatDueAt = 0L

    fun enroll(code: String, phoneName: String, existingApps: List<ExistingApp> = probe.existingApps()): WireRequest {
        val body = JsonObject().apply {
            addProperty("code", code.trim())
            addProperty("kind", "phone")
            addProperty("macName", phoneName)
            add("existingApps", JsonArray().apply {
                existingApps.forEach { app ->
                    add(JsonObject().apply {
                        addProperty("packageName", app.facts.packageName)
                        addProperty("displayName", app.facts.displayName)
                        addProperty("opensWebLinks", app.facts.opensWebLinks)
                        addProperty("enabled", app.enabled)
                    })
                }
            })
        }
        return WireRequest("/v1/enroll", body.toString())
    }

    fun millisUntilHeartbeat(): Long = (heartbeatDueAt - probe.elapsedRealtimeMillis()).coerceAtLeast(0)

    fun heartbeatIfDue(phone: PhoneEnrollment): WireRequest? {
        val now = probe.elapsedRealtimeMillis()
        if (now < heartbeatDueAt) return null
        heartbeatDueAt = now + HEARTBEAT_INTERVAL_MILLIS

        val snapshot = probe.heartbeatSnapshot()
        val body = snapshot.toHeartbeatBody().apply {
            addProperty("macName", phone.phoneName)
            clocks?.let { add("clocks", it.reading()) }
        }
        return WireRequest.signed(
            HEARTBEAT_PATH, body.toString(), snapshot.observedAt.epochSecond, phone.signingKey, phone.phoneId,
        )
    }

    private companion object {
        const val HEARTBEAT_INTERVAL_MILLIS = 5 * 60 * 1_000L
    }
}

internal fun PhoneSnapshot.toHeartbeatBody() = JsonObject().apply {
    addProperty("kind", "heartbeat")
    addProperty("agentVersion", agentVersion)
    addProperty("timestamp", observedAt.toString())
    addProperty("uptimeSeconds", uptimeSeconds)
    deviceAdminEnabled?.let { addProperty("deviceAdminEnabled", it) }
    add("monitors", JsonObject().apply {
        everAccountableInstalled?.let { add("everAccountableInstalled", it.toJson()) }
        everAccountableAccessibilityEnabled?.let { add("everAccountableAccessibilityEnabled", it.toJson()) }
        addProperty("nightlochBatteryExempt", nightlochBatteryExempt)
        separateSpacePresent?.let { addProperty("separateSpacePresent", it) }
    })
    add("relayListVersion", JsonNull.INSTANCE)
    add("activeDetections", JsonArray())
}

private fun MonitorReading.toJson() = JsonObject().apply {
    addProperty("healthy", healthy)
    addProperty("changedAt", changedAt.toString())
}
