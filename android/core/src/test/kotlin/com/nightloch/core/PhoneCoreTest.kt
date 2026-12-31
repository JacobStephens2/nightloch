package com.nightloch.core

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.time.Instant
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit.SECONDS

class PhoneCoreTest {
    @get:Rule
    val storage = TemporaryFolder()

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
    fun deviceAdminDisableReportsAtOnceAndTheNextHeartbeatSaysOff() {
        val probe = FakePhoneProbe()
        val core = PhoneCore(probe)
        val reports = DeviceAdminQueue(probe, File(storage.root, "device-admin"))
        assertNotNull(core.heartbeatIfDue(phone))

        probe.deviceAdminEnabled = false
        reports.recordDisabled()
        val submitted = mutableListOf<WireRequest>()
        assertTrue(reports.sendPending(phone) {
            submitted += it
            true
        })

        val notice = submitted.single()
        assertEquals("/v1/device-admin-disabled", notice.path)
        assertEquals(contract("device-admin-disabled"), JsonParser.parseString(notice.body))
        assertEquals("1797346800", notice.headers["X-Nightloch-Timestamp"])
        assertEquals("pocket-id", notice.headers["X-Nightloch-Mac-Id"])
        assertNull(core.heartbeatIfDue(phone))

        probe.elapsedMillis += 300_000
        val heartbeat = core.heartbeatIfDue(phone)!!
        val expected = contract("heartbeat-phone").apply {
            addProperty("deviceAdminEnabled", false)
            addProperty("uptimeSeconds", 3900)
        }
        assertEquals(expected, JsonParser.parseString(heartbeat.body))
    }

    @Test
    fun deviceAdminDisableSurvivesAProcessRestartAndUsesAFreshSignatureOnReconnect() {
        val probe = FakePhoneProbe()
        val file = File(storage.root, "device-admin")
        val offline = DeviceAdminQueue(probe, file)
        probe.deviceAdminEnabled = false
        offline.recordDisabled()
        val attempt = runCatching {
            offline.sendPending(phone) { throw IOException("Worker unreachable") }
        }
        assertEquals("Worker unreachable", attempt.exceptionOrNull()?.message)

        probe.observedAt = probe.observedAt.plusSeconds(600)
        val reconnected = DeviceAdminQueue(probe, file)
        val submitted = mutableListOf<WireRequest>()
        assertFalse(reconnected.sendPending(phone) {
            submitted += it
            false
        })
        val retry = submitted.single()
        assertEquals(contract("device-admin-disabled"), JsonParser.parseString(retry.body))
        assertEquals("1797347400", retry.headers["X-Nightloch-Timestamp"])
        assertTrue(reconnected.sendPending(phone) {
            assertEquals(retry, it)
            true
        })
        assertTrue(DeviceAdminQueue(probe, file).sendPending(phone) { error("Report already accepted") })
    }

    @Test
    fun deviceAdminReactivationSeparatesTwoOfflineDisableNotices() {
        val probe = FakePhoneProbe()
        val file = File(storage.root, "device-admin")
        val offline = DeviceAdminQueue(probe, file)

        probe.deviceAdminEnabled = false
        offline.recordDisabled()
        probe.observedAt = Instant.parse("2026-12-15T15:00:02Z")
        probe.deviceAdminEnabled = true
        offline.recordEnabled()
        probe.observedAt = Instant.parse("2026-12-15T15:00:04Z")
        probe.deviceAdminEnabled = false
        offline.recordDisabled()

        probe.observedAt = Instant.parse("2026-12-15T15:10:00Z")
        val submitted = mutableListOf<WireRequest>()
        assertTrue(DeviceAdminQueue(probe, file).sendPending(phone) {
            submitted += it
            true
        })

        assertEquals(3, submitted.size)
        val (firstNotice, recoveryHeartbeat, secondNotice) = submitted
        assertEquals(
            listOf("/v1/device-admin-disabled", "/v1/heartbeat", "/v1/device-admin-disabled"),
            submitted.map { it.path },
        )
        assertEquals(contract("device-admin-disabled"), JsonParser.parseString(firstNotice.body))
        val recovery = contract("heartbeat-phone").apply {
            addProperty("timestamp", "2026-12-15T15:00:02Z")
            addProperty("deviceAdminObservationOnly", true)
        }
        assertEquals(recovery, JsonParser.parseString(recoveryHeartbeat.body))
        val disabledAgain = contract("device-admin-disabled").apply { addProperty("timestamp", "2026-12-15T15:00:04Z") }
        assertEquals(disabledAgain, JsonParser.parseString(secondNotice.body))
    }

    @Test
    fun disableNoticeIsSentWhenAnEarlierActivationHeartbeatFails() {
        val probe = FakePhoneProbe()
        val queue = DeviceAdminQueue(probe, File(storage.root, "device-admin"))
        queue.recordEnabled()
        probe.observedAt = probe.observedAt.plusSeconds(2)
        probe.deviceAdminEnabled = false
        queue.recordDisabled()
        val attempted = mutableListOf<String>()
        queue.sendPending(phone) { request ->
            attempted += request.path
            request.path == "/v1/device-admin-disabled"
        }
        assertTrue(
            "Reachable disable route was never attempted. Tried: " + attempted,
            "/v1/device-admin-disabled" in attempted,
        )
    }

    @Test
    fun immediateDisableDoesNotWaitForAnInFlightHeartbeat() {
        val probe = FakePhoneProbe()
        val queue = DeviceAdminQueue(probe, File(storage.root, "device-admin"))
        queue.recordEnabled()
        val heartbeatStarted = CountDownLatch(1)
        val finishHeartbeat = CountDownLatch(1)
        val retries = Executors.newSingleThreadExecutor()
        try {
            val retry = retries.submit<Boolean> {
                queue.sendPending(phone) {
                    assertEquals("/v1/heartbeat", it.path)
                    heartbeatStarted.countDown()
                    assertTrue(finishHeartbeat.await(5, SECONDS))
                    true
                }
            }
            assertTrue(heartbeatStarted.await(5, SECONDS))
            val observedAt = queue.recordDisabled(reserveForImmediateDelivery = true)
            assertTrue(queue.sendDisabled(observedAt, phone) {
                assertEquals("/v1/device-admin-disabled", it.path)
                assertEquals(contract("device-admin-disabled"), JsonParser.parseString(it.body))
                true
            })
            queue.releaseImmediateNotice(observedAt)
            assertFalse(retry.isDone)
            finishHeartbeat.countDown()
            assertTrue(retry.get(5, SECONDS))
        } finally {
            finishHeartbeat.countDown()
            retries.shutdownNow()
        }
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

internal class FakePhoneProbe : PhoneProbe {
    var elapsedMillis = 3_600_000L
    var awakeMillis = 3_600_000L
    var boot = 1
    var network = true
    var stop = LastStop()
    var deviceAdminEnabled = true
    var observedAt: Instant = Instant.parse("2026-12-15T15:00:00Z")

    override fun elapsedRealtimeMillis() = elapsedMillis
    override fun now() = observedAt
    override fun uptimeMillis() = awakeMillis
    override fun hasNetwork() = network
    override fun lastStop() = stop
    override fun bootCount() = boot
    override fun changedPackages(since: Int): PackageChanges? = null
    override fun appFacts(packageName: String) = existingApps().firstOrNull { it.facts.packageName == packageName }?.facts

    override fun heartbeatSnapshot() = PhoneSnapshot(
        observedAt = now(),
        uptimeSeconds = elapsedMillis / 1_000,
        agentVersion = "1.0.0",
        deviceAdminEnabled = deviceAdminEnabled,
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
