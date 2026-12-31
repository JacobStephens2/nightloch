import Foundation

/// The Mac's clocks at one moment, in seconds.
public struct ClockReading: Sendable, Equatable, Codable {
    /// Changes each time the Mac starts up.
    public let boot: String
    /// Since startup, pausing while the Mac sleeps.
    public let awake: TimeInterval
    /// Since startup, never pausing.
    public let elapsed: TimeInterval
    /// Since 1970. Anyone can change this clock, so it only bridges two startups.
    public let wall: TimeInterval

    public init(boot: String, awake: TimeInterval, elapsed: TimeInterval, wall: TimeInterval) {
        self.boot = boot
        self.awake = awake
        self.elapsed = elapsed
        self.wall = wall
    }
}

/// How time was spent. Every second is in exactly one of these.
public struct ClockTotals<Seconds: Numeric & Sendable & Codable>: Sendable, Equatable, Codable {
    public var asleep: Seconds = 0
    /// Awake and checking, with no network connection.
    public var offline: Seconds = 0
    /// Awake and checking, with a network connection.
    public var online: Seconds = 0
    /// From a recorded shutdown until startup, plus the startup itself and any wait for a login.
    public var poweredOff: Seconds = 0
    /// From the last check until startup, with no shutdown or sleep recorded.
    public var powerLost: Seconds = 0
    /// Half awake with the lid closed: checking, but sending sleep notices instead of Heartbeats.
    public var resting: Seconds = 0
    /// Awake, but Nightloch wasn't checking.
    public var stopped: Seconds = 0

    public init() {}
}

/// What a Heartbeat or wake report says about the ledger, in whole seconds.
public struct ClockReport: Sendable, Equatable, Codable {
    public let awakeSeconds: Int
    public let bootId: String
    public let elapsedSeconds: Int
    public let ledgerId: String
    public let totals: ClockTotals<Int>

    public init(awakeSeconds: Int, bootId: String, elapsedSeconds: Int, ledgerId: String, totals: ClockTotals<Int>) {
        self.awakeSeconds = awakeSeconds
        self.bootId = bootId
        self.elapsedSeconds = elapsedSeconds
        self.ledgerId = ledgerId
        self.totals = totals
    }
}

/// Running totals of how the Mac has spent all its time since the ledger began. They only
/// grow and survive restarts, so the server can settle a silence from any two reports,
/// whatever was lost between them. The rules are shared with the server and the Phone:
/// see contracts/clock-ledger-cases.json.
public struct ClockLedger: Sendable, Equatable, Codable {
    /// Checks run every 5 s. A longer break, not counting sleep, means Nightloch wasn't running.
    private static let longestCheckBreak: TimeInterval = 60
    /// Nightloch starting this soon after the first login is ordinary startup.
    private static let ordinaryStartup: TimeInterval = 120
    /// How far apart macOS's records and the clocks can put the same moment.
    private static let recordSlack: TimeInterval = 120

    public let ledgerId: String
    public private(set) var last: ClockReading
    /// Whether the last check found the Mac half awake with the lid closed.
    private var wasResting = false
    /// When the records were dated that macOS had already written but that are dated later than
    /// the clock now says, because it was put back. They say nothing of what happens next.
    private var oldRecords: [TimeInterval]
    public private(set) var totals = ClockTotals<TimeInterval>()

    /// What macOS has recorded since a time: shutdowns and startups from its login records, in the
    /// order they were written, and sleeps and full wakes from its power log. Slow, so it's asked
    /// for only after a startup or when the clock was put back.
    public typealias PowerRecords = (_ since: Date) -> [PowerEvent]

    public init(startingAt reading: ClockReading, ledgerId: String = UUID().uuidString, powerRecords: PowerRecords) {
        self.ledgerId = ledgerId
        self.last = reading
        let earliest = Date(timeIntervalSince1970: reading.wall - Self.recordSlack)
        self.oldRecords = Self.recordsFromBefore(reading, powerRecords(earliest))
    }

