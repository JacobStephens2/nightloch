package com.nightloch.android

import com.nightloch.core.PhoneEnrollment
import com.nightloch.core.WireRequest
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

internal class EnrollmentRejected(val reason: String) : Exception()

internal class WorkerClient {
    fun enroll(request: WireRequest, phoneName: String): PhoneEnrollment = post(request) { connection ->
        if (connection.responseCode != HttpURLConnection.HTTP_CREATED) {
            val error = connection.errorStream?.bufferedReader()?.use { it.readText() }
            val reason = error?.let { runCatching { JSONObject(it).getString("error") }.getOrNull() }
            if (!reason.isNullOrBlank()) throw EnrollmentRejected(reason)
            throw IOException("Worker did not accept enrollment")
        }
        val response = connection.inputStream.bufferedReader().use { JSONObject(it.readText()) }
        PhoneEnrollment(phoneName, response.getString("macId"), response.getString("signingKey"))
    }

    fun checkIn(request: WireRequest): Boolean = post(request) { it.responseCode == HttpURLConnection.HTTP_OK }

    fun reportAppChange(request: WireRequest): Boolean = post(request) { it.responseCode == HttpURLConnection.HTTP_OK }

    private fun <T> post(request: WireRequest, response: (HttpURLConnection) -> T): T {
        val connection = URL(BuildConfig.WORKER_ORIGIN + request.path).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "POST"
            connection.connectTimeout = 10_000
            connection.readTimeout = 15_000
            connection.instanceFollowRedirects = false
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json")
            request.headers.forEach(connection::setRequestProperty)
            val body = request.body.toByteArray(Charsets.UTF_8)
            connection.setFixedLengthStreamingMode(body.size)
            connection.outputStream.use { it.write(body) }
            return response(connection)
        } finally {
            connection.disconnect()
        }
    }
}
