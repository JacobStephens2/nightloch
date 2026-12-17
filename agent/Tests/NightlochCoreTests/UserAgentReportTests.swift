import XCTest
@testable import NightlochCore

final class UserAgentReportTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_797_490_000)

    func testReportCarriesDarknessAndSoundButNoPixels() throws {
        let report = UserAgentReport(
            timestamp: now,
            screenRecordingGranted: true,
            windows: [],
            windowDarkness: [WindowDarkness(pid: 27464, ownerName: "Safari", darkFraction: 0.95)],
            audioStates: [AudioStateSnapshot(pid: 77475, ownerName: "Safari Graphics and Media", isPlayingAudio: true, responsiblePID: 27464)]
        )
        let data = try CanonicalJSON.encode(report)
        let text = try XCTUnwrap(String(data: data, encoding: .utf8))
        XCTAssertFalse(text.contains("luma"))
        XCTAssertFalse(text.contains("pixel"))

        let decoded = try CanonicalJSON.decode(UserAgentReport.self, from: data)
        XCTAssertEqual(decoded, report)
    }

    func testReportFromAnOlderUserAgentStillDecodes() throws {
        let older = try CanonicalJSON.encode(UserAgentReport(timestamp: now, screenRecordingGranted: true, windows: []))
        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: older) as? [String: Any])
        object.removeValue(forKey: "windowDarkness")
        object.removeValue(forKey: "audioStates")
        let data = try JSONSerialization.data(withJSONObject: object)

        let decoded = try CanonicalJSON.decode(UserAgentReport.self, from: data)
        XCTAssertEqual(decoded.windowDarkness, [])
        XCTAssertEqual(decoded.audioStates, [])
    }

    func testOnlyWindowsOfAppsPlayingSoundAreSampled() {
        let windows = [
            WindowSnapshot(windowID: 1, ownerPID: 27464, ownerName: "Safari", sharingState: .readOnly, isOnScreen: true, layer: 0, width: 1280, height: 800),
            WindowSnapshot(windowID: 2, ownerPID: 500, ownerName: "Xcode", sharingState: .readOnly, isOnScreen: true, layer: 0, width: 1280, height: 800),
            WindowSnapshot(windowID: 3, ownerPID: 27464, ownerName: "Safari", sharingState: .readOnly, isOnScreen: true, layer: 25, width: 1280, height: 800),
            WindowSnapshot(windowID: 4, ownerPID: 27464, ownerName: "Safari", sharingState: .readOnly, isOnScreen: true, layer: 0, width: 40, height: 40),
        ]
        let audio = [
            AudioStateSnapshot(pid: 77475, ownerName: "Safari Graphics and Media", isPlayingAudio: true, responsiblePID: 27464),
            AudioStateSnapshot(pid: 500, ownerName: "Xcode", isPlayingAudio: false),
        ]
        XCTAssertEqual(ProtectedVideoSampling.windowsToSample(windows: windows, audioStates: audio).map(\.windowID), [1])
    }
}