    /// Counts the time since the last reading, by what the Mac was doing up to `now`.
    public mutating func tick(_ now: ClockReading, connected: Bool, resting: Bool, powerRecords: PowerRecords) {
        let spent = timeSinceLast(now)
        totals.asleep += spent.asleep
        if spent.awake > Self.longestCheckBreak {
            totals.stopped += spent.awake
        } else if resting {
            totals.resting += spent.awake
        } else if connected {
            totals.online += spent.awake
        } else {
            totals.offline += spent.awake
        }
        noteOldRecords(now, powerRecords)
        last = now
        wasResting = resting
    }

    /// Counts the time a new process finds missing since the last one's final check.
    /// Only if the Mac started up since, `firstLogin` is asked for the first login since then,
    /// or nil if nobody has logged in yet.
    public mutating func restart(_ now: ClockReading, powerRecords: PowerRecords, firstLogin: (_ since: Date) -> Date?) {
        if now.boot == last.boot {
            let spent = timeSinceLast(now)
            totals.asleep += spent.asleep
            totals.stopped += spent.awake
            noteOldRecords(now, powerRecords)
        } else {
            let events = powerRecords(Date(timeIntervalSince1970: min(last.wall, now.wall) - Self.recordSlack))
            countStartups(until: now, powerEvents: events, loggedInAt: firstLogin(Date(timeIntervalSince1970: now.wall - now.elapsed)))
            oldRecords = Self.recordsFromBefore(now, events)
        }
        last = now
        wasResting = false
    }

    public var report: ClockReport {
        var whole = ClockTotals<Int>()
        whole.asleep = Int(totals.asleep)
        whole.offline = Int(totals.offline)
        whole.online = Int(totals.online)
        whole.poweredOff = Int(totals.poweredOff)
        whole.powerLost = Int(totals.powerLost)
        whole.resting = Int(totals.resting)
        whole.stopped = Int(totals.stopped)
        return ClockReport(
            awakeSeconds: Int(last.awake),
            bootId: last.boot,
            elapsedSeconds: Int(last.elapsed),
            ledgerId: ledgerId,
            totals: whole
        )
    }

    /// False for a damaged file whose numbers can't be real, which could crash every later report.
    var isPlausible: Bool {
        [
            last.awake, last.elapsed, last.wall,
            totals.asleep, totals.offline, totals.online, totals.poweredOff,
            totals.powerLost, totals.resting, totals.stopped,
        ].allSatisfy { (0...1e12).contains($0) }
    }

    private mutating func noteOldRecords(_ now: ClockReading, _ powerRecords: PowerRecords) {
        let wasPutBack = now.wall - now.elapsed < last.wall - last.elapsed - 1
        if wasPutBack {
            oldRecords = Self.datedLater(than: now, powerRecords(Date(timeIntervalSince1970: now.wall - Self.recordSlack)))
        }
    }

    private static func datedLater(than now: ClockReading, _ events: [PowerEvent]) -> [TimeInterval] {
        events.map(\.timestamp.timeIntervalSince1970).filter { $0 >= now.wall - recordSlack }
    }

    /// Those that are not from this startup. A shutdown can already be under way when Nightloch starts.
    private static func recordsFromBefore(_ now: ClockReading, _ events: [PowerEvent]) -> [TimeInterval] {
        let loginRecords = events.filter { $0.kind == .shutdown || $0.kind == .boot }
        let thisStartup = indexOfStartup(now, in: loginRecords) ?? loginRecords.count
        let sleep = events.filter {
            let at = $0.timestamp.timeIntervalSince1970
            return ($0.kind == .sleep || $0.kind == .wake) && (at <= now.wall - now.elapsed || at > now.wall)
        }
        return datedLater(than: now, loginRecords.prefix(thisStartup + 1) + sleep)
    }

