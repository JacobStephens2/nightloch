package com.nightloch.core

import com.google.gson.JsonParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.time.Instant

class AppChangesTest {
    @get:Rule val temporary = TemporaryFolder()

    private val phone = PhoneEnrollment("Pocket", "pocket-id", "synthetic-signing-key")
    private val probe = AppChangeProbe()
    private val file get() = File(temporary.root, "changes.json")
    private val notes = AppFacts(
        "com.example.notes", "Paper Notes", false, "Google Play",
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    )

    @Test
    fun liveInstallAndRemovalMatchContracts() {
        val changes = AppChanges(probe, file, changeIds(
            "74d2563a-52ec-4590-8f76-b3977d2d89f1", "e865ec69-7ebd-4fb9-9f91-b265837204ce",
        ))
        changes.reconcile()
        probe.install(notes)
        changes.record(notes.packageName, added = true, replacing = false, archival = false)
        val install = changes.nextRequest(phone)!!
        assertContract("app-change-install", install)
        changes.accept(install)

        probe.time = Instant.parse("2026-12-15T15:10:00Z")
        probe.remove(notes.packageName)
        changes.record(notes.packageName, added = false, replacing = false, archival = false)
        assertContract("app-change-remove", changes.nextRequest(phone)!!)
    }

    @Test
    fun updateIsIgnoredWhileArchiveAndRestoreAreReported() {
        probe.install(notes)
        val changes = AppChanges(probe, file)
        changes.baselineForEnrollment()
        val updatedNotes = notes.copy(displayName = "Paper Notes 2")
        probe.install(updatedNotes)
        changes.record(notes.packageName, added = false, replacing = true, archival = false)
        changes.record(notes.packageName, added = true, replacing = true, archival = false)
        assertNull(changes.nextRequest(phone))

        probe.remove(notes.packageName)
        changes.record(notes.packageName, added = false, replacing = true, archival = true)
        val removal = changes.nextRequest(phone)!!
        val removed = JsonParser.parseString(removal.body).asJsonObject
        assertEquals("remove", removed["action"].asString)
        assertEquals("Paper Notes 2", removed.getAsJsonObject("app")["displayName"].asString)
        changes.accept(removal)

        probe.install(updatedNotes)
        changes.record(notes.packageName, added = true, replacing = true, archival = false)
        val restoration = JsonParser.parseString(changes.nextRequest(phone)!!.body).asJsonObject
        assertEquals("install", restoration["action"].asString)
        assertTrue(restoration["timeExact"].asBoolean)
    }

    @Test
    fun offlineChangeIsRetriedWithTheOriginalIdAndTimeUntilAccepted() {
        val changes = AppChanges(probe, file)
        changes.reconcile()
        probe.install(notes)
        changes.record(notes.packageName, added = true, replacing = false, archival = false)
        val original = changes.nextRequest(phone)!!
        // The Worker was unreachable and never acknowledged this request.
        probe.time = probe.time.plusSeconds(600)
        val restarted = AppChanges(probe, file)
        restarted.reconcile()
        val retry = restarted.nextRequest(phone)!!
        assertEquals(original.body, retry.body)
        assertNotEquals(original.headers["X-Nightloch-Timestamp"], retry.headers["X-Nightloch-Timestamp"])
        restarted.accept(retry)
        assertNull(restarted.nextRequest(phone))

        val nextRestart = AppChanges(probe, file)
        nextRestart.reconcile()
        assertNull(nextRestart.nextRequest(phone))
    }

    @Test
    fun transientAppWhileStoppedIsReportedByPackageNameWithNoExactTime() {
        AppChanges(probe, file).reconcile()
        val weather = AppFacts("com.example.weather", "Weather", false)
        repeat(2) {
            probe.install(weather)
            probe.remove(weather.packageName)
        }
        probe.time = Instant.parse("2026-12-15T15:05:00Z")
        val restarted = AppChanges(probe, file, changeIds("f1e859ef-b642-4fa4-b93a-f9df3e03a233"))
        restarted.reconcile()
        val inferred = restarted.nextRequest(phone)!!
        assertContract("app-change-inferred-install", inferred)
        restarted.accept(inferred)
        assertNull(AppChanges(probe, file).run { reconcile(); nextRequest(phone) })
    }

