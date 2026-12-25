import XCTest
@testable import NightlochCore

final class OfflineTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_797_000_000)
    private func at(_ seconds: TimeInterval) -> Date { t0.addingTimeInterval(seconds) }
    private func period(_ start: TimeInterval, _ end: TimeInterval) -> OfflinePeriod {
        OfflinePeriod(startedAt: at(start), endedAt: at(end))
    }
    private func detection(_ subject: String, _ seconds: TimeInterval = 0) -> DetectionPayload {
        DetectionPayload(detail: "d", macName: "MacBook-Pro", signal: .torProcess, subject: subject, timestamp: at(seconds))
    }

    // MARK: When the Mac was offline

    func testOfflineTimeIsReportableOnceTheMacReconnects() {
        var tracker = OfflineTracker()
        tracker.poll(connected: true, at: at(0))
        for second in stride(from: 5.0, through: 700, by: 5) { tracker.poll(connected: false, at: at(second)) }
        XCTAssertEqual(tracker.unreported, [])
        tracker.poll(connected: true, at: at(705))
        XCTAssertEqual(tracker.unreported, [period(5, 705)])
        tracker.reportDelivered()
        XCTAssertEqual(tracker.unreported, [])
    }

    // The server counts offline time as proof that Nightloch was running, so a
    // stretch when it wasn't polling (asleep or suspended) can't be claimed.
    func testTimeWithoutPollsIsNotClaimed() {
        var tracker = OfflineTracker()
        tracker.poll(connected: false, at: at(0))
        tracker.poll(connected: false, at: at(5))
        tracker.poll(connected: false, at: at(3600))
        tracker.poll(connected: false, at: at(3605))
        tracker.poll(connected: true, at: at(9000))
        XCTAssertEqual(tracker.unreported, [period(0, 5), period(3600, 3605)])
    }

    func testStayingConnectedReportsNothing() {
        // Includes the server being unreachable: only the Mac's own connection counts.
        var tracker = OfflineTracker()
        for second in stride(from: 0.0, through: 1200, by: 5) { tracker.poll(connected: true, at: at(second)) }
        XCTAssertEqual(tracker.unreported, [])
    }

    func testHeartbeatWaitsForTheReportButNotForever() {
        var tracker = OfflineTracker(maxHeldHeartbeats: 2)
        XCTAssertFalse(tracker.reportFailed(connected: true))
        XCTAssertFalse(tracker.reportFailed(connected: true))
        XCTAssertTrue(tracker.reportFailed(connected: true))
        tracker.reportDelivered()
        XCTAssertFalse(tracker.reportFailed(connected: true))
    }

    // On 2026-12-22 the Mac woke from sleep with no network. A minute of tries used up the
    // wait, so the wake report went first and the server never saw why the Mac was silent.
    func testTriesWithNoNetworkDoNotUseUpTheWait() {
        var tracker = OfflineTracker(maxHeldHeartbeats: 2)
        for _ in 0..<100 { XCTAssertFalse(tracker.reportFailed(connected: false)) }
        XCTAssertFalse(tracker.reportFailed(connected: true))
        XCTAssertFalse(tracker.reportFailed(connected: true))
        XCTAssertTrue(tracker.reportFailed(connected: true))
    }

    func testEachReconnectionGetsTheFullWait() {
        var tracker = OfflineTracker(maxHeldHeartbeats: 1)
        XCTAssertFalse(tracker.reportFailed(connected: true))
        XCTAssertTrue(tracker.reportFailed(connected: true))
        tracker.poll(connected: false, at: at(0))
        XCTAssertFalse(tracker.reportFailed(connected: false))
        tracker.poll(connected: true, at: at(5))
        XCTAssertFalse(tracker.reportFailed(connected: true))
        XCTAssertTrue(tracker.reportFailed(connected: true))
    }

    // The network can return while a message is being sent, before the next poll notices.
    func testAnOutageStillUnderWayIsReported() {
        var tracker = OfflineTracker()
        tracker.poll(connected: false, at: at(0))
        XCTAssertEqual(tracker.reportable, [])
        tracker.poll(connected: false, at: at(5))
        tracker.poll(connected: false, at: at(700)) // Asleep in between
        tracker.poll(connected: false, at: at(705))
        XCTAssertEqual(tracker.reportable, [period(0, 5), period(700, 705)])
        tracker.reportDelivered()
        XCTAssertEqual(tracker.reportable, [period(700, 705)])
        tracker.poll(connected: true, at: at(710))
        XCTAssertEqual(tracker.reportable, [period(700, 710)], "same start, so the server replaces it")
    }

    func testReconnectingIsNoticedEvenWithOlderOfflineTimeWaiting() {
        var tracker = OfflineTracker()
        XCTAssertFalse(tracker.poll(connected: true, at: at(0)))
        XCTAssertFalse(tracker.poll(connected: false, at: at(5)))
        XCTAssertFalse(tracker.poll(connected: false, at: at(10)))
        XCTAssertFalse(tracker.poll(connected: false, at: at(700)))
        XCTAssertEqual(tracker.unreported, [period(5, 10)])
        XCTAssertTrue(tracker.poll(connected: true, at: at(705)))
        XCTAssertFalse(tracker.poll(connected: true, at: at(710)))
    }

    func testOfflineReportMatchesSharedContract() throws {
        let iso = ISO8601DateFormatter()
        let date = { (raw: String) in try XCTUnwrap(iso.date(from: raw)) }
        let engine = AgentEngine(secretKey: "k", startedAt: try date("2026-12-10T12:00:00Z"))
        let request = try engine.buildOffline(
            periods: [OfflinePeriod(startedAt: date("2026-12-10T22:01:00Z"), endedAt: date("2026-12-10T22:12:00Z"))],
            macName: "MacBook-Pro",
            serial: "C02NIGHTLOCH1",
            timestamp: date("2026-12-10T22:12:05Z")
        )
        let contract = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../contracts/offline.json")
        XCTAssertEqual(request.path, "/v1/offline")
        XCTAssertEqual(String(decoding: request.body, as: UTF8.self), try String(contentsOf: contract, encoding: .utf8))
    }

    // MARK: Detections that couldn't be sent

    func testDetectionsWaitInOrderUntilDelivered() async {
        var outbox = DetectionOutbox()
        outbox.add([detection("a"), detection("b")])
        outbox.add([detection("c", 5)])

        var sent: [String] = []
        let failed = await outbox.flush { sent.append($0.subject); return $0.subject == "a" ? .delivered : .failed }
        XCTAssertFalse(failed)
        XCTAssertEqual(sent, ["a", "b"]) // stops at the first failure

        sent = []
        let delivered = await outbox.flush { sent.append($0.subject); return .delivered }
        XCTAssertTrue(delivered)
        XCTAssertEqual(sent, ["b", "c"])
        XCTAssertTrue(outbox.isEmpty)
    }

    func testARefusedDetectionDoesNotBlockTheRest() async {
        var outbox = DetectionOutbox()
        outbox.add([detection("bad"), detection("good")])
        _ = await outbox.flush { $0.subject == "bad" ? .refused : .delivered }
        XCTAssertTrue(outbox.isEmpty)
    }

    func testAFullOutboxKeepsTheFirstSightingOfEverything() async {
        var outbox = DetectionOutbox(capacity: 3)
        for second in 0..<10 { outbox.add([detection("noisy", TimeInterval(second))]) }
        outbox.add([detection("tor", 10)])
        var sent: [DetectionPayload] = []
        _ = await outbox.flush { sent.append($0); return .delivered }
        XCTAssertEqual(sent, [detection("noisy", 0), detection("noisy", 1), detection("noisy", 2), detection("tor", 10)])
    }

    func testALateDetectionKeepsItsTimeAndIsSignedWhenSent() throws {
        let engine = AgentEngine(secretKey: "k", startedAt: t0)
        let request = try engine.buildDetection(detection("tor"), sentAt: at(7200))
        XCTAssertEqual(request.timestamp, Int64(at(7200).timeIntervalSince1970))
        XCTAssertEqual(try CanonicalJSON.decode(DetectionPayload.self, from: request.body).timestamp, t0)
    }

    // MARK: Waking with no network

    func testWakeReportKeepsTryingWhileOffline() {
        let awake = "2026-12-13 10:41:39 -0500 Wake                \tWake from Deep Idle [CDNVA] : due to lid"
        let tracker = SleepTracker(maxWakeReportAttempts: 2)
        tracker.willSleep()
        for _ in 0..<50 {
            XCTAssertEqual(tracker.next(connected: false, readLog: { awake }), .sendWakeReport(log: awake))
        }
        for _ in 0..<2 {
            XCTAssertEqual(tracker.next(connected: true, readLog: { awake }), .sendWakeReport(log: awake))
        }
        XCTAssertEqual(tracker.next(connected: true, readLog: { awake }), .heartbeat)
    }
}
