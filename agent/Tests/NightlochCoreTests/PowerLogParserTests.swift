import XCTest
@testable import NightlochCore

final class PowerLogParserTests: XCTestCase {
    func testParsesRecordedPmsetLogOutput() {
        let sample = """
        2026-12-10 22:00:05 -0500 Sleep               \tEntering Sleep state due to 'Clamshell Sleep':TCPKeepAlive=inactive
        2026-12-11 02:15:00 -0500 DarkWake            \tDarkWake from Deep Idle [CDN] due to RTC/Maintenance
        2026-12-11 06:00:00 -0500 Wake                \tWake from Deep Idle [CDNVA] : due to EC.LidOpen/Lid Open
        2026-12-11 09:30:12 -0500 Shutdown            \tShutdown cause: 5
        2026-12-11 09:31:00 -0500 Start               \tKernel Boot
        random non-timestamped line
        """

        let events = PowerLogParser.parse(sample)
        XCTAssertEqual(events.map(\.kind), [.sleep, .wake, .shutdown, .boot])
        XCTAssertEqual(events.count, 4)
        XCTAssertTrue(events[0].timestamp < events[1].timestamp)
        XCTAssertTrue(events[2].timestamp < events[3].timestamp)
    }

    func testIgnoresMalformedAndEmptyLines() {
        let sample = """

        Timestamp                       Domain              \tMessage
        ----------------------------------------------------------------------
        2026-12-10 22:00:05 -0500 Assertions          \tPID 123(powerd) Created InternalPreventSleep
        """

        let events = PowerLogParser.parse(sample)
        XCTAssertTrue(events.isEmpty)
    }

    // Captured from `pmset -g log` on 2026-12-12: a closed lid on AC wakes in the
    // background (DarkWake) every hour or so before the user opens it.
    private let overnightLog = """
    2026-12-12 06:12:56 -0500 Sleep               \tEntering Sleep state due to 'Maintenance Sleep':TCPKeepAlive=active Using AC (Charge:100%) 90 secs
    2026-12-12 06:28:03 -0500 DarkWake            \tDarkWake from Deep Idle [CDNPB] : due to NUB.SPMI0Sw3IRQ nub-spmi0.0x02 nub-spmi-a0.0x3F rtc/Maintenance
    2026-12-12 07:42:31 -0500 Sleep               \tEntering Sleep state due to 'Maintenance Sleep':TCPKeepAlive=active Using AC (Charge:100%) 50 secs
    2026-12-12 07:50:58 -0500 DarkWake            \tDarkWake from Deep Idle [CDNPB] : due to smc.sysState.Wake(0x70070000) wifibt SMC.OutboxNotEmpty
    """

    // From the same log, 2026-12-13: bookkeeping lines that mention waking but
    // are not wakes. Reading them as wakes ended every sleep seconds after it began.
    private let closedLidWithBookkeeping = """
    2026-12-13 10:08:43 -0500 DarkWake            \tDarkWake from Deep Idle [CDNP] : due to smc.sysState.Wake(0x70070000) wifibt
    2026-12-13 10:08:43 -0500 Kernel Client Acks  \tDelays to Wake notifications: [AppleCS42L84Audio driver is slow(msg: DidChangeState)]
    2026-12-13 10:08:53 -0500 Sleep               \tEntering Sleep state due to 'Maintenance Sleep':TCPKeepAlive=active Using Batt (Charge:90%)
    2026-12-13 10:08:54 -0500 Wake Requests       \t[process=dasd request=SleepService deltaSecs=900]
    """
    private let lidOpened = """

    2026-12-13 10:41:39 -0500 Wake                \tWake from Deep Idle [CDNVA] : due to smc.sysState.Wake(0x70070000) lid SMC.OutboxNotEmpty
    """

    func testBookkeepingLinesAreNotWakes() {
        XCTAssertEqual(PowerLogParser.parse(closedLidWithBookkeeping).map(\.kind), [.sleep])
        XCTAssertEqual(PowerLogParser.parse(closedLidWithBookkeeping + lidOpened).map(\.kind), [.sleep, .wake])
    }

    func testFullyAwakeOnlyAfterAFullWake() {
        XCTAssertFalse(PowerLogParser.isFullyAwake(overnightLog)) // last line: DarkWake
        XCTAssertFalse(PowerLogParser.isFullyAwake(closedLidWithBookkeeping)) // last transition: Sleep
        XCTAssertTrue(PowerLogParser.isFullyAwake(closedLidWithBookkeeping + lidOpened))
    }

    func testDarkWakePromotedToFullWakeCountsAsAWake() {
        let promoted = overnightLog + """

        2026-12-12 08:49:06 -0500 Wake                \tDarkWake to FullWake from Deep Idle [CDNVAPB] : due to Notification Using AC (Charge:100%) 4 secs
        """
        XCTAssertTrue(PowerLogParser.isFullyAwake(promoted))
        XCTAssertEqual(PowerLogParser.parse(promoted).last?.kind, .wake)
    }

    func testEventsSinceDropsOlderHistory() {
        let cutoff = ISO8601DateFormatter().date(from: "2026-12-12T12:00:00Z")!
        let events = PowerLogParser.parse(overnightLog, since: cutoff)
        XCTAssertEqual(events.count, 1) // only the 07:42 EST (12:42Z) sleep
    }
}
