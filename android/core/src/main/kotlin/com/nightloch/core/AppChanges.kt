package com.nightloch.core

import com.google.gson.Gson
import com.google.gson.JsonObject
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.time.Instant
import java.util.UUID

/** Persists the app list, Android's change cursor, and unsent reports together. */
class AppChanges(
    private val probe: PhoneProbe,
    private val file: File,
    private val newChangeId: () -> String = { UUID.randomUUID().toString() },
) {
    private val gson = Gson()
    private var loaded: State? = null
    private val state: State
        get() = loaded ?: (if (file.isFile) gson.fromJson(file.readText(), State::class.java) else State()).also {
            loaded = it
        }

    @Synchronized
    fun baselineForEnrollment(): List<ExistingApp> {
        val boot = probe.bootCount()
        val sequence = probe.changedPackages(0)?.nextSequence ?: 0
        val apps = probe.existingApps()
        save(State(boot, sequence, apps.associateBy({ it.facts.packageName }, { it.facts })))
        return apps
    }

    @Synchronized
    fun reconcile() {
        val boot = probe.bootCount()
        val sameBoot = state.boot == boot
        val sequence = if (sameBoot) state.sequence else 0
        val changed = probe.changedPackages(sequence)
        val installed = probe.existingApps().associateBy({ it.facts.packageName }, { it.facts })
        val seenAt = probe.now()
        val recovered = buildList {
            if (state.boot == null) return@buildList
            for ((name, facts) in installed) {
                if (name !in state.apps) add(report("install", facts, seenAt, timeExact = false))
            }
            for ((name, facts) in state.apps) {
                if (name !in installed) add(report("remove", facts, seenAt, timeExact = false))
            }
            for (name in changed?.packageNames.orEmpty()) {
                if (name in installed || name in state.apps) continue
                val handledBefore = state.handledBefore[name].takeIf { sameBoot }
                if (handledBefore != null && name !in probe.changedPackages(handledBefore)?.packageNames.orEmpty()) continue
                // Android only retained the name. Absence now is the evidence for a removal.
                add(report("remove", AppFacts(name), seenAt, timeExact = false))
            }
        }
        save(State(boot, changed?.nextSequence ?: sequence, installed, pending = state.pending + recovered))
    }

    @Synchronized
    fun record(packageName: String, added: Boolean, replacing: Boolean, archival: Boolean) {
        if (!added && replacing && !archival) return
        val seenAt = probe.now()
        val previous = state.apps[packageName]
        val current = if (added) probe.appFacts(packageName) else null
        val facts = current ?: AppFacts(packageName)
        val body = when {
            // An archived placeholder registered without an APK isn't a restored app.
            added && archival && current == null -> null
            added && (!replacing || previous == null) -> report("install", facts, seenAt, timeExact = true)
            !added && (!archival || previous != null) ->
                report("remove", previous ?: facts, seenAt, timeExact = true)
            else -> null
        }
        val apps = when {
            !added -> state.apps - packageName
            current != null || body != null -> state.apps + (packageName to facts)
            else -> state.apps
        }
        val changed = probe.changedPackages(state.sequence)
        // A batch can include broadcasts that Android hasn't delivered yet. Keep the
        // cursor behind those packages so a restart can still recover them.
        val handledBefore = if (changed != null && packageName in changed.packageNames) {
            state.handledBefore + (packageName to changed.nextSequence)
        } else {
            state.handledBefore
        }
        val completed = changed?.takeIf { batch ->
            val newer = mutableMapOf<Int, Set<String>>()
            batch.packageNames.all { name ->
                val before = handledBefore[name] ?: return@all false
                before == batch.nextSequence || name !in newer.getOrPut(before) {
                    probe.changedPackages(before)?.packageNames.orEmpty()
                }
            }
        }
        save(state.copy(
            apps = apps,
            sequence = completed?.nextSequence ?: state.sequence,
            handledBefore = if (completed != null) emptyMap() else handledBefore,
            pending = if (body == null) state.pending else state.pending + body,
        ))
    }

    @Synchronized
    fun nextRequest(phone: PhoneEnrollment): WireRequest? = state.pending.firstOrNull()?.let { body ->
        WireRequest.signed("/v1/app-change", body, probe.now().epochSecond, phone.signingKey, phone.phoneId)
    }

    @Synchronized
    fun accept(request: WireRequest) {
        if (state.pending.firstOrNull() == request.body) {
            save(state.copy(pending = state.pending.drop(1)))
        }
    }

    private fun report(action: String, facts: AppFacts, seenAt: Instant, timeExact: Boolean): String =
        JsonObject().apply {
            addProperty("kind", "app-change")
            addProperty("changeId", newChangeId())
            addProperty("action", action)
            add("app", JsonObject().apply {
                addProperty("packageName", facts.packageName)
                if (timeExact || facts.displayName != null) addProperty("displayName", facts.displayName)
                if (timeExact || facts.opensWebLinks != null) addProperty("opensWebLinks", facts.opensWebLinks)
                if (timeExact || facts.installSource != null) addProperty("installSource", facts.installSource)
                if (timeExact || facts.signingCertificateFingerprint != null) {
                    addProperty("signingCertificateFingerprint", facts.signingCertificateFingerprint)
                }
            })
            addProperty("seenAt", seenAt.toString())
            addProperty("timeExact", timeExact)
        }.toString()

    private fun save(next: State) {
        val staging = File(file.parentFile, "${file.name}.new")
        FileOutputStream(staging).use { output ->
            output.write(gson.toJson(next).toByteArray(Charsets.UTF_8))
            output.fd.sync()
        }
        Files.move(staging.toPath(), file.toPath(), ATOMIC_MOVE, REPLACE_EXISTING)
        loaded = next
    }

    private data class State(
        val boot: Int? = null,
        val sequence: Int = 0,
        val apps: Map<String, AppFacts> = emptyMap(),
        val handledBefore: Map<String, Int> = emptyMap(),
        val pending: List<String> = emptyList(),
    )
}
