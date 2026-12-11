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
}
