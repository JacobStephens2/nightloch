package com.nightloch.core

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.time.Instant

class ClockLedgerTest {
    @get:Rule
    val storage = TemporaryFolder()

    private val probe = FakePhoneProbe()
    private val file get() = File(storage.root, "clock-ledger.json")
    private val phone = PhoneEnrollment("Pocket", "pocket-id", "synthetic-signing-key")

    @Test
    fun everyPhoneCaseInTheContract() {
        val cases = JsonParser.parseString(File("contracts/clock-ledger-cases.json").readText()).asJsonArray
            .map { it.asJsonObject }.filter { it["device"]?.asString != "mac" }
        assertTrue(cases.any { it["device"]?.asString == "phone" })
        for (case in cases) {
            file.delete()
            var ledger = ClockLedger(probe, file)
            probe.moveTo(case.getAsJsonObject("start"))
            ledger.tick()
            for (step in case.getAsJsonArray("steps").map { it.asJsonObject }) {
                step.getAsJsonObject("restart")?.let {
                    probe.moveTo(it)
                    ledger = ClockLedger(probe, file)
                }
                step.getAsJsonObject("tick")?.let { probe.moveTo(it) }
                ledger.tick()
            }
            assertEquals(case["name"].asString, case["totals"], ledger.reading()["totals"])
        }
    }

    @Test
    fun heartbeatMatchesThePhoneClocksContract() {
        startAt(boot = 42)
        val ledger = ledger("0B9C6E5A-7D14-4F0E-8C3A-5E6F70819203")
        ledger.tick()
        repeat(90) { pass(ledger, awake = 30) }
        probe.network = false
        repeat(10) { pass(ledger, awake = 30) }
        pass(asleep = 600)
        probe.observedAt = Instant.parse("2026-12-15T15:00:00Z")

        val request = PhoneCore(probe, ledger).heartbeatIfDue(phone)!!

        assertEquals(contract("heartbeat-phone-clocks"), JsonParser.parseString(request.body))
    }

    @Test
    fun heartbeatIncludesTheTimeSinceTheLastTick() {
        startAt(boot = 42)
        val ledger = ledger("ledger")
        ledger.tick()
        pass(awake = 20)
        assertEquals(20, clocks(PhoneCore(probe, ledger)).total("online"))
    }

    @Test
    fun heartbeatAfterARestartCarriesTheSameLedgerOn() {
        startAt(boot = 42)
        val ledger = ledger("first")
        ledger.tick()
        repeat(4) { pass(ledger, awake = 25) }
        pass(awake = 180, asleep = 700)

        val clocks = clocks(PhoneCore(probe, ledger("second")))

        assertEquals("first", clocks["ledgerId"].asString)
        assertEquals(100, clocks.total("online"))
        assertEquals(180, clocks.total("stopped"))
        assertEquals(700, clocks.total("asleep"))
        assertEquals(280, clocks["awakeSeconds"].asLong)
        assertEquals(980, clocks["elapsedSeconds"].asLong)
    }

    @Test
    fun partsOfASecondAreKeptAcrossTicksAndRestarts() {
        startAt(boot = 42)
        ledger("first").tick()
        val ledger = ledger("second")
        ledger.tick()
        repeat(10) {
            probe.awakeMillis += 900
            probe.elapsedMillis += 900
            ledger.tick()
        }
        assertEquals(9, ledger("third").reading().total("online"))
    }

    @Test
    fun anUnusableFileBeginsANewLedger() {
        startAt(boot = 42)
        for (contents in listOf(
            "", "not json", "[]", "{}", """{"ledgerId":"old","last":{"boot":42},"totals":{}}""",
            """{"ledgerId":"old","last":{"boot":42,"awake":0,"elapsed":0,"wall":0},"totals":{"online":5}}""",
        )) {
            file.writeText(contents)
            val ledger = ledger("new")
            val clocks = ledger.reading()
            assertEquals(contents, "new", clocks["ledgerId"].asString)
            assertTrue(contents, clocks.getAsJsonObject("totals").entrySet().all { it.value.asLong == 0L })
            // The new ledger is saved, so the next process carries it on.
            assertEquals(contents, "new", ledger("newer").reading()["ledgerId"].asString)
        }
    }

    @Test
    fun aNewLedgerGetsItsOwnRandomId() {
        val first = ClockLedger(probe, file).reading()["ledgerId"].asString
        file.delete()
        assertNotEquals(first, ClockLedger(probe, file).reading()["ledgerId"].asString)
    }

    @Test
    fun readingsContinueWhenTheFileCannotBeSaved() {
        startAt(boot = 42)
        val ledger = ClockLedger(probe, File(storage.root, "missing/clock-ledger.json"))
        ledger.tick()
        pass(ledger, awake = 30)
        assertEquals(30, ledger.reading().total("online"))
    }