    /// The clocks already say when this startup was. Its record shows which others came before it.
    private static func indexOfStartup(_ now: ClockReading, in loginRecords: [PowerEvent]) -> Int? {
        func distance(_ index: Int) -> TimeInterval {
            abs(loginRecords[index].timestamp.timeIntervalSince1970 - (now.wall - now.elapsed))
        }
        return loginRecords.indices
            .filter { loginRecords[$0].kind == .boot && distance($0) <= recordSlack }
            .min { distance($0) < distance($1) }
    }

    private func timeSinceLast(_ now: ClockReading) -> (awake: TimeInterval, asleep: TimeInterval) {
        let awake = max(0, now.awake - last.awake)
        return (awake, max(0, now.elapsed - last.elapsed - awake))
    }

    private mutating func countStartups(until now: ClockReading, powerEvents: [PowerEvent], loggedInAt: Date?) {
        let bootedAt = now.wall - now.elapsed
        let old = Set(oldRecords)
        let powerEvents = powerEvents.filter { !old.contains($0.timestamp.timeIntervalSince1970) }
        // The shutdown can be recorded just before the last check, but not before the startup it ended.
        let earliest = last.wall - min(Self.recordSlack, last.elapsed)
        let loginRecords = powerEvents.filter { $0.kind == .shutdown || $0.kind == .boot }
        let thisStartup = Self.indexOfStartup(now, in: loginRecords)
        let earlier = loginRecords.indices.filter { index in
            // A startup dated later than the record after it was dated by a clock since put back.
            let isMisdated = loginRecords[index].kind == .boot && index + 1 < loginRecords.count
                && loginRecords[index + 1].timestamp < loginRecords[index].timestamp
            // Anything written after this startup is from this time on, not the last.
            return index < thisStartup ?? .max && !isMisdated
        }.map { loginRecords[$0] }

        // Shutdowns end a sleep too, so they needn't come after a wake.
        enum State { case on, asleep, off }
        var state = wasResting ? State.asleep : .on
        var cursor = last.wall
        func total(ifOn: WritableKeyPath<ClockTotals<TimeInterval>, TimeInterval>) -> WritableKeyPath<ClockTotals<TimeInterval>, TimeInterval> {
            switch state {
            case .on: ifOn
            case .asleep: \.asleep
            case .off: \.poweredOff
            }
        }
        let records = (earlier + powerEvents.filter {
            ($0.kind == .sleep || $0.kind == .wake) && $0.timestamp.timeIntervalSince1970 <= bootedAt
        })
            .sorted { $0.timestamp < $1.timestamp }
        for record in records {
            let recordedAt = record.timestamp.timeIntervalSince1970
            guard recordedAt >= earliest, record.kind != .wake || state == .asleep else { continue }
            let at = max(recordedAt, cursor)
            totals[keyPath: total(ifOn: record.kind == .boot ? \.powerLost : \.stopped)] += at - cursor
            switch record.kind {
            case .shutdown: state = .off
            case .sleep: if state == .on { state = .asleep }
            case .boot, .wake: state = .on
            }
            cursor = at
        }

        totals[keyPath: total(ifOn: \.powerLost)] += max(0, bootedAt - cursor)
        // Losing power in its sleep takes nothing from the time the Mac was awake.
        let endedIn: WritableKeyPath<ClockTotals<TimeInterval>, TimeInterval> = state == .on ? \.powerLost : \.poweredOff
        // With FileVault, Nightloch can't start until someone unlocks the Mac, and nobody can use
        // it before then. So a late start is measured from the first login, not from startup.
        let late = loggedInAt.map { min(now.awake, now.wall - $0.timeIntervalSince1970) } ?? 0
        if late <= Self.ordinaryStartup {
            totals[keyPath: endedIn] += now.elapsed
        } else {
            totals.stopped += late
            totals.asleep += max(0, now.elapsed - now.awake)
            totals[keyPath: endedIn] += now.awake - late
        }
    }
}
