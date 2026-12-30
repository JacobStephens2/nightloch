package com.nightloch.core

import com.google.gson.Gson
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File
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
    private var recovered = emptyMap<String, Recovery>()
    private var offered: String? = null
    private val state: State
        get() = loaded ?: (if (file.isFile) gson.fromJson(file.readText(), State::class.java) else State()).also {
            loaded = it
        }

    @Synchronized
    fun baselineForEnrollment(): List<ExistingApp> {
        val boot = probe.bootCount()
        val sequence = probe.changedPackages(0)?.nextSequence ?: 0
        val apps = probe.existingApps()
        // A name changed during enrollment may be an app that was there before enrollment.
        val baseline = probe.changedPackages(sequence)?.nextSequence ?: sequence
        save(State(boot, baseline, apps.associateBy({ it.facts.packageName }, { it.facts })))
        return apps
    }

    @Synchronized
    fun reconcile() {
        val boot = probe.bootCount()
        val sameBoot = state.boot == boot
        val sequence = if (sameBoot) state.sequence else 0
        val changed = probe.changedPackages(sequence)
        val nextSequence = changed?.nextSequence ?: sequence
        val installed = probe.existingApps().associateBy({ it.facts.packageName }, { it.facts })
        val duringScan = probe.changedPackages(nextSequence)
        val cursorAfterSnapshot = duringScan?.nextSequence ?: nextSequence
        val seenAt = probe.now()
        val discoveries = buildMap {
            if (state.boot == null) return@buildMap
            fun discover(kind: RecoveryKind, facts: AppFacts) {
                val body = report(kind.action, facts, seenAt, timeExact = false, inferred = kind.inferred)
                put(facts.packageName, Recovery(kind, facts, body, cursorAfterSnapshot))
            }

            val changesAfter = mutableMapOf<Int, PackageChanges?>()
            fun changedBeforeCheckpoint(name: String, after: Int): Boolean {
                if (after >= nextSequence) return false
                val later = changesAfter.getOrPut(after) { probe.changedPackages(after) } ?: return false
                // A newer occurrence can't justify a report under the earlier checkpoint.
                // If Android's cursor moved, check whether this name changed past that checkpoint.
                return name in later.packageNames && (later.nextSequence <= nextSequence ||
                    name !in probe.changedPackages(nextSequence)?.packageNames.orEmpty())
            }

            for ((name, facts) in installed) {
                if (name !in state.apps) discover(RecoveryKind.FOUND_INSTALL, facts)
            }
            for ((name, facts) in state.apps) {
                if (name !in installed) discover(RecoveryKind.FOUND_REMOVAL, facts)
            }
            for (name in changed?.packageNames.orEmpty()) {
                if (name in installed || name in state.apps) continue
                val handledBefore = state.handledBefore[name].takeIf { sameBoot }
                if (handledBefore != null && !changedBeforeCheckpoint(name, handledBefore)) continue
                val broadcastThrough = state.broadcastThrough[name].takeIf { sameBoot }
                // A cursor may straddle a broadcast for this package. Infer only from a
                // change after the cursor read at that broadcast, on the same boot.
                val mayRepeatBroadcast = if (broadcastThrough != null) {
                    !changedBeforeCheckpoint(name, broadcastThrough)
                } else sameBoot && name in state.observed
                val kind = if (mayRepeatBroadcast) RecoveryKind.PACKAGE_ONLY_REMOVAL else RecoveryKind.INFERRED_INSTALL
                discover(kind, AppFacts(name))
            }
        }
        // A removal discovered by the app list may be newer than the first cursor.
        // Keep that name covered through the second cursor without consuming other changes.
        val scanRemovals = duringScan?.let { gap ->
            gap.packageNames.filter { it in state.apps && it !in installed }.associateWith { gap.nextSequence }
        }.orEmpty()
        save(State(
            boot, if (state.boot == null) cursorAfterSnapshot else nextSequence, installed,
            handledBefore = scanRemovals,
            pending = state.pending + discoveries.values.map { it.body },
        ))
        recovered = discoveries
    }

    @Synchronized
    fun record(packageName: String, added: Boolean, replacing: Boolean, archival: Boolean) {
        if (!added && replacing && !archival) return
        val seenAt = probe.now()
        val previous = state.apps[packageName]
        val current = if (added) probe.appFacts(packageName) else null
        // Later broadcasts for the same package must report their own changes, even
        // when the app is already gone by the time the install broadcast runs.
        val recovery = recovered[packageName]?.takeUnless {
            it.kind.inferred && packageName in probe.changedPackages(it.cursorAfterSnapshot)?.packageNames.orEmpty()
        }
        val inferred = recovery?.kind?.inferred == true
        val action = when {
            // An archived placeholder registered without an APK isn't a restored app.
            added && archival && current == null -> null
            added && (!replacing || previous == null) -> "install"
            !added && (!archival || previous != null || recovery?.kind?.action == "remove" || inferred) -> "remove"
            else -> null
        }
        val discovery = recovery?.takeIf { it.kind.action == action && (!inferred || current == null) }
        val matchedInferredRemoval = inferred && action == "remove"
        val removalAfterInstall = recovery?.takeIf {
            it.kind == RecoveryKind.PACKAGE_ONLY_REMOVAL && action == "install" && current == null
        }
        val canUpgrade = discovery != null && discovery.body != offered && discovery.body in state.pending
        val keepInferred = discovery != null && inferred && !canUpgrade
        val facts = current ?: previous ?: discovery?.facts ?: AppFacts(packageName)
        val apps = when {
            !added -> state.apps - packageName
            current != null || (action != null && !keepInferred) -> state.apps + (packageName to facts)
            else -> state.apps
        }
        val pending = when {
            action == null || matchedInferredRemoval -> state.pending
            discovery == null -> {
                val live = report(action, facts, seenAt, timeExact = true)
                val removal = removalAfterInstall?.body
                // Both broadcasts may have arrived during the scan. Send the install first,
                // and keep the discovered removal available to match the removal broadcast.
                if (removal != null && removal != offered && removal in state.pending) {
                    state.pending - removal + live + removal
                } else {
                    state.pending + live
                }
            }
            // A startup scan can see a change before its broadcast runs. Upgrade it
            // in place if the Worker hasn't been offered that change ID yet.
            canUpgrade -> {
                val id = JsonParser.parseString(discovery.body).asJsonObject["changeId"].asString
                val exact = report(action, facts, seenAt, timeExact = true, changeId = id)
                state.pending.map { if (it == discovery.body) exact else it }
            }
            else -> state.pending
        }
        val next = state.copy(apps = apps, pending = pending)
        save(if (discovery == null && !matchedInferredRemoval) withBroadcastObserved(next, packageName) else next)
        if (action != null && removalAfterInstall == null && !keepInferred) recovered = recovered - packageName
    }

    private fun withBroadcastObserved(next: State, packageName: String): State {
        val changed = probe.changedPackages(state.sequence)
        if (changed == null || packageName !in changed.packageNames) return next
        val count = state.observed.getOrDefault(packageName, 0) + 1
        val observed = state.observed + (packageName to count)
        val span = changed.nextSequence - state.sequence
        // Android collapses multiple changes to the same name. If there are fewer
        // names than changes, the extra changes may belong to this same package.
        val coveredThrough = if (count > span - changed.packageNames.size) changed.nextSequence
            else state.sequence + count
        val handledBefore = state.handledBefore +
            (packageName to maxOf(state.handledBefore[packageName] ?: coveredThrough, coveredThrough))
        val newer = mutableMapOf<Int, Set<String>>()
        val accountedFor = changed.packageNames.all { it in observed } && observed.values.sum() == span
        val complete = accountedFor || changed.packageNames.all { name ->
            val before = handledBefore[name] ?: return@all false
            before >= changed.nextSequence || name !in newer.getOrPut(before) {
                probe.changedPackages(before)?.packageNames.orEmpty()
            }
        }
        return if (complete) next.copy(
            sequence = changed.nextSequence, handledBefore = emptyMap(), observed = emptyMap(), broadcastThrough = emptyMap(),
        ) else next.copy(
            handledBefore = handledBefore, observed = observed,
            broadcastThrough = state.broadcastThrough + (packageName to changed.nextSequence),
        )
    }

    @Synchronized
    fun nextRequest(phone: PhoneEnrollment): WireRequest? {
        val current = state.pending.firstOrNull() ?: return null
        val now = probe.now()
        val body = withinAcceptanceWindow(current, now)
        if (body != current) save(state.copy(pending = listOf(body) + state.pending.drop(1)))
        return WireRequest.signed("/v1/app-change", body, now.epochSecond, phone.signingKey, phone.phoneId)
            .also { offered = body }
    }

    /**
     * The Worker rejects a seenAt more than five minutes ahead and acknowledges
     * one older than its retention window without storing it. A refusal stays at
     * the head of this queue, so every later App Change would stay on the Phone.
     * A clock correction makes the original stamp unusable; report it as inexact.
     */
    private fun withinAcceptanceWindow(body: String, now: Instant): String {
        val report = JsonParser.parseString(body).asJsonObject
        val seenAt = Instant.parse(report.get("seenAt").asString)
        val earliest = now.minusSeconds(RETENTION_SECONDS)
        val latest = now.plusSeconds(MAX_FUTURE_SKEW_SECONDS)
        if (!seenAt.isBefore(earliest) && !seenAt.isAfter(latest)) return body
        report.addProperty("seenAt", now.toString())
        report.addProperty("timeExact", false)
        return gson.toJson(report)
    }

    @Synchronized
    fun accept(request: WireRequest) {
        if (state.pending.firstOrNull() == request.body) {
            save(state.copy(pending = state.pending.drop(1)))
            offered = null
        }
    }

    private fun report(
        action: String, facts: AppFacts, seenAt: Instant, timeExact: Boolean, changeId: String = newChangeId(),
        inferred: Boolean = false,
    ): String =
        JsonObject().apply {
            addProperty("kind", "app-change")
            addProperty("changeId", changeId)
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
            if (inferred) addProperty("inferred", true)
        }.toString()

    private fun save(next: State) {
        file.writeAtomically(gson.toJson(next))
        loaded = next
    }

    private data class State(
        val boot: Int? = null,
        val sequence: Int = 0,
        val apps: Map<String, AppFacts> = emptyMap(),
        val handledBefore: Map<String, Int> = emptyMap(),
        val pending: List<String> = emptyList(),
        val observed: Map<String, Int> = emptyMap(),
        val broadcastThrough: Map<String, Int> = emptyMap(),
    )

    private data class Recovery(val kind: RecoveryKind, val facts: AppFacts, val body: String, val cursorAfterSnapshot: Int)

    private enum class RecoveryKind(val action: String, val inferred: Boolean = false) {
        FOUND_INSTALL("install"),
        FOUND_REMOVAL("remove"),
        PACKAGE_ONLY_REMOVAL("remove"),
        INFERRED_INSTALL("install", inferred = true),
    }

    private companion object {
        const val MAX_FUTURE_SKEW_SECONDS = 300L
        const val RETENTION_SECONDS = 365L * 86_400L
    }
}
