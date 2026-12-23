package com.nightloch.core

import com.google.gson.JsonObject
import java.io.File
import java.time.Instant

/** Keeps each disable notice until the Worker acknowledges it. */
class DeviceAdminReports(private val probe: PhoneProbe, private val file: File) {
    private val deliveryLock = Any()
    private var loaded: List<Instant>? = null
    private val pending: List<Instant>
        get() = loaded ?: (if (file.isFile) file.readLines().map(Instant::parse) else emptyList()).also {
            loaded = it
        }

    @Synchronized
    fun recordDisabled() {
        save(pending + probe.now())
    }

    fun sendPending(phone: PhoneEnrollment, submit: (WireRequest) -> Boolean): Boolean {
        synchronized(deliveryLock) {
            while (true) {
                val observedAt = synchronized(this) { pending.firstOrNull() } ?: return true
                val body = JsonObject().apply {
                    addProperty("kind", "device-admin-disabled")
                    addProperty("macName", phone.phoneName)
                    addProperty("timestamp", observedAt.toString())
                }
                val request = WireRequest.signed(
                    "/v1/device-admin-disabled", body.toString(), probe.now().epochSecond, phone.signingKey, phone.phoneId,
                )
                if (!submit(request)) return false
                synchronized(this) { save(pending.drop(1)) }
            }
        }
    }

    private fun save(next: List<Instant>) {
        file.writeAtomically(next.joinToString("\n"))
        loaded = next
    }
}
