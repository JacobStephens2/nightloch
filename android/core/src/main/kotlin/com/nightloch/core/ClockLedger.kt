package com.nightloch.core

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File
import java.io.IOException
import java.util.UUID
import kotlin.math.abs

/**
 * How this Phone has spent its time since the ledger began. Every second goes to one total, and
 * the totals only grow, so the server can settle a silence from any two readings.
 *
 * Use one for each stretch of checking. Its first check settles the time since the last saved one.
 */
class ClockLedger(
    private val probe: PhoneProbe,
    private val file: File,
    private val newLedgerId: () -> String = { UUID.randomUUID().toString() },
) {
    private var state: State? = null

    /** Adds the time since the last check. More than 60 awake seconds between checks count as stopped. */
    @Synchronized
    fun tick() {
        advance()
    }

    /** Ticks, then gives the `clocks` part of a Heartbeat. */
    @Synchronized
    fun reading(): JsonObject {
        val current = advance()
        return JsonObject().apply {
            addProperty("ledgerId", current.ledgerId)
            addProperty("bootId", current.last.boot.toString())
            addProperty("awakeSeconds", current.last.awake / 1_000)
            addProperty("elapsedSeconds", current.last.elapsed / 1_000)
            add("totals", current.totals.toJson { it / 1_000 })
        }
    }

    private fun advance(): State {
        val now = Moment(
            probe.bootCount(), probe.uptimeMillis(), probe.elapsedRealtimeMillis(), probe.now().toEpochMilli(),
        )
        val running = state
        val saved = running ?: load()
        val spent = when {
            saved == null -> emptyMap()
            running != null -> sinceLastCheck(saved.last, now)
            else -> whileNotRunning(saved.last, now)
        }
        val totals = Spent.entries.associateWith { (saved?.totals?.get(it) ?: 0) + (spent[it] ?: 0).coerceAtLeast(0) }
        return State(saved?.ledgerId ?: newLedgerId(), now, totals).also {
            state = it
            save(it)
        }
    }

    private fun sinceLastCheck(last: Moment, now: Moment): Map<Spent, Long> {
        val awake = now.awake - last.awake
        val spentAwake = if (awake > LONGEST_CHECK_GAP_MILLIS) Spent.STOPPED else whileRunning()
        return mapOf(spentAwake to awake, Spent.ASLEEP to now.elapsed - last.elapsed - awake)
    }

    private fun whileRunning() = if (probe.hasNetwork()) Spent.ONLINE else Spent.OFFLINE

    /**
     * How long Nightloch wasn't running, out of the `awake` time since the last check. It can come
     * out too long but never too short, so any doubt about when Nightloch ended counts all of it.
     *
     * Rounding up keeps a stop just over 60 seconds from being sent as 60.
     */
    private fun stoppedFor(awake: Long, last: Moment, now: Moment, exits: List<Long>): Long {
        val all = roundUpToSecond(awake)
        // Exits are dated by the wall clock, so they say nothing if the date changed.
        if (abs(now.bootedAt - last.bootedAt) > CLOCK_JITTER_MILLIS) return all
        val exit = exits.filter { it in last.wall..now.wall }.singleOrNull() ?: return all
        // If the Phone slept too, nobody knows on which side of the exit. Before it makes the stop longest.
        val sinceExit = minOf(all, roundUpToSecond(now.wall - exit))
        // Nightloch would have checked again by then, so it stopped checking before it ended.
        return if (awake - sinceExit > LONGEST_UNSAVED_RUN_MILLIS) all else sinceExit
    }

    private fun roundUpToSecond(millis: Long) = (millis + 999) / 1_000 * 1_000

    private fun whileNotRunning(last: Moment, now: Moment): Map<Spent, Long> {
        val awake = now.awake - last.awake
        val elapsed = now.elapsed - last.elapsed
        val stop = probe.lastStop()
        if (now.boot == last.boot) {
            val stopped = stoppedFor(awake, last, now, stop.exitsAt.map { it.toEpochMilli() })
            return mapOf(whileRunning() to awake - stopped, Spent.STOPPED to stopped, Spent.ASLEEP to elapsed - awake)
        }

        // Android restarting without the Phone also raises the boot count, but the clocks carry on.
        // Only the part of them since the last check is new.
        if (now.clocksCarryOnFrom(last)) return startup(awake, elapsed, stop.startedAtUnlock)

        // A shutdown can be noted just before the last check, but not before that startup.
        val shutdown = stop.shutdownAt?.toEpochMilli()
            ?.takeIf { it >= last.wall - minOf(ORDINARY_STARTUP_MILLIS, last.elapsed) }?.coerceAtLeast(last.wall)
        val exited = stop.exitsAt.any { it.toEpochMilli() in last.wall..now.bootedAt }
        val offFrom = when {
            shutdown != null -> shutdown
            // Nightloch ended first and nothing says when the Phone went off, so none of it is excused.
            exited -> maxOf(last.wall, now.bootedAt)
            else -> last.wall
        }
        val startup = startup(now.awake, now.elapsed, stop.startedAtUnlock)
        return startup +
            (Spent.STOPPED to offFrom - last.wall + (startup[Spent.STOPPED] ?: 0)) +
            (Spent.POWERED_OFF to (now.bootedAt - offFrom).coerceAtLeast(0) + (startup[Spent.POWERED_OFF] ?: 0))
    }

    /** Android starts Nightloch only once the Phone is first unlocked, however long that takes. */
    private fun startup(awake: Long, elapsed: Long, startedAtUnlock: Boolean): Map<Spent, Long> =
        if (awake <= ORDINARY_STARTUP_MILLIS || startedAtUnlock) mapOf(Spent.POWERED_OFF to elapsed)
        else mapOf(Spent.STOPPED to awake, Spent.ASLEEP to elapsed - awake)

    /** Null if there is no usable file. The new ledger that follows accounts for nothing before it. */
    private fun load(): State? = if (!file.isFile) null else runCatching {
        val saved = JsonParser.parseString(file.readText()).asJsonObject
        val last = saved.getAsJsonObject("last")
        val totals = saved.getAsJsonObject("totals")
        State(
            saved["ledgerId"].asString,
            Moment(last["boot"].asInt, last["awake"].asLong, last["elapsed"].asLong, last["wall"].asLong),
            Spent.entries.associateWith { spent -> totals[spent.key].asLong.also { require(it >= 0) } },
        )
    }.getOrNull()

    private fun save(next: State) {
        val json = JsonObject().apply {
            addProperty("ledgerId", next.ledgerId)
            add("last", JsonObject().apply {
                addProperty("boot", next.last.boot)
                addProperty("awake", next.last.awake)
                addProperty("elapsed", next.last.elapsed)
                addProperty("wall", next.last.wall)
            })
            add("totals", next.totals.toJson { it })
        }
        try {
            // This runs too often to wait for the disk. Only a sudden loss of power can lose a write.
            file.writeAtomically(json.toString(), sync = false)
        } catch (_: IOException) {
            // A full disk mustn't hold up Heartbeats. The totals in memory are still right.
        }
    }

    private fun Map<Spent, Long>.toJson(value: (Long) -> Long) = JsonObject().also { json ->
        forEach { (spent, millis) -> json.addProperty(spent.key, value(millis)) }
    }

    /** All times are in milliseconds. `awake` pauses while the Phone sleeps and `elapsed` doesn't. */
    private data class Moment(val boot: Int, val awake: Long, val elapsed: Long, val wall: Long) {
        val bootedAt get() = wall - elapsed

        fun clocksCarryOnFrom(last: Moment) = awake >= last.awake && elapsed >= last.elapsed &&
            bootedAt < last.wall && abs(bootedAt - last.bootedAt) <= ORDINARY_STARTUP_MILLIS
    }

    private data class State(val ledgerId: String, val last: Moment, val totals: Map<Spent, Long>)

    private enum class Spent(val key: String) {
        ASLEEP("asleep"),
        OFFLINE("offline"),
        ONLINE("online"),
        POWERED_OFF("poweredOff"),
        POWER_LOST("powerLost"), // Mac only. A Phone's flat battery is powered off.
        RESTING("resting"), // Mac only.
        STOPPED("stopped"),
    }

    private companion object {
        const val LONGEST_CHECK_GAP_MILLIS = 60_000L
        const val ORDINARY_STARTUP_MILLIS = 120_000L
        /** Checks are 25 awake seconds apart. */
        const val LONGEST_UNSAVED_RUN_MILLIS = 30_000L
        const val CLOCK_JITTER_MILLIS = 1_000L
    }
}
