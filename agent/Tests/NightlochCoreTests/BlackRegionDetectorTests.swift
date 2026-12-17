import XCTest
@testable import NightlochCore

final class BlackRegionDetectorTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_765_408_800) // 2026-12-10T23:20:00Z
    private let config = BlackRegionConfig(lumaThreshold: 12, minDarkFraction: 0.25, minPersistenceSeconds: 10)

    func testBlackRegionWithAudioPersistingTriggers() {
        let detector = BlackRegionDetector(config: config)
        let darkness = [WindowDarkness(pid: 500, ownerName: "Safari", darkFraction: 1.0)]
        let audio = [AudioStateSnapshot(pid: 500, ownerName: "Safari", isPlayingAudio: true)]

        XCTAssertTrue(detector.evaluate(darkness: darkness, audioStates: audio, now: t0, macName: "MacBook-Pro").isEmpty)
        XCTAssertTrue(detector.evaluate(darkness: darkness, audioStates: audio, now: t0.addingTimeInterval(9), macName: "MacBook-Pro").isEmpty)
        let fired = detector.evaluate(darkness: darkness, audioStates: audio, now: t0.addingTimeInterval(10), macName: "MacBook-Pro")
        XCTAssertEqual(fired.map(\.subject), ["Safari"])
        XCTAssertEqual(fired.map(\.signal), [.protectedVideo])
    }

    func testBlackWithoutAudioSendsNothing() {
        let detector = BlackRegionDetector(config: config)
        let darkness = [WindowDarkness(pid: 500, ownerName: "Safari", darkFraction: 1.0)]
        let silent = [AudioStateSnapshot(pid: 500, ownerName: "Safari", isPlayingAudio: false)]

        XCTAssertTrue(detector.evaluate(darkness: darkness, audioStates: silent, now: t0, macName: "MacBook-Pro").isEmpty)
        XCTAssertTrue(detector.evaluate(darkness: darkness, audioStates: silent, now: t0.addingTimeInterval(30), macName: "MacBook-Pro").isEmpty)
    }

    func testDarkFractionCountsOnlyNearBlackPixels() {
        // Dark UI gray (luma 28) is above the threshold of 12.
        XCTAssertEqual(BlackRegionDetector.computeDarkFraction(lumaBytes: [UInt8](repeating: 28, count: 100), threshold: 12), 0)
        // A small black badge covers 10% of the window: under the 25% minimum.
        let badge = [UInt8](repeating: 0, count: 10) + [UInt8](repeating: 200, count: 90)
        XCTAssertEqual(BlackRegionDetector.computeDarkFraction(lumaBytes: badge, threshold: 12), 0.1, accuracy: 0.0001)
        XCTAssertEqual(BlackRegionDetector.computeDarkFraction(lumaBytes: [], threshold: 12), 0)
    }
}
