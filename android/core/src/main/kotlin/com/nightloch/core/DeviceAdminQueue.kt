package com.nightloch.core

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File

/** Keeps disable notices and the enabled Heartbeats that separate them in observation order. */
class DeviceAdminQueue(private val probe: PhoneProbe, private val file: File) {
    private val deliveryLock = Any()
    private var loaded: List<JsonObject>? = null
    private val pending: List<JsonObject>
        get() = loaded ?: (if (file.isFile) file.readLines().map { JsonParser.parseString(it).asJsonObject } else emptyList()).also {
            loaded = it
        }

    @Synchronized
    fun recordDisabled() {
        val notice = JsonObject().apply {
            addProperty("kind", "device-admin-disabled")
            addProperty("timestamp", probe.now().toString())
        }
        save(pending + notice)
    }

    @Synchronized
    fun recordEnabled() {
        // The callback records the activation even if the live state changes before delivery.
        val heartbeat = probe.heartbeatSnapshot().copy(deviceAdminEnabled = true).toHeartbeatBody()
        save(pending + heartbeat)
    }

    fun sendPending(phone: PhoneEnrollment, submit: (WireRequest) -> Boolean): Boolean {
        synchronized(deliveryLock) {
            while (true) {
                val item = synchronized(this) { pending.firstOrNull() } ?: return true
                val path = if (item.get("kind").asString == "heartbeat") HEARTBEAT_PATH else "/v1/device-admin-disabled"
                val body = item.deepCopy().apply { addProperty("macName", phone.phoneName) }
                val request = WireRequest.signed(
                    path, body.toString(), probe.now().epochSecond, phone.signingKey, phone.phoneId,
                )
                if (!submit(request)) return false
                synchronized(this) { save(pending.drop(1)) }
            }
        }
    }

    private fun save(next: List<JsonObject>) {
        file.writeAtomically(next.joinToString("\n"))
        loaded = next
    }
}
