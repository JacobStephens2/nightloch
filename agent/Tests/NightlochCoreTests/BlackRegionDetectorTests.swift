import XCTest
@testable import NightlochCore

final class BlackRegionDetectorTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_765_408_800) // 2026-12-10T23:20:00Z

    private func makeFrame(pid: Int32 = 500, owner: String = "Safari", luma: UInt8, count: Int = 100) -> FrameSample {
        FrameSample(pid: pid, ownerName: owner, width: 10, height: 10, lumaBytes: [UInt8](repeating: luma, count: count))
    }

    func testBlackRegionWithAudioPersistingTriggersAndEmitsNoPixels() throws {
        let engine = AgentEngine(
            secretKey: "nightloch-test-secret-key",
            startedAt: t0,
            blackRegionConfig: BlackRegionConfig(lumaThreshold: 12, minDarkFraction: 0.25, minPersistenceSeconds: 10)
        )
        let darkness = [WindowDarkness(pid: 500, ownerName: "Safari", darkFraction: 1.0)]
        let audio = [AudioStateSnapshot(pid: 500, ownerName: "Safari", isPlayingAudio: true)]
        func poll(_ offset: TimeInterval) -> [DetectionPayload] {
            engine.evaluatePoll(snapshot: SystemSnapshot(
                timestamp: t0.addingTimeInterval(offset),
                macName: "MacBook-Pro",
                hardwareSerial: "C02NIGHTLOCH1",
                uptimeSeconds: 1000,
                monitors: MonitorSnapshot(everAccountableRunning: true, sipEnabled: true, userAgentReachable: true, nightlochScreenRecordingGranted: true),
                windowDarkness: darkness,
                audioStates: audio
            )).filter { $0.signal == .protectedVideo }
        }

        // First sighting starts persistence timer -> no alert yet
        XCTAssertTrue(poll(0).isEmpty)

        // At 9 seconds -> still below 10s threshold
        XCTAssertTrue(poll(9).isEmpty)

        // At 10 seconds -> fires protected_video alert with zero pixel/frame data in JSON
        let fired = poll(10)
        XCTAssertEqual(fired.count, 1)
        let r2 = try fired.map { try engine.buildDetection($0, sentAt: t0.addingTimeInterval(10)) }

        let bodyText = try XCTUnwrap(String(data: r2[0].body, encoding: .utf8))
        XCTAssertFalse(bodyText.contains("lumaBytes"))
        XCTAssertFalse(bodyText.contains("thumbnail"))
        XCTAssertFalse(bodyText.contains("pixel"))

        let decoded = try CanonicalJSON.decode(DetectionPayload.self, from: r2[0].body)
        XCTAssertEqual(decoded.signal, .protectedVideo)
        XCTAssertEqual(decoded.subject, "Safari")
    }

    func testBlackWithoutAudioSendsNothing() throws {
        let detector = BlackRegionDetector(config: BlackRegionConfig(lumaThreshold: 12, minDarkFraction: 0.25, minPersistenceSeconds: 10))
        let frame = makeFrame(luma: 0)
        let silent = [AudioStateSnapshot(pid: 500, ownerName: "Safari", isPlayingAudio: false)]

        XCTAssertTrue(detector.evaluate(frames: [frame], audioStates: silent, now: t0, macName: "MacBook-Pro").isEmpty)
        XCTAssertTrue(detector.evaluate(frames: [frame], audioStates: silent, now: t0.addingTimeInterval(30), macName: "MacBook-Pro").isEmpty)
    }

    func testDarkUIUnderThresholdAndNormalFrameSendNothing() throws {
        let detector = BlackRegionDetector(config: BlackRegionConfig(lumaThreshold: 12, minDarkFraction: 0.25, minPersistenceSeconds: 10))
        let audio = [AudioStateSnapshot(pid: 500, ownerName: "Xcode", isPlayingAudio: true)]

        // Dark UI gray (luma 28 > threshold 12)
        let darkUI = makeFrame(pid: 500, owner: "Xcode", luma: 28)
        XCTAssertTrue(detector.evaluate(frames: [darkUI], audioStates: audio, now: t0, macName: "MacBook-Pro").isEmpty)
        XCTAssertTrue(detector.evaluate(frames: [darkUI], audioStates: audio, now: t0.addingTimeInterval(30), macName: "MacBook-Pro").isEmpty)

        // Small black badge (10% < 25% area)
        let smallDark = FrameSample(
            pid: 500,
            ownerName: "Xcode",
            width: 10,
            height: 10,
            lumaBytes: [UInt8](repeating: 0, count: 10) + [UInt8](repeating: 200, count: 90)
        )
        XCTAssertTrue(detector.evaluate(frames: [smallDark], audioStates: audio, now: t0, macName: "MacBook-Pro").isEmpty)
        XCTAssertTrue(detector.evaluate(frames: [smallDark], audioStates: audio, now: t0.addingTimeInterval(30), macName: "MacBook-Pro").isEmpty)
    }
}
