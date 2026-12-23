package com.nightloch.core

import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

data class WireRequest(val path: String, val body: String, val headers: Map<String, String> = emptyMap()) {
    companion object {
        fun signed(path: String, body: String, timestamp: Long, key: String, macId: String? = null): WireRequest {
            val mac = Mac.getInstance("HmacSHA256")
            mac.init(SecretKeySpec(key.toByteArray(Charsets.UTF_8), "HmacSHA256"))
            val prefix = if (macId == null) "$timestamp." else "mac:$macId.$timestamp."
            mac.update(prefix.toByteArray(Charsets.UTF_8))
            val signature = mac.doFinal(body.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
            val headers = buildMap {
                put("X-Nightloch-Timestamp", timestamp.toString())
                put("X-Nightloch-Signature", signature)
                if (macId != null) put("X-Nightloch-Mac-Id", macId)
            }
            return WireRequest(path, body, headers)
        }
    }
}