    @Test
    fun recoveryComparesTheInstalledListAfterAndroidResetsItsChangeSequence() {
        probe.install(notes)
        AppChanges(probe, file).baselineForEnrollment()
        probe.reboot()
        probe.remove(notes.packageName)
        val weather = AppFacts("com.example.weather", "Weather", false)
        probe.install(weather)
        probe.remove(weather.packageName)
        val restarted = AppChanges(probe, file)
        restarted.reconcile()
        val removal = restarted.nextRequest(phone)!!
        val body = JsonParser.parseString(removal.body).asJsonObject
        assertEquals("remove", body["action"].asString)
        assertFalse(body["timeExact"].asBoolean)
        assertEquals("Paper Notes", body.getAsJsonObject("app")["displayName"].asString)
        restarted.accept(removal)
        val transient = JsonParser.parseString(restarted.nextRequest(phone)!!.body).asJsonObject
        assertEquals(weather.packageName, transient.getAsJsonObject("app")["packageName"].asString)
        assertEquals("install", transient["action"].asString)
        assertFalse(transient["timeExact"].asBoolean)
        assertTrue(transient["inferred"].asBoolean)
    }

    @Test
    fun removalBetweenCursorAndSnapshotIsNotInferredAfterRestart() {
        probe.install(notes)
        AppChanges(probe, file).baselineForEnrollment()
        probe.beforeAppList = { probe.remove(notes.packageName) }
        val changes = AppChanges(probe, file)
        changes.reconcile()
        val removal = checkNotNull(changes.nextRequest(phone))
        val body = JsonParser.parseString(removal.body).asJsonObject
        assertEquals("remove", body["action"].asString)
        assertEquals("Paper Notes", body.getAsJsonObject("app")["displayName"].asString)
        changes.accept(removal)

        assertNull(AppChanges(probe, file).run { reconcile(); nextRequest(phone) })
    }

    @Test
    fun removalDuringEnrollmentIsNotInferredOnFirstRun() {
        probe.install(notes)
        probe.beforeAppList = { probe.remove(notes.packageName) }
        val baseline = AppChanges(probe, file).baselineForEnrollment()
        assertTrue(baseline.isEmpty())

        assertNull(AppChanges(probe, file).run { reconcile(); nextRequest(phone) })
    }

    @Test
    fun reportedLiveRemovalIsNotInferredEvenWhenOtherNamesKeepTheCursorBehind() {
        probe.install(notes)
        val changes = AppChanges(probe, file)
        changes.baselineForEnrollment()
        val weather = AppFacts("com.example.weather")
        probe.install(weather)
        probe.remove(weather.packageName)
        probe.remove(notes.packageName)
        changes.record(notes.packageName, added = false, replacing = false, archival = false)
        changes.accept(checkNotNull(changes.nextRequest(phone)))

        val restarted = AppChanges(probe, file)
        restarted.reconcile()
        val bodies = buildList {
            while (true) {
                val request = restarted.nextRequest(phone) ?: break
                add(JsonParser.parseString(request.body).asJsonObject)
                restarted.accept(request)
            }
        }
        assertEquals(
            listOf(weather.packageName),
            bodies.filter { it["inferred"]?.asBoolean == true }.map { it.getAsJsonObject("app")["packageName"].asString },
        )
    }

    @Test
    fun aPackageBroadcastDoesNotAdvancePastAnUndeliveredChange() {
        val changes = AppChanges(probe, file)
        changes.reconcile()
        probe.install(notes)
        val weather = AppFacts("com.example.weather", "Weather", false)
        probe.install(weather)
        probe.remove(weather.packageName)
        changes.record(notes.packageName, added = true, replacing = false, archival = false)
        changes.accept(changes.nextRequest(phone)!!)

        val restarted = AppChanges(probe, file)
        restarted.reconcile()
        val recovered = JsonParser.parseString(restarted.nextRequest(phone)!!.body).asJsonObject
        assertEquals("install", recovered["action"].asString)
        assertEquals(weather.packageName, recovered.getAsJsonObject("app")["packageName"].asString)
        assertFalse(recovered["timeExact"].asBoolean)
        assertTrue(recovered["inferred"].asBoolean)
    }

