import XCTest
@testable import NightlochCore

/// Protected video through the poll seam: the user agent reports how dark each sampled
/// window is and which processes are playing sound; nothing else about the screen.
final class ProtectedVideoPollTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_797_490_000)
    private let safariPID: Int32 = 27464
    private let safariGraphicsPID: Int32 = 77475 // "Safari Graphics and Media"
    private let chromePID: Int32 = 28397
    private let chromeHelperPID: Int32 = 6656
    private let spotifyPID: Int32 = 13998

    private func engine() -> AgentEngine {
        AgentEngine(
            secretKey: "nightloch-test-secret-key",
            startedAt: t0,
            blackRegionConfig: BlackRegionConfig(lumaThreshold: 12, minDarkFraction: 0.25, minPersistenceSeconds: 10)
        )
    }

    private func snapshot(
        at offset: TimeInterval,
        darkness: [WindowDarkness],
        audio: [AudioStateSnapshot],
        screenRecordingGranted: Bool = true
    ) -> SystemSnapshot {
        SystemSnapshot(
            timestamp: t0.addingTimeInterval(offset),
            macName: "MacBook-Pro",
            hardwareSerial: "C02NIGHTLOCH1",
            uptimeSeconds: 1000,
            monitors: MonitorSnapshot(
                everAccountableRunning: true,
                sipEnabled: true,
                userAgentReachable: true,
                nightlochScreenRecordingGranted: screenRecordingGranted
            ),
            windowDarkness: darkness,
            audioStates: audio
        )
    }

    /// Polls at 0s and 10s with the same inputs and returns what the second poll reported.
    private func protectedVideoAfterTenSeconds(
        darkness: [WindowDarkness],
        audio: [AudioStateSnapshot],
        screenRecordingGranted: Bool = true
    ) -> [DetectionPayload] {
        let engine = engine()
        let first = engine.evaluatePoll(snapshot: snapshot(at: 0, darkness: darkness, audio: audio, screenRecordingGranted: screenRecordingGranted))
        XCTAssertTrue(first.filter { $0.signal == .protectedVideo }.isEmpty, "needs 10s of darkness first")
        return engine.evaluatePoll(snapshot: snapshot(at: 10, darkness: darkness, audio: audio, screenRecordingGranted: screenRecordingGranted))
            .filter { $0.signal == .protectedVideo }
    }

    func testSafariSoundFromItsGraphicsProcessCountsForSafari() {
        let found = protectedVideoAfterTenSeconds(
            darkness: [WindowDarkness(pid: safariPID, ownerName: "Safari", darkFraction: 0.95)],
            audio: [AudioStateSnapshot(pid: safariGraphicsPID, ownerName: "Safari Graphics and Media", isPlayingAudio: true, responsiblePID: safariPID)]
        )
        XCTAssertEqual(found.map(\.subject), ["Safari"])
    }

    func testChromeSoundFromItsHelperCountsForChrome() {
        let found = protectedVideoAfterTenSeconds(
            darkness: [WindowDarkness(pid: chromePID, ownerName: "Google Chrome", darkFraction: 0.6)],
            audio: [AudioStateSnapshot(pid: chromeHelperPID, ownerName: "Google Chrome Helper", isPlayingAudio: true, responsiblePID: chromePID)]
        )
        XCTAssertEqual(found.map(\.subject), ["Google Chrome"])
    }

    func testAnotherAppsSoundDoesNotCountForABlackWindow() {
        let found = protectedVideoAfterTenSeconds(
            darkness: [WindowDarkness(pid: safariPID, ownerName: "Safari", darkFraction: 0.95)],
            audio: [
                AudioStateSnapshot(pid: spotifyPID, ownerName: "Spotify", isPlayingAudio: true),
                AudioStateSnapshot(pid: safariGraphicsPID, ownerName: "Safari Graphics and Media", isPlayingAudio: false, responsiblePID: safariPID),
            ]
        )
        XCTAssertTrue(found.isEmpty)
    }

    func testNothingIsReportedWithoutScreenRecordingPermission() {
        let found = protectedVideoAfterTenSeconds(
            darkness: [WindowDarkness(pid: safariPID, ownerName: "Safari", darkFraction: 1.0)],
            audio: [AudioStateSnapshot(pid: safariGraphicsPID, ownerName: "Safari Graphics and Media", isPlayingAudio: true, responsiblePID: safariPID)],
            screenRecordingGranted: false
        )
        XCTAssertTrue(found.isEmpty)
    }

    func testAnotherWindowOfTheSameAppDoesNotHideTheFilm() {
        let audio = [AudioStateSnapshot(pid: safariGraphicsPID, ownerName: "Safari Graphics and Media", isPlayingAudio: true, responsiblePID: safariPID)]
        for darkness in [
            [WindowDarkness(pid: safariPID, ownerName: "Safari", darkFraction: 0.95), WindowDarkness(pid: safariPID, ownerName: "Safari", darkFraction: 0.05)],
            [WindowDarkness(pid: safariPID, ownerName: "Safari", darkFraction: 0.05), WindowDarkness(pid: safariPID, ownerName: "Safari", darkFraction: 0.95)],
        ] {
            XCTAssertEqual(protectedVideoAfterTenSeconds(darkness: darkness, audio: audio).map(\.subject), ["Safari"])
        }
    }

    func testOrdinaryDarkWindowWithSoundReportsNothing() {
        let found = protectedVideoAfterTenSeconds(
            darkness: [WindowDarkness(pid: safariPID, ownerName: "Safari", darkFraction: 0.1)],
            audio: [AudioStateSnapshot(pid: safariGraphicsPID, ownerName: "Safari Graphics and Media", isPlayingAudio: true, responsiblePID: safariPID)]
        )
        XCTAssertTrue(found.isEmpty)
    }

    func testHeartbeatKeepsReportingWhileTheVideoPlays() throws {
        let engine = engine()
        let darkness = [WindowDarkness(pid: safariPID, ownerName: "Safari", darkFraction: 0.95)]
        let audio = [AudioStateSnapshot(pid: safariGraphicsPID, ownerName: "Safari Graphics and Media", isPlayingAudio: true, responsiblePID: safariPID)]
        _ = engine.evaluatePoll(snapshot: snapshot(at: 0, darkness: darkness, audio: audio))
        let playing = snapshot(at: 60, darkness: darkness, audio: audio)
        _ = engine.evaluatePoll(snapshot: playing)

        let heartbeat = try engine.buildHeartbeat(snapshot: playing)
        let decoded = try CanonicalJSON.decode(HeartbeatPayload.self, from: heartbeat.body)
        XCTAssertTrue(decoded.activeDetections.contains { $0.signal == .protectedVideo && $0.subject == "Safari" })
    }
}
