import XCTest
@testable import NightlochCore

/// Clocks a test can move, standing in for the Mac's.
private final class FakeClocks: @unchecked Sendable {
    private let lock = NSLock()
    private var now = ClockReading(boot: "A", awake: 1000, elapsed: 1000, wall: 1_700_000_000)

    var reading: ClockReading {
        get { lock.withLock { now } }
        set { lock.withLock { now = newValue } }
    }

    func pass(awake: TimeInterval = 0, asleep: TimeInterval = 0) {
        lock.withLock {
            now = ClockReading(
                boot: now.boot,
                awake: now.awake + awake,
                elapsed: now.elapsed + awake + asleep,
                wall: now.wall + awake + asleep
            )
        }
    }
}

private final class Log: @unchecked Sendable {
    private let lock = NSLock()
    private var lines: [String] = []
    var count: Int { all.count }
    var all: [String] { lock.withLock { lines } }
    func add(_ line: String) { lock.withLock { lines.append(line) } }
}

final class ClockLedgerTests: XCTestCase {
    private struct SharedCase: Decodable {
        struct Record: Decodable {
            let kind: PowerEventKind
            let at: TimeInterval
        }

        struct Moment: Decodable {
            let boot: String
            let awake: TimeInterval
            let elapsed: TimeInterval
            let wall: TimeInterval
            let network: Bool?
            let resting: Bool?
            let power: [Record]?
            let loggedInAt: TimeInterval?

            var reading: ClockReading { ClockReading(boot: boot, awake: awake, elapsed: elapsed, wall: wall) }

            func powerRecords(since cutoff: Date) -> [PowerEvent] {
                (power ?? []).map { PowerEvent(kind: $0.kind, timestamp: Date(timeIntervalSince1970: $0.at)) }
                    .filter { $0.timestamp >= cutoff }
            }
        }

        struct Step: Decodable {
            let tick: Moment?
            let restart: Moment?
        }

        let name: String
        let device: String?
        let start: Moment
        let steps: [Step]
        let totals: ClockTotals<Int>
    }