    @Test
    fun startupRecoveryAndTheBroadcastReportOneInstall() {
        AppChanges(probe, file).baselineForEnrollment()
        val restarted = AppChanges(probe, file)
        probe.install(notes.copy(opensWebLinks = true))
        restarted.reconcile()
        restarted.record(notes.packageName, added = true, replacing = false, archival = false)

        restarted.accept(checkNotNull(restarted.nextRequest(phone)))
        assertNull("One install should produce one App Change", restarted.nextRequest(phone))
    }

    @Test
    fun startupSnapshotAndLiveBroadcastReportOneInstall() {
        AppChanges(probe, file).baselineForEnrollment()
        val restarted = AppChanges(probe, file)
        probe.install(notes)
        restarted.reconcile()
        restarted.record(notes.packageName, added = true, replacing = false, archival = false)

        restarted.accept(restarted.nextRequest(phone)!!)
        assertNull(restarted.nextRequest(phone))
    }

    @Test
    fun olderRemovalDoesNotConsumeLaterTransientChangeForTheSamePackage() {
        probe.install(notes)
        val changes = AppChanges(probe, file)
        changes.baselineForEnrollment()
        probe.remove(notes.packageName)
        probe.install(notes)
        probe.remove(notes.packageName)
        changes.record(notes.packageName, added = false, replacing = false, archival = false)
        changes.accept(changes.nextRequest(phone)!!)

        val restarted = AppChanges(probe, file)
        restarted.reconcile()
        val body = JsonParser.parseString(checkNotNull(restarted.nextRequest(phone)).body).asJsonObject
        assertEquals(notes.packageName, body.getAsJsonObject("app")["packageName"].asString)
        assertFalse(body["timeExact"].asBoolean)
        assertEquals("remove", body["action"].asString)
        assertNull(body["inferred"])
    }

    @Test
    fun aCorrectedClockDoesNotLeaveAnUnsendableReportBlockingLaterChanges() {
        val changes = AppChanges(probe, file, changeIds("clock-ahead", "clock-later"))
        changes.reconcile()
        probe.time = Instant.parse("2026-12-15T16:00:00Z")
        probe.install(notes)
        changes.record(notes.packageName, added = true, replacing = false, archival = false)
        probe.time = Instant.parse("2026-12-15T15:00:00Z")
        val weather = AppFacts("com.example.weather", "Weather", true)

        val request = checkNotNull(changes.nextRequest(phone))
        val body = JsonParser.parseString(request.body).asJsonObject
        val seenAt = Instant.parse(body["seenAt"].asString)
        val signedAt = Instant.ofEpochSecond(request.headers.getValue("X-Nightloch-Timestamp").toLong())
        assertFalse(seenAt.isAfter(signedAt.plusSeconds(300)))
        assertFalse(body["timeExact"].asBoolean)
        assertEquals("clock-ahead", body["changeId"].asString)
        assertEquals(notes.packageName, body.getAsJsonObject("app")["packageName"].asString)
        changes.accept(request)

        probe.install(weather)
        changes.record(weather.packageName, added = true, replacing = false, archival = false)
        val later = JsonParser.parseString(checkNotNull(changes.nextRequest(phone)).body).asJsonObject
        assertEquals(weather.packageName, later.getAsJsonObject("app")["packageName"].asString)
    }

