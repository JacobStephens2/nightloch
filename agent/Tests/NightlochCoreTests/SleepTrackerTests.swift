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

    func testAFreshStartOwesAReportBeforeItsFirstHeartbeat() {
        let tracker = SleepTracker(reportOwedAtStart: true)
        XCTAssertEqual(tracker.next(readLog: { self.full }), .sendWakeReport(log: full))
        tracker.wakeReported()
        XCTAssertEqual(tracker.next(readLog: { self.full }), .heartbeat)
    }

    func testRestsFromSleepUntilTheLogShowsAFullWake() {
        let tracker = SleepTracker(reportOwedAtStart: true)
        XCTAssertFalse(tracker.isResting) // nothing has said so yet
        _ = tracker.next(readLog: { self.dark }) // started during a DarkWake
        XCTAssertTrue(tracker.isResting)
        _ = tracker.next(readLog: { self.full })
        XCTAssertFalse(tracker.isResting) // still owes the report, but the Mac is awake
        tracker.wakeReported()
        XCTAssertFalse(tracker.isResting)

        tracker.willSleep()
        XCTAssertTrue(tracker.isResting)
        _ = tracker.next(readLog: {
            tracker.willSleep() // lid closed while the log was read
            return self.full
        })
        XCTAssertTrue(tracker.isResting)
    }

    func testNoticesAFullWakeWhileTheNextStepIsHeldUp() {
        let tracker = SleepTracker()
        tracker.noticeWake(readLog: { XCTFail("not resting"); return nil })
        tracker.willSleep()
        tracker.noticeWake(readLog: { self.dark })
        XCTAssertTrue(tracker.isResting)
        tracker.noticeWake(readLog: {
            tracker.willSleep() // lid closed while the log was read
            return self.full
        })
        XCTAssertTrue(tracker.isResting)
        tracker.noticeWake(readLog: { self.full })
        XCTAssertFalse(tracker.isResting)
        XCTAssertEqual(tracker.next(readLog: { self.full }), .sendWakeReport(log: full)) // still owed
    }

    // If the battery dies during sleep, the log can still end at that sleep after startup.
    func testSleepFromBeforeTheLastStartupDoesNotHoldHeartbeats() {
        let tracker = SleepTracker(reportOwedAtStart: true)
        let logged = ISO8601DateFormatter().date(from: "2026-12-13T15:08:43Z")!
        XCTAssertEqual(tracker.next(bootedAt: logged.addingTimeInterval(-60), readLog: { self.dark }), .sendSleepNotice)
        XCTAssertEqual(tracker.next(bootedAt: logged.addingTimeInterval(60), readLog: { self.dark }), .sendWakeReport(log: dark))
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
