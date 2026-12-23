package com.nightloch.core

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File
import java.time.Instant

/** Keeps disable notices and the enabled Heartbeats that separate them in observation order. */
class DeviceAdminQueue(private val probe: PhoneProbe, private val file: File) {
    private val deliveryLock = Any()
    private val immediate = mutableSetOf<String>()
    private var loaded: List<JsonObject>? = null
    private val pending: List<JsonObject>
        get() = loaded ?: (if (file.isFile) file.readLines().map { JsonParser.parseString(it).asJsonObject } else emptyList()).also {
            loaded = it
        }

    @Synchronized
    fun recordDisabled(reserveForImmediateDelivery: Boolean = false): Instant {
        val observedAt = probe.now()
        val timestamp = observedAt.toString()
        val notice = JsonObject().apply {
            addProperty("kind", DISABLED_KIND)
            addProperty("timestamp", timestamp)
        }
        save(pending + notice)
        if (reserveForImmediateDelivery) immediate.add(timestamp)
        return observedAt
    }

    @Synchronized
    fun recordEnabled() {
        // The callback records the activation even if the live state changes before delivery.
        val heartbeat = probe.heartbeatSnapshot().copy(deviceAdminEnabled = true).toHeartbeatBody()
        save(pending + heartbeat)
    }

    fun sendPending(phone: PhoneEnrollment, submit: (WireRequest) -> Boolean): Boolean {
        synchronized(deliveryLock) {
            val batch = synchronized(this) {
                pending.filterNot { it.isDisableNotice() && it.get("timestamp").asString in immediate }
            }
            batch.forEach { send(it, phone, submit) }
            return synchronized(this) { pending.isEmpty() }
        }
    }

    fun sendDisabled(observedAt: Instant, phone: PhoneEnrollment, submit: (WireRequest) -> Boolean): Boolean {
        val notice = synchronized(this) {
            pending.firstOrNull { it.isDisableNotice() && it.get("timestamp").asString == observedAt.toString() }
        } ?: return true
        return send(notice, phone, submit)
    }

    @Synchronized
    fun releaseImmediateNotice(observedAt: Instant) {
        immediate.remove(observedAt.toString())
    }

    private fun send(item: JsonObject, phone: PhoneEnrollment, submit: (WireRequest) -> Boolean): Boolean {
        val disabled = item.isDisableNotice()
        val path = if (disabled) "/v1/device-admin-disabled" else HEARTBEAT_PATH
        val body = item.deepCopy().apply {
            addProperty("macName", phone.phoneName)
            if (!disabled) addProperty("deviceAdminObservationOnly", true)
        }
        val request = WireRequest.signed(
            path, body.toString(), probe.now().epochSecond, phone.signingKey, phone.phoneId,
        )
        if (!submit(request)) return false
        synchronized(this) { save(pending - item) }
        return true
    }

    private fun save(next: List<JsonObject>) {
        file.writeAtomically(next.joinToString("\n"))
        loaded = next
    }

    private fun JsonObject.isDisableNotice() = get("kind").asString == DISABLED_KIND

    private companion object {
        const val DISABLED_KIND = "device-admin-disabled"
    }
}