    @Test
    fun aReportStampedOutsideRetentionIsStillDeliveredAfterTheClockIsCorrected() {
        val changes = AppChanges(probe, file, changeIds("clock-behind"))
        changes.reconcile()
        probe.time = Instant.parse("2020-01-01T00:00:00Z")
        probe.install(notes.copy(opensWebLinks = true))
        changes.record(notes.packageName, added = true, replacing = false, archival = false)
        probe.time = Instant.parse("2026-12-15T15:00:00Z")

        val body = JsonParser.parseString(checkNotNull(changes.nextRequest(phone)).body).asJsonObject
        val seenAt = Instant.parse(body["seenAt"].asString)
        assertFalse(seenAt.isBefore(probe.time.minusSeconds(365L * 86_400)))
        assertFalse(body["timeExact"].asBoolean)
        assertEquals("clock-behind", body["changeId"].asString)
        assertEquals(true, body.getAsJsonObject("app")["opensWebLinks"].asBoolean)
    }

    @Test
    fun onlyAnUnrestrictedWebLinkHandlerCanOpenAnySite() {
        val browser = WebLinkHandler(exported = true, requiresPermission = false, restrictsUri = false)
        assertTrue(browser.opensAnyWebLink)
        assertFalse(browser.copy(restrictsUri = true).opensAnyWebLink)
        assertFalse(browser.copy(exported = false).opensAnyWebLink)
        assertFalse(browser.copy(requiresPermission = true).opensAnyWebLink)
    }

    @Test
    fun transientAppDuringStartupHasOneRemoval() {
        AppChanges(probe, file).baselineForEnrollment()
        val changes = AppChanges(probe, file)
        probe.install(notes)
        probe.remove(notes.packageName)
        changes.reconcile()
        changes.record(notes.packageName, added = true, replacing = false, archival = false)
        changes.record(notes.packageName, added = false, replacing = false, archival = false)
        val actions = buildList {
            while (true) {
                val request = changes.nextRequest(phone) ?: break
                add(JsonParser.parseString(request.body).asJsonObject["action"].asString)
                changes.accept(request)
            }
        }
        assertEquals(listOf("install", "remove"), actions)
    }

    @Test
    fun aLaterInstallDoesNotTurnAnAlreadyReportedRemovalIntoAnInference() {
        probe.install(notes)
        AppChanges(probe, file).baselineForEnrollment()
        probe.beforeAppList = { probe.remove(notes.packageName) }
        val first = AppChanges(probe, file)
        first.reconcile()
        val removal = checkNotNull(first.nextRequest(phone))
        assertEquals("remove", JsonParser.parseString(removal.body).asJsonObject["action"].asString)
        first.accept(removal)

        val probeWithLaterInstall = object : PhoneProbe by probe {
            override fun existingApps(): List<ExistingApp> =
                probe.existingApps().also { probe.install(notes) }
        }
        val second = AppChanges(probeWithLaterInstall, file)
        second.reconcile()
        assertNull("Only the old removal precedes the absent snapshot", second.nextRequest(phone))
    }

    @Test
    fun aLaterLiveTransientInstallIsStillReportedAfterAnAcceptedInference() {
        AppChanges(probe, file).baselineForEnrollment()
        probe.install(notes)
        probe.remove(notes.packageName)
        val changes = AppChanges(probe, file)
        changes.reconcile()
        val recovered = checkNotNull(changes.nextRequest(phone))
        assertTrue(JsonParser.parseString(recovered.body).asJsonObject["inferred"].asBoolean)
        changes.accept(recovered)

        probe.time = probe.time.plusSeconds(3600)
        probe.install(notes)
        probe.remove(notes.packageName)
        changes.record(notes.packageName, added = true, replacing = false, archival = false)
        changes.record(notes.packageName, added = false, replacing = false, archival = false)
        val install = checkNotNull(changes.nextRequest(phone)) { "Later live install was lost" }
        val body = JsonParser.parseString(install.body).asJsonObject
        assertEquals("install", body["action"].asString)
        assertTrue(body["timeExact"].asBoolean)
        assertNull(body["inferred"])
        changes.accept(install)
        val removal = checkNotNull(changes.nextRequest(phone))
        assertEquals("remove", JsonParser.parseString(removal.body).asJsonObject["action"].asString)
    }