    @Test
    fun anExitFromBeforeTheLastCheckOrAfterStartupDoesNotTurnAFlatBatteryIntoAStop() {
        startAt(boot = 42)
        val updatedAt = probe.observedAt
        pass(awake = 2)
        ledger("first").tick()
        val lastCheck = probe.observedAt

        startAt(boot = 43, wall = lastCheck.plusSeconds(3600))
        pass(awake = 60)
        probe.stop = LastStop(exitsAt = listOf(updatedAt, probe.observedAt.minusSeconds(5)))

        val clocks = ledger("second").reading()
        assertEquals(3660, clocks.total("poweredOff"))
        assertEquals(0, clocks.total("stopped"))
    }

    @Test
    fun aShutdownNotedBeforeAnEarlierStartupIsIgnored() {
        startAt(boot = 42)
        val oldShutdown = probe.observedAt.minusSeconds(30)
        pass(awake = 20)
        ledger("first").tick()
        val lastCheck = probe.observedAt

        startAt(boot = 43, wall = lastCheck.plusSeconds(3600))
        probe.stop = LastStop(shutdownAt = oldShutdown, exitsAt = listOf(lastCheck))

        assertEquals(3600, ledger("second").reading().total("stopped"))
    }

    @Test
    fun androidRestartingWithoutThePhoneCountsOnlyTheTimeSinceTheLastCheck() {
        startAt(boot = 42)
        val ledger = ledger("first")
        ledger.tick()
        repeat(200) { pass(ledger, awake = 30) }

        // The boot count goes up, but neither clock starts again.
        probe.boot = 43
        pass(awake = 90, asleep = 10)
        val clocks = ledger("second").reading()

        assertEquals(6000, clocks.total("online"))
        assertEquals(100, clocks.total("poweredOff"))
        assertEquals(0, clocks.total("stopped"))
        assertEquals(0, clocks.total("asleep"))
    }

    @Test
    fun aStopOnAPhoneIsTimedFromWhenAndroidSaysNightlochEnded() {
        for (stoppedMillis in listOf(45_000L, 59_001L, 60_000L, 60_001L, 60_999L, 61_000L)) {
            assertEquals((stoppedMillis + 999) / 1_000, stoppedAfter(stoppedMillis))
        }
    }

    @Test
    fun moreThanOneExitSinceTheLastCheckLeavesTheWholeGapStopped() {
        assertEquals(69, stoppedAfter(45_000, otherExitMillisAgo = 10_000))
        // One from before the last check is an earlier process.
        assertEquals(45, stoppedAfter(45_000, otherExitMillisAgo = 70_000))
    }

    /** Nightloch runs for 24 seconds after its last check and is then stopped. */
    private fun stoppedAfter(stoppedMillis: Long, otherExitMillisAgo: Long? = null): Long {
        file.delete()
        startAt(boot = 42)
        ledger("ledger").tick()
        pass(awake = 24)
        val exit = probe.observedAt
        probe.awakeMillis += stoppedMillis
        probe.elapsedMillis += stoppedMillis
        probe.observedAt = exit.plusMillis(stoppedMillis)
        probe.stop = LastStop(exitsAt = listOfNotNull(otherExitMillisAgo?.let(probe.observedAt::minusMillis), exit))
        return ledger("unused").reading().total("stopped")
    }

    private fun ledger(newId: String) = ClockLedger(probe, file) { newId }

    private fun startAt(boot: Int, wall: Instant = probe.observedAt) {
        probe.boot = boot
        probe.awakeMillis = 0
        probe.elapsedMillis = 0
        probe.observedAt = wall
    }

    private fun pass(ledger: ClockLedger? = null, awake: Long = 0, asleep: Long = 0) {
        probe.awakeMillis += awake * 1_000
        probe.elapsedMillis += (awake + asleep) * 1_000
        probe.observedAt = probe.observedAt.plusSeconds(awake + asleep)
        ledger?.tick()
    }

    private fun clocks(core: PhoneCore): JsonObject =
        JsonParser.parseString(core.heartbeatIfDue(phone)!!.body).asJsonObject.getAsJsonObject("clocks")

    private fun JsonObject.total(name: String) = getAsJsonObject("totals")[name].asLong

    private fun contract(name: String): JsonObject =
        JsonParser.parseString(File("contracts/$name.json").readText()).asJsonObject

    /** The contract names its first startup "A" and the Phone's next one "7". */
    private fun FakePhoneProbe.moveTo(reading: JsonObject) {
        boot = reading["boot"].asString.toIntOrNull() ?: 6
        awakeMillis = reading["awake"].asLong * 1_000
        elapsedMillis = reading["elapsed"].asLong * 1_000
        observedAt = Instant.ofEpochSecond(reading["wall"].asLong)
        network = reading["network"]?.asBoolean ?: true
        stop = LastStop(
            shutdownAt = reading.getAsJsonArray("power")?.map { it.asJsonObject }
                ?.lastOrNull { it["kind"].asString == "shutdown" }?.let { Instant.ofEpochSecond(it["at"].asLong) },
            exitsAt = listOfNotNull(reading["exitAt"]?.let { Instant.ofEpochSecond(it.asLong) }),
            startedAtUnlock = reading["startedAtUnlock"]?.asBoolean ?: false,
        )
    }
}
