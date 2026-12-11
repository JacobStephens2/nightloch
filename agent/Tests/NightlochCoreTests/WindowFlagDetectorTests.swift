import XCTest
@testable import NightlochCore

final class WindowFlagDetectorTests: XCTestCase {
    private let fixedDate = Date(timeIntervalSince1970: 1_765_408_440) // 2026-12-10T23:14:00Z

    func testAllReadOnlyWindowsProduceNoDetections() {
        let windows = [
            WindowSnapshot(windowID: 1, ownerPID: 100, ownerName: "Safari", sharingState: .readOnly, isOnScreen: true),
            WindowSnapshot(windowID: 2, ownerPID: 101, ownerName: "Terminal", sharingState: .readWrite, isOnScreen: true),
        ]

        let detections = WindowFlagDetector.detect(windows: windows, timestamp: fixedDate, macName: "MacBook-Pro")
        XCTAssertTrue(detections.isEmpty)
    }

    func testSingleNoneWindowProducesDetectionNamingApp() {
        let windows = [
            WindowSnapshot(windowID: 10, ownerPID: 400, ownerName: "Safari", sharingState: .readOnly, isOnScreen: true),
            WindowSnapshot(windowID: 11, ownerPID: 401, ownerName: "MysteryBrowser", sharingState: .none, isOnScreen: true),
        ]

        let detections = WindowFlagDetector.detect(windows: windows, timestamp: fixedDate, macName: "MacBook-Pro")
        XCTAssertEqual(detections.count, 1)
        XCTAssertEqual(detections[0].signal, .captureHiddenWindow)
        XCTAssertEqual(detections[0].subject, "MysteryBrowser")
        XCTAssertEqual(detections[0].detail, "window sharing state reported none")
    }

    func testMultipleNoneWindowsOwnedBySameAppShareOneEpisodeDetection() {
        let windows = [
            WindowSnapshot(windowID: 11, ownerPID: 401, ownerName: "MysteryBrowser", sharingState: .none, isOnScreen: true),
            WindowSnapshot(windowID: 12, ownerPID: 401, ownerName: "MysteryBrowser", sharingState: .none, isOnScreen: true),
            WindowSnapshot(windowID: 13, ownerPID: 402, ownerName: "MysteryBrowser", sharingState: .none, isOnScreen: true),
        ]

        let detections = WindowFlagDetector.detect(windows: windows, timestamp: fixedDate, macName: "MacBook-Pro")
        XCTAssertEqual(detections.count, 1)
        XCTAssertEqual(detections[0].subject, "MysteryBrowser")
    }

    func testEmptyOrNilOwnerNameFallsBackToPID() {
        let windows = [
            WindowSnapshot(windowID: 21, ownerPID: 777, ownerName: nil, sharingState: .none, isOnScreen: true),
            WindowSnapshot(windowID: 22, ownerPID: 888, ownerName: "   ", sharingState: .none, isOnScreen: true),
        ]

        let detections = WindowFlagDetector.detect(windows: windows, timestamp: fixedDate, macName: "MacBook-Pro")
        XCTAssertEqual(detections.map(\.subject), ["PID 777", "PID 888"])
    }

    // Captured live 2026-12-11T17:37:35Z while dictating with VoiceInk: macOS draws a
    // fading, capture-excluded clone of a menu-bar status item ("System Status Item Clone").
    func testWindowServerStatusItemCloneIsIgnored() {
        let windows = [
            WindowSnapshot(windowID: 151214, ownerPID: 410, ownerName: "Window Server", sharingState: .none, isOnScreen: true, layer: 25, width: 22, height: 15),
        ]

        let detections = WindowFlagDetector.detect(windows: windows, timestamp: fixedDate, macName: "MacBook-Pro")
        XCTAssertTrue(detections.isEmpty)
    }

    func testWindowServerNoneWindowStillReportedWhenNotStatusItemSized() {
        let windows = [
            // Same owner and layer, but far larger than a menu-bar item.
            WindowSnapshot(windowID: 1, ownerPID: 410, ownerName: "Window Server", sharingState: .none, isOnScreen: true, layer: 25, width: 1512, height: 982),
            // Status-item sized, but not at the status-bar layer.
            WindowSnapshot(windowID: 2, ownerPID: 410, ownerName: "Window Server", sharingState: .none, isOnScreen: true, layer: 0, width: 22, height: 15),
            // Size unknown (report from an older agent).
            WindowSnapshot(windowID: 3, ownerPID: 410, ownerName: "Window Server", sharingState: .none, isOnScreen: true, layer: 25),
        ]

        for window in windows {
            let detections = WindowFlagDetector.detect(windows: [window], timestamp: fixedDate, macName: "MacBook-Pro")
            XCTAssertEqual(detections.map(\.subject), ["Window Server"], "window \(window.windowID) should still be reported")
        }
    }

    func testOtherAppStatusSizedNoneWindowIsStillReported() {
        let windows = [
            WindowSnapshot(windowID: 5, ownerPID: 500, ownerName: "MysteryBrowser", sharingState: .none, isOnScreen: true, layer: 25, width: 22, height: 15),
        ]

        let detections = WindowFlagDetector.detect(windows: windows, timestamp: fixedDate, macName: "MacBook-Pro")
        XCTAssertEqual(detections.map(\.subject), ["MysteryBrowser"])
    }

    func testOffScreenNoneWindowsAreIgnored() {
        let windows = [
            WindowSnapshot(windowID: 31, ownerPID: 900, ownerName: "HiddenApp", sharingState: .none, isOnScreen: false),
        ]

        let detections = WindowFlagDetector.detect(windows: windows, timestamp: fixedDate, macName: "MacBook-Pro")
        XCTAssertTrue(detections.isEmpty)
    }
}
