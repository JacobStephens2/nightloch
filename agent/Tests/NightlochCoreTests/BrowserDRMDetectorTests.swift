import XCTest
@testable import NightlochCore

/// Chrome-based browsers start a DRM helper while protected video plays (#73).
/// Synthetic process lists only.
final class BrowserDRMDetectorTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_797_490_000)
    private let drm = "media.mojom.CdmServiceBroker"

    private func helper(_ pid: Int32, app: String, subType: String?) -> ProcessSnapshot {
        ProcessSnapshot(
            pid: pid,
            name: "\(app) Helper",
            executablePath: "/Applications/\(app).app/Contents/Frameworks/\(app) Framework.framework/Versions/158.0/Helpers/\(app) Helper.app/Contents/MacOS/\(app) Helper",
            utilitySubType: subType
        )
    }

    private func poll(_ engine: AgentEngine, at offset: TimeInterval, _ processes: [ProcessSnapshot]) -> [DetectionPayload] {
        engine.evaluatePoll(snapshot: SystemSnapshot(
            timestamp: t0.addingTimeInterval(offset),
            macName: "MacBook-Pro",
            hardwareSerial: "C02NIGHTLOCH1",
            uptimeSeconds: 1000,
            processes: processes,
            monitors: MonitorSnapshot(everAccountableRunning: true, sipEnabled: true, userAgentReachable: true, nightlochScreenRecordingGranted: true)
        )).filter { $0.signal == .protectedVideo }
    }

    private func found(_ processes: [ProcessSnapshot]) -> [String] {
        poll(AgentEngine(secretKey: "nightloch-test-secret-key", startedAt: t0), at: 0, processes).map(\.subject)
    }

    func testChromeDRMHelperReportsProtectedVideoForChrome() {
        XCTAssertEqual(found([helper(6656, app: "Google Chrome", subType: drm)]), ["Google Chrome"])
    }

    func testOtherChromeBasedBrowsersReportUnderTheirOwnName() {
        XCTAssertEqual(found([helper(700, app: "Microsoft Edge", subType: drm)]), ["Microsoft Edge"])
        XCTAssertEqual(found([helper(701, app: "Brave Browser", subType: drm)]), ["Brave Browser"])
    }

    func testSpotifyDRMHelperReportsNothing() {
        XCTAssertEqual(found([helper(14055, app: "Spotify", subType: drm)]), [])
    }

    func testChromeHelpersOfOtherKindsReportNothing() {
        XCTAssertEqual(found([
            helper(10, app: "Google Chrome", subType: "audio.mojom.AudioService"),
            helper(11, app: "Google Chrome", subType: "network.mojom.NetworkService"),
            helper(12, app: "Google Chrome", subType: nil),
        ]), [])
    }

    func testHeartbeatKeepsTheEpisodeOpenWhileTheHelperRunsAndOnlyNamesTheBrowser() throws {
        let engine = AgentEngine(secretKey: "nightloch-test-secret-key", startedAt: t0)
        let running = [helper(6656, app: "Google Chrome", subType: drm)]
        let fired = poll(engine, at: 0, running)
        XCTAssertEqual(fired.count, 1)
        XCTAssertTrue(poll(engine, at: 60, running).isEmpty, "already reported; the Heartbeat keeps it open")

        let heartbeat = try engine.buildHeartbeat(snapshot: SystemSnapshot(
            timestamp: t0.addingTimeInterval(60),
            macName: "MacBook-Pro",
            hardwareSerial: "C02NIGHTLOCH1",
            uptimeSeconds: 1060,
            processes: running,
            monitors: MonitorSnapshot(everAccountableRunning: true, sipEnabled: true, userAgentReachable: true, nightlochScreenRecordingGranted: true)
        ))
        let decoded = try CanonicalJSON.decode(HeartbeatPayload.self, from: heartbeat.body)
        XCTAssertEqual(decoded.activeDetections.filter { $0.signal == .protectedVideo }.map(\.subject), ["Google Chrome"])

        let detection = try engine.buildDetection(fired[0], sentAt: t0)
        let body = try XCTUnwrap(String(data: detection.body, encoding: .utf8))
        XCTAssertFalse(body.contains("/Applications"))
        XCTAssertFalse(body.contains("Cdm"))
    }

    func testHeartbeatStopsListingTheBrowserOnceTheHelperExits() throws {
        let engine = AgentEngine(secretKey: "nightloch-test-secret-key", startedAt: t0)
        _ = poll(engine, at: 0, [helper(6656, app: "Google Chrome", subType: drm)])

        let afterTabClosed = SystemSnapshot(
            timestamp: t0.addingTimeInterval(60),
            macName: "MacBook-Pro",
            hardwareSerial: "C02NIGHTLOCH1",
            uptimeSeconds: 1060,
            processes: [helper(10, app: "Google Chrome", subType: "audio.mojom.AudioService")],
            monitors: MonitorSnapshot(everAccountableRunning: true, sipEnabled: true, userAgentReachable: true, nightlochScreenRecordingGranted: true)
        )
        let heartbeat = try engine.buildHeartbeat(snapshot: afterTabClosed)
        let decoded = try CanonicalJSON.decode(HeartbeatPayload.self, from: heartbeat.body)
        XCTAssertFalse(decoded.activeDetections.contains { $0.signal == .protectedVideo })
    }

    func testSameBrowserFromBothChecksIsOneDetection() {
        let engine = AgentEngine(
            secretKey: "nightloch-test-secret-key",
            startedAt: t0,
            blackRegionConfig: BlackRegionConfig(minPersistenceSeconds: 0)
        )
        let snapshot = SystemSnapshot(
            timestamp: t0,
            macName: "MacBook-Pro",
            hardwareSerial: "C02NIGHTLOCH1",
            uptimeSeconds: 1000,
            processes: [helper(6656, app: "Google Chrome", subType: drm)],
            monitors: MonitorSnapshot(everAccountableRunning: true, sipEnabled: true, userAgentReachable: true, nightlochScreenRecordingGranted: true),
            windowDarkness: [WindowDarkness(pid: 28397, ownerName: "Google Chrome", darkFraction: 0.8)],
            audioStates: [AudioStateSnapshot(pid: 6656, ownerName: "Google Chrome Helper", isPlayingAudio: true, responsiblePID: 28397)]
        )
        _ = engine.allDetections(for: snapshot) // the black-area check fires from its second sighting
        let both = engine.allDetections(for: snapshot).filter { $0.signal == .protectedVideo }
        XCTAssertEqual(both.map(\.subject), ["Google Chrome"])
    }
}
