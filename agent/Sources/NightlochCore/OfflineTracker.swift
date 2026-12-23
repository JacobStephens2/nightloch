import Foundation

public struct OfflinePeriod: Sendable, Equatable, Codable {
    public let startedAt: Date
    public let endedAt: Date

    public init(startedAt: Date, endedAt: Date) {
        self.startedAt = startedAt
        self.endedAt = endedAt
    }
}

/// Remembers when the Mac had no network connection, so it can explain its
/// silence after reconnecting. Kept only in memory: if the daemon stops, the
/// silence stays unexplained, which is the point.
public struct OfflineTracker: Sendable {
    /// Polls run every 5 s. A longer break means the daemon was asleep or
    /// suspended, so it can't say what happened in between.
    private static let longestPollBreak: TimeInterval = 60
    /// Past this, the oldest are dropped and that silence goes unexplained.
    private static let capacity = 1000

    public private(set) var unreported: [OfflinePeriod] = []
    private var current: OfflinePeriod?
    private var heldHeartbeats = 0
    private let maxHeldHeartbeats: Int

    public init(maxHeldHeartbeats: Int = 12) {
        self.maxHeldHeartbeats = maxHeldHeartbeats
    }

    /// What to tell the server: every outage it hasn't been told about, and any still
    /// under way. Once that ends it's reported again with the same start, which replaces it.
    public var reportable: [OfflinePeriod] {
        guard let current, current.endedAt > current.startedAt else { return unreported }
        return unreported + [current]
    }

    /// Returns true when the Mac has just reconnected.
    @discardableResult
    public mutating func poll(connected: Bool, at now: Date) -> Bool {
        let wasOffline = current != nil
        if let open = current {
            let sinceLastPoll = now.timeIntervalSince(open.endedAt)
            if sinceLastPoll >= 0 && sinceLastPoll <= Self.longestPollBreak {
                current = OfflinePeriod(startedAt: open.startedAt, endedAt: now)
            } else {
                close()
            }
        }
        if connected {
            close()
        } else if current == nil {
            current = OfflinePeriod(startedAt: now, endedAt: now)
        }
        let reconnected = connected && wasOffline
        if reconnected { heldHeartbeats = 0 }
        return reconnected
    }

    public mutating func reportDelivered() {
        unreported = []
        heldHeartbeats = 0
    }

    /// The next Heartbeat or wake report settles the gap, so it waits for this one.
    /// Returns true once it has waited long enough and should be sent anyway. Only tries
    /// since the Mac last reconnected count. With no network, nothing else could be sent either.
    public mutating func reportFailed(connected: Bool) -> Bool {
        guard connected else { return false }
        heldHeartbeats += 1
        return heldHeartbeats > maxHeldHeartbeats
    }

    private mutating func close() {
        if let open = current, open.endedAt > open.startedAt {
            unreported = (unreported + [open]).suffix(Self.capacity)
        }
        current = nil
    }
}
