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

    func testLatestWakeIsDarkWhileLidStaysClosed() {
        XCTAssertTrue(PowerLogParser.latestWakeIsDark(overnightLog))
    }

    func testLatestWakeIsNotDarkOnceLidOpens() {
        let opened = overnightLog + """

        2026-12-12 08:05:43 -0500 Sleep               \tEntering Sleep state due to 'Maintenance Sleep':TCPKeepAlive=active Using Batt (Charge:100%)
        2026-12-12 08:05:53 -0500 Wake                \tWake from Deep Idle [CDNVA] : due to smc.sysState.Wake(0x70070000) lid SMC.OutboxNotEmpty
        """
        XCTAssertFalse(PowerLogParser.latestWakeIsDark(opened))
        // The full Wake closes the night's sleep for the server's gap check.
        XCTAssertEqual(PowerLogParser.parse(opened).map(\.kind), [.sleep, .sleep, .sleep, .wake])
    }

    func testEventsSinceDropsOlderHistory() {
        let cutoff = ISO8601DateFormatter().date(from: "2026-12-12T12:00:00Z")!
        let events = PowerLogParser.parse(overnightLog, since: cutoff)
        XCTAssertEqual(events.count, 1) // only the 07:42 EST (12:42Z) sleep
    }
}