    private var directory: URL!
    private var path: String { directory.appendingPathComponent("db/clock-ledger.json").path }

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try FileManager.default.removeItem(at: directory)
    }

    private func keeper(_ clocks: FakeClocks, log: Log = Log()) -> ClockKeeper {
        ClockKeeper(path: path, readClocks: { clocks.reading }, powerRecords: { _ in [] }, firstLogin: { _ in nil }, log: { log.add($0) })
    }

    func testMatchesTheSharedCases() throws {
        let file = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("contracts/clock-ledger-cases.json")
        let cases = try JSONDecoder().decode([SharedCase].self, from: Data(contentsOf: file)).filter { $0.device != "phone" }
        XCTAssertFalse(cases.isEmpty)
        for item in cases {
            var ledger = ClockLedger(startingAt: item.start.reading, powerRecords: item.start.powerRecords)
            for step in item.steps {
                if let tick = step.tick {
                    ledger.tick(
                        tick.reading,
                        connected: try XCTUnwrap(tick.network),
                        resting: try XCTUnwrap(tick.resting),
                        powerRecords: tick.powerRecords
                    )
                } else {
                    let restart = try XCTUnwrap(step.restart, item.name)
                    ledger.restart(restart.reading, powerRecords: restart.powerRecords, firstLogin: { _ in
                        restart.loggedInAt.map { Date(timeIntervalSince1970: $0) }
                    })
                }
            }
            XCTAssertEqual(ledger.report.totals, item.totals, item.name)
        }
    }

    func testPartsOfASecondAddUp() {
        var ledger = ClockLedger(startingAt: ClockReading(boot: "A", awake: 0, elapsed: 0, wall: 0), powerRecords: { _ in [] })
        for step in 1...8 {
            let at = Double(step) * 0.25
            ledger.tick(ClockReading(boot: "A", awake: at, elapsed: at, wall: at), connected: true, resting: false, powerRecords: { _ in [] })
        }
        XCTAssertEqual(ledger.report.totals.online, 2)
    }

    func testANewProcessCarriesOnTheSavedLedger() throws {
        let clocks = FakeClocks()
        let first = keeper(clocks)
        clocks.pass(awake: 5.25)
        let before = first.check(connected: true, resting: false)
        clocks.pass(awake: 90, asleep: 600) // killed

        let after = keeper(clocks).check(resting: false)
        XCTAssertEqual(after.ledgerId, before.ledgerId)
        XCTAssertEqual(after.totals.online, 5)
        XCTAssertEqual(after.totals.stopped, 90)
        XCTAssertEqual(after.totals.asleep, 600)

        let permissions = try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? NSNumber
        XCTAssertEqual(permissions?.intValue, 0o600)
    }

    func testLoginRecordsAreReadOnlyAfterAStartup() {
        let clocks = FakeClocks()
        _ = keeper(clocks)
        clocks.pass(awake: 10)
        _ = ClockKeeper(path: path, readClocks: { clocks.reading }, powerRecords: { _ in
            XCTFail("same startup")
            return []
        }, firstLogin: { _ in
            XCTFail("same startup")
            return nil
        }, log: { _ in })

        clocks.reading = ClockReading(boot: "B", awake: 400, elapsed: 400, wall: 1_700_004_010)
        let asked = Log()
        var startedUp: Date?
        let restarted = ClockKeeper(path: path, readClocks: { clocks.reading }, powerRecords: { since in
            asked.add("\(Int(since.timeIntervalSince1970))")
            return [PowerEvent(kind: .shutdown, timestamp: Date(timeIntervalSince1970: 1_700_000_013))]
        }, firstLogin: { since in
            startedUp = since
            return Date(timeIntervalSince1970: 1_700_003_810)
        }, log: { _ in })
        XCTAssertEqual(asked.all, ["\(1_700_000_010 - 120)"])
        XCTAssertEqual(startedUp, Date(timeIntervalSince1970: 1_700_003_610))
        let totals = restarted.check(resting: false).totals
        XCTAssertEqual(totals.stopped, 10 + 3 + 200) // the restart, then up to the shutdown, then after the login
        XCTAssertEqual(totals.poweredOff, 3597 + 200) // until startup, and until the login
    }

    // The records to ignore after the clock is put back can make the file much longer than usual.
    func testTheFileStaysReadableAsItGrowsAndShrinks() {
        let clocks = FakeClocks()
        let first = keeper(clocks).check(resting: false)
        let wall = clocks.reading.wall
        let records: @Sendable (Date) -> [PowerEvent] = { since in
            (0..<500).map { PowerEvent(kind: .sleep, timestamp: Date(timeIntervalSince1970: wall - 500 + Double($0))) }
                .filter { $0.timestamp >= since }
        }
        for startup in ["A", "B", "C", "D"] {
            // Only the first of these puts the clock back, so later ones have nothing to ignore.
            clocks.reading = ClockReading(boot: startup, awake: 5000, elapsed: 5000, wall: startup == "A" ? wall - 1000 : wall + 20000)
            for _ in 0..<2 {
                let next = ClockKeeper(path: path, readClocks: { clocks.reading }, powerRecords: records, firstLogin: { _ in nil }, log: { XCTFail($0) })
                XCTAssertEqual(next.check(resting: false).ledgerId, first.ledgerId)
            }
        }
    }

    // Beginning again leaves the earlier time unaccounted for, which the server reports.
    func testADamagedFileBeginsANewLedger() throws {
        let clocks = FakeClocks()
        let first = keeper(clocks).check(resting: false)
        let whole = try Data(contentsOf: URL(fileURLWithPath: path))
        let impossible = String(decoding: whole, as: UTF8.self).replacingOccurrences(of: "\"wall\":1700000000", with: "\"wall\":1e300")
        for damaged in [Data(), whole.prefix(60), Data("{}".utf8), Data(impossible.utf8)] {
            try damaged.write(to: URL(fileURLWithPath: path))
            let log = Log()
            let ledger = keeper(clocks, log: log)
            XCTAssertNotEqual(ledger.check(resting: false).ledgerId, first.ledgerId)
            XCTAssertEqual(log.count, 1)
            // The new ledger replaces the damaged file.
            XCTAssertEqual(keeper(clocks).check(resting: false).ledgerId, ledger.check(resting: false).ledgerId)
        }
    }

    func testAFileThatCannotBeSavedIsLoggedOnceAndCountingGoesOn() throws {
        try Data().write(to: directory.appendingPathComponent("db")) // a file where the directory should be
        let clocks = FakeClocks()
        let log = Log()
        let ledger = keeper(clocks, log: log)
        for _ in 0..<3 {
            clocks.pass(awake: 5)
            ledger.check(connected: false, resting: false)
        }
        XCTAssertEqual(ledger.check(resting: false).totals.offline, 15)
        XCTAssertEqual(log.count, 1)
    }

    // The poll, the SIGTERM handler and the sleep handler all use it at once.
    func testChecksFromSeveralQueuesCountEverySecondOnce() {
        let clocks = FakeClocks()
        let ledger = keeper(clocks)
        DispatchQueue.concurrentPerform(iterations: 200) { _ in
            clocks.pass(awake: 1)
            ledger.check(connected: true, resting: false)
        }
        XCTAssertEqual(ledger.check(resting: false).totals.online, 200)
        XCTAssertEqual(keeper(clocks).check(resting: false).totals.online, 200)
    }
}
