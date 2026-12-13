import XCTest
@testable import NightlochCore

final class SleepTrackerTests: XCTestCase {
    private let dark = "2026-12-13 10:08:43 -0500 DarkWake            \tDarkWake from Deep Idle [CDNP] : due to wifibt"
    private let full = "2026-12-13 10:41:39 -0500 Wake                \tWake from Deep Idle [CDNVA] : due to lid"

    func testHoldsHeartbeatsThroughAnyNumberOfDarkWakes() {
        let tracker = SleepTracker()
        XCTAssertEqual(tracker.next(readLog: { self.full }), .heartbeat)
        tracker.willSleep()
        for _ in 0..<500 {
            XCTAssertEqual(tracker.next(readLog: { self.dark }), .sendSleepNotice)
        }
    }

    func testFullWakeOwesAReportBeforeHeartbeatsResume() {
        let tracker = SleepTracker()
        tracker.willSleep()
        XCTAssertEqual(tracker.next(readLog: { self.full }), .sendWakeReport(log: full))
        XCTAssertEqual(tracker.next(readLog: { self.full }), .sendWakeReport(log: full)) // not delivered yet
        tracker.wakeReported()
        XCTAssertEqual(tracker.next(readLog: { self.full }), .heartbeat)
    }

    func testSleepingAgainWhileReportingKeepsTheHold() {
        let tracker = SleepTracker()
        tracker.willSleep()
        _ = tracker.next(readLog: { self.full })
        tracker.willSleep() // lid closed while the report was in flight
        tracker.wakeReported()
        XCTAssertEqual(tracker.next(readLog: { self.dark }), .sendSleepNotice)
    }

    // Anything unknown must end in Heartbeats or an Alert, never in lasting silence.
    func testUnreadableLogAndUndeliverableReportBothResumeHeartbeats() {
        let unreadable = SleepTracker()
        unreadable.willSleep()
        XCTAssertEqual(unreadable.next(readLog: { nil }), .sendWakeReport(log: ""))

        let undeliverable = SleepTracker(maxWakeReportAttempts: 3)
        undeliverable.willSleep()
        for _ in 0..<3 { _ = undeliverable.next(readLog: { self.full }) }
        XCTAssertEqual(undeliverable.next(readLog: { self.full }), .heartbeat)
    }
}
