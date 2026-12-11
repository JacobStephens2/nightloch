import CoreGraphics
import Foundation
import NightlochCore

public enum MacOSWindowProbe {
    public static func captureReport(now: Date = Date()) -> UserAgentReport {
        let granted = CGPreflightScreenCaptureAccess()
        let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
        guard let rawList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
            return UserAgentReport(timestamp: now, screenRecordingGranted: granted, windows: [])
        }

        var windows: [WindowSnapshot] = []
        windows.reserveCapacity(rawList.count)

        for entry in rawList {
            let windowID = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0
            let ownerPID = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
            let ownerName = entry[kCGWindowOwnerName as String] as? String
            let rawSharing = (entry[kCGWindowSharingState as String] as? NSNumber)?.intValue ?? 1
            let sharingState = WindowSharingState(rawValue: rawSharing) ?? .readOnly
            let isOnScreen = (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? true
            let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            let bounds = entry[kCGWindowBounds as String] as? [String: Any]
            let width = (bounds?["Width"] as? NSNumber)?.intValue
            let height = (bounds?["Height"] as? NSNumber)?.intValue

            windows.append(
                WindowSnapshot(
                    windowID: windowID,
                    ownerPID: ownerPID,
                    ownerName: ownerName,
                    sharingState: sharingState,
                    isOnScreen: isOnScreen,
                    layer: layer,
                    width: width,
                    height: height
                )
            )
        }

        return UserAgentReport(timestamp: now, screenRecordingGranted: granted, windows: windows)
    }
}