    @Test
    fun laterBroadcastsDoNotMergeIntoPreviouslyDeliveredInference() {
        AppChanges(probe, file).baselineForEnrollment()
        probe.install(notes)
        probe.remove(notes.packageName)

        val changes = AppChanges(probe, file)
        changes.reconcile()
        val recovered = checkNotNull(changes.nextRequest(phone))
        assertTrue(JsonParser.parseString(recovered.body).asJsonObject["inferred"].asBoolean)
        changes.accept(recovered)

        probe.time = probe.time.plusSeconds(60)
        probe.install(notes)
        probe.remove(notes.packageName)
        changes.record(notes.packageName, added = true, replacing = false, archival = false)
        changes.record(notes.packageName, added = false, replacing = false, archival = false)

        val exactActions = buildList {
            while (true) {
                val request = changes.nextRequest(phone) ?: break
                val body = JsonParser.parseString(request.body).asJsonObject
                assertTrue(body["timeExact"].asBoolean)
                add(body["action"].asString)
                changes.accept(request)
            }
        }
        assertEquals(listOf("install", "remove"), exactActions)
    }

    @Test
    fun oneNewCycleDuringReconcileIsInferredOnlyOnceAcrossRestarts() {
        probe.install(notes)
        val live = AppChanges(probe, file)
        live.baselineForEnrollment()
        val weather = AppFacts("com.example.weather")
        probe.install(weather)
        probe.remove(weather.packageName)
        probe.remove(notes.packageName)
        live.record(notes.packageName, added = false, replacing = false, archival = false)
        live.accept(checkNotNull(live.nextRequest(phone)))

        probe.beforeAppList = {
            probe.install(notes)
            probe.remove(notes.packageName)
        }
        val notesInferences = buildList {
            repeat(2) {
                val restarted = AppChanges(probe, file)
                restarted.reconcile()
                while (true) {
                    val request = restarted.nextRequest(phone) ?: break
                    val body = JsonParser.parseString(request.body).asJsonObject
                    if (body["inferred"]?.asBoolean == true &&
                        body.getAsJsonObject("app")["packageName"].asString == notes.packageName
                    ) add(body["changeId"].asString)
                    restarted.accept(request)
                }
            }
        }
        assertEquals(1, notesInferences.size)
    }

    private fun assertContract(name: String, request: WireRequest) {
        assertEquals("/v1/app-change", request.path)
        assertEquals("pocket-id", request.headers["X-Nightloch-Mac-Id"])
        assertEquals(JsonParser.parseString(File("contracts/$name.json").readText()), JsonParser.parseString(request.body))
    }

    private fun changeIds(vararg ids: String): () -> String = ids.iterator()::next
}

private class AppChangeProbe : PhoneProbe {
    var time = Instant.parse("2026-12-15T15:00:00Z")
    var beforeAppList: (() -> Unit)? = null
    private var boot = 5
    private val apps = mutableMapOf<String, AppFacts>()
    private val history = mutableListOf<String>()

    fun install(app: AppFacts) {
        apps[app.packageName] = app
        history += app.packageName
    }

    fun remove(packageName: String) {
        apps.remove(packageName)
        history += packageName
    }

    fun reboot() {
        boot++
        history.clear()
    }

    override fun existingApps(): List<ExistingApp> {
        val change = beforeAppList
        beforeAppList = null
        change?.invoke()
        return apps.values.map { ExistingApp(it, enabled = true) }
    }
    override fun appFacts(packageName: String) = apps[packageName]
    override fun now() = time
    override fun bootCount() = boot
    override fun changedPackages(since: Int) =
        if (since < history.size) PackageChanges(history.size, history.drop(since).toSet()) else null
    override fun elapsedRealtimeMillis() = error("No Heartbeat expected")
    override fun uptimeMillis() = error("No Heartbeat expected")
    override fun hasNetwork() = error("No Heartbeat expected")
    override fun lastStop() = error("No Heartbeat expected")
    override fun heartbeatSnapshot() = error("No Heartbeat expected")
}
