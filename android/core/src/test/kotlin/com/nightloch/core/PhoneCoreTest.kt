package com.nightloch.core

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.File
import java.io.IOException
import java.time.Instant

class PhoneCoreTest {
    @Test
    fun signingVector() {
        val vector = contract("hmac-test-vector")
        val body = vector.get("body").asString
        val timestamp = vector.get("timestamp").asLong
        val request = WireRequest.signed("/v1/ping", body, timestamp, vector.get("key").asString)

        assertEquals(vector.get("signatureHex").asString, request.headers["X-Nightloch-Signature"])
        assertEquals(timestamp.toString(), request.headers["X-Nightloch-Timestamp"])
        assertEquals(body, request.body)

        val enrolled = vector.getAsJsonObject("macHeartbeat")
        val bound = WireRequest.signed(
            "/v1/heartbeat", contract("heartbeat").toString(), enrolled.get("timestamp").asLong,
            enrolled.get("key").asString, enrolled.get("macId").asString,
        )
        assertEquals(enrolled.get("signatureHex").asString, bound.headers["X-Nightloch-Signature"])
        assertEquals(enrolled.get("macId").asString, bound.headers["X-Nightloch-Mac-Id"])
    }

    @Test
    fun enrollmentMatchesPhoneContract() {
        val core = PhoneCore(FakePhoneProbe())
        val request = core.enroll(
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            "Pocket",
        )

        assertEquals("/v1/enroll", request.path)
        assertEquals(emptyMap<String, String>(), request.headers)
        assertEquals(contract("enrollment-phone"), JsonParser.parseString(request.body))
    }

    @Test
    fun heartbeatMatchesPhoneContract() {
        val request = PhoneCore(FakePhoneProbe()).heartbeatIfDue(phone)!!

        assertEquals("/v1/heartbeat", request.path)
        assertEquals(contract("heartbeat-phone"), JsonParser.parseString(request.body))
        assertEquals("1797346800", request.headers["X-Nightloch-Timestamp"])
        assertEquals("pocket-id", request.headers["X-Nightloch-Mac-Id"])
    }

    @Test
    fun nextHeartbeatIsDueInFiveMinutesEvenWhenTheFirstRequestFailed() {
        val probe = FakePhoneProbe()
        val core = PhoneCore(probe)
        val result = runCatching {
            assertNotNull(core.heartbeatIfDue(phone))
            throw IOException("Worker unreachable")
        }
        assertEquals("Worker unreachable", result.exceptionOrNull()?.message)

        probe.elapsedMillis += 299_999
        assertEquals(1L, core.millisUntilHeartbeat())
        assertNull(core.heartbeatIfDue(phone))

        probe.elapsedMillis += 1
        assertNotNull(core.heartbeatIfDue(phone))
        assertEquals(300_000L, core.millisUntilHeartbeat())
        assertNull(core.heartbeatIfDue(phone))
    }

    private fun contract(name: String): JsonObject =
        JsonParser.parseString(File("contracts/$name.json").readText()).asJsonObject

    private val phone = PhoneEnrollment("Pocket", "pocket-id", "synthetic-signing-key")
}

private class FakePhoneProbe : PhoneProbe {
    var elapsedMillis = 3_600_000L

    override fun elapsedRealtimeMillis() = elapsedMillis
    override fun now() = Instant.parse("2026-12-15T15:00:00Z")
    override fun bootCount() = 1
    override fun changedPackages(since: Int): PackageChanges? = null
    override fun appFacts(packageName: String) = existingApps().firstOrNull { it.facts.packageName == packageName }?.facts

    override fun heartbeatSnapshot() = PhoneSnapshot(
        observedAt = now(),
        uptimeSeconds = elapsedMillis / 1_000,
        agentVersion = "1.0.0",
        deviceAdminEnabled = true,
        everAccountableInstalled = MonitorReading(true, Instant.parse("2026-12-14T18:30:00Z")),
        everAccountableAccessibilityEnabled = MonitorReading(true, Instant.parse("2026-12-14T18:35:00Z")),
        nightlochBatteryExempt = true,
        separateSpacePresent = false,
    )

    override fun existingApps() = listOf(
        ExistingApp(AppFacts("com.example.harbor", "Harbor Browser", opensWebLinks = true), enabled = true),
        ExistingApp(AppFacts("com.example.lookout", "Lookout Browser", opensWebLinks = true), enabled = false),
        ExistingApp(AppFacts("com.example.paper", "Paper Notes", opensWebLinks = false), enabled = true),
    )
}
