import Foundation

/// Decides what the daemon sends around sleep. From the moment the Mac says it
/// will sleep until the power log shows a full Wake, it sends sleep notices and
/// no Heartbeats, because the server drops the notice on every Heartbeat.
/// The log is re-read at each step, so the hold never depends on a missed message.
public final class SleepTracker: @unchecked Sendable {
    public enum Step: Equatable, Sendable {
        case heartbeat
        case sendSleepNotice
        case sendWakeReport(log: String)
    }

    private let lock = NSLock()
    private let maxWakeReportAttempts: Int
    private var sleepHeld: Bool
    private var resting = false
    private var sleptDuringReport = false
    private var attempts = 0

    /// With `reportOwedAtStart`, the first step is a wake report. The server needs
    /// it to tell a shutdown from Nightloch being stopped.
    public init(maxWakeReportAttempts: Int = 60, reportOwedAtStart: Bool = false) {
        self.maxWakeReportAttempts = maxWakeReportAttempts
        self.sleepHeld = reportOwedAtStart
    }

    public var isHeld: Bool { lock.withLock { sleepHeld } }

    /// Whether the Mac is asleep or only half awake (a DarkWake), as far as Nightloch knows:
    /// from when it says it will sleep until the power log shows a full Wake. A wake report
    /// still being retried on an awake Mac is held, but not resting.
    public var isResting: Bool { lock.withLock { resting } }

    public func willSleep() {
        lock.withLock {
            sleepHeld = true
            resting = true
            sleptDuringReport = true
            attempts = 0
        }
    }

    /// An unreadable log counts as awake with no sleep evidence, so the server
    /// alerts on the gap rather than excusing it. Attempts made with no network
    /// don't count, so a wake report outlasts an outage.
    public func next(connected: Bool = true, bootedAt: Date? = nil, readLog: () -> String?) -> Step {
        guard isHeld else { return .heartbeat }
        lock.withLock { sleptDuringReport = false }
        let log = readLog() ?? ""
        guard PowerLogParser.isFullyAwake(log, bootedAt: bootedAt) else {
            lock.withLock { resting = true }
            return .sendSleepNotice
        }
        return lock.withLock {
            resting = sleptDuringReport // The Mac may have gone back to sleep while the log was read
            if connected { attempts += 1 }
            guard attempts <= maxWakeReportAttempts else {
                sleepHeld = false
                return .heartbeat
            }
            return .sendWakeReport(log: log)
        }
    }

    /// Stops counting the Mac as resting once it's fully awake. For when something else holds up
    /// the next step, which would have noticed.
    public func noticeWake(bootedAt: Date? = nil, readLog: () -> String?) {
        guard isResting else { return }
        lock.withLock { sleptDuringReport = false }
        guard PowerLogParser.isFullyAwake(readLog() ?? "", bootedAt: bootedAt) else { return }
        lock.withLock { resting = sleptDuringReport }
    }

    public func wakeReported() {
        lock.withLock {
            if !sleptDuringReport { sleepHeld = false }
        }
    }
}
