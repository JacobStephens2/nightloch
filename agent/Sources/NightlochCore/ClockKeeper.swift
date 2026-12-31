import Foundation

/// The daemon's one Clock Ledger, safe to use from any queue. It's saved at every check,
/// so the moment Nightloch stopped survives a kill, a crash, or the power going out.
/// Someone with sudo can edit the file, just as they can forge any report (ADR 0002).
public final class ClockKeeper: @unchecked Sendable {
    /// Padding every save to one size means a single write replaces the whole file. Emptying it
    /// first would lose the ledger if the daemon were killed in between.
    private static let fileSize = 1024
    /// Login records can put a shutdown slightly before the last check.
    private static let recordSlack: TimeInterval = 120

    private let lock = NSLock()
    private let path: String
    private let readClocks: @Sendable () -> ClockReading
    private let log: @Sendable (String) -> Void
    private var ledger: ClockLedger
    private var connected = true
    private var saveFailed = false

    /// Picks up the ledger saved at `path`, counting the time since its last check, or begins
    /// a new one. Only if the Mac started up since, `powerEvents` is asked for the shutdowns and
    /// startups since a time, and `firstLogin` for the first login since that startup.
    public init(
        path: String,
        readClocks: @escaping @Sendable () -> ClockReading,
        powerEvents: (Date) -> [PowerEvent],
        firstLogin: (Date) -> Date?,
        log: @escaping @Sendable (String) -> Void
    ) {
        self.path = path
        self.readClocks = readClocks
        self.log = log
        let now = readClocks()
        if var saved = Self.load(path: path, log: log) {
            if saved.last.boot == now.boot {
                saved.restart(now, powerEvents: [], loggedInAt: nil)
            } else {
                saved.restart(
                    now,
                    powerEvents: powerEvents(Date(timeIntervalSince1970: saved.last.wall - Self.recordSlack)),
                    loggedInAt: firstLogin(Date(timeIntervalSince1970: now.wall - now.elapsed))
                )
            }
            ledger = saved
        } else {
            ledger = ClockLedger(startingAt: now)
        }
        try? FileManager.default.createDirectory(
            atPath: (path as NSString).deletingLastPathComponent,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        save()
    }

    /// Counts the time since the last check and returns the ledger as it now stands.
    /// Without `connected`, the network is taken to be as it was at the last check that said.
    @discardableResult
    public func check(connected: Bool? = nil, resting: Bool) -> ClockReport {
        lock.withLock {
            if let connected { self.connected = connected }
            // Read inside the lock, so two queues can't count their readings out of order.
            ledger.tick(readClocks(), connected: self.connected, resting: resting)
            save()
            return ledger.report
        }
    }

    private static func load(path: String, log: (String) -> Void) -> ClockLedger? {
        guard FileManager.default.fileExists(atPath: path) else { return nil }
        guard let data = FileManager.default.contents(atPath: path),
              let saved = try? JSONDecoder().decode(ClockLedger.self, from: data),
              saved.isPlausible
        else {
            log("could not read the clock ledger at \(path), so a new one begins")
            return nil
        }
        return saved
    }

    /// Not flushed to disk: that would cost a write every few seconds to save at most a few
    /// seconds of time after a power loss.
    private func save() {
        guard var data = try? JSONEncoder().encode(ledger) else { return }
        data.append(contentsOf: repeatElement(UInt8(ascii: " "), count: max(0, Self.fileSize - data.count)))
        let file = open(path, O_WRONLY | O_CREAT | O_CLOEXEC, 0o600)
        let written = file < 0 ? -1 : data.withUnsafeBytes { pwrite(file, $0.baseAddress, $0.count, 0) }
        let reason = errno
        if file >= 0 { close(file) }
        if written != data.count && !saveFailed {
            saveFailed = true
            log("could not save the clock ledger to \(path): \(String(cString: strerror(reason)))")
        }
    }
}
