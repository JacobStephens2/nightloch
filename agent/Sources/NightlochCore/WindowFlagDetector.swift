import Foundation

public enum WindowFlagDetector {
    /// CGWindowLevelForKey(.statusWindow): the menu-bar status item level.
    static let statusWindowLayer = 25
    /// Upper bound for a menu-bar status item (the menu bar is ~24–37 pt tall).
    static let maxStatusItemWidth = 64
    static let maxStatusItemHeight = 40

    public static func detect(
        windows: [WindowSnapshot],
        timestamp: Date,
        macName: String
    ) -> [DetectionPayload] {
        var subjects = Set<String>()

        for window in windows where window.isOnScreen && window.sharingState == .none {
            if isWindowServerStatusItemClone(window) { continue }
            let trimmed = window.ownerName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let subject = trimmed.isEmpty ? "PID \(window.ownerPID)" : trimmed
            subjects.insert(subject)
        }

        return subjects.sorted().map { subject in
            DetectionPayload(
                detail: "window sharing state reported none",
                macName: macName,
                signal: .captureHiddenWindow,
                subject: subject,
                timestamp: timestamp
            )
        }
    }

    /// macOS briefly draws a fading, capture-excluded copy of a menu-bar status item
    /// ("System Status Item Clone", owned by Window Server) when the item animates,
    /// e.g. when a dictation app starts or stops the mic. It hides nothing but a
    /// menu-bar icon, so it is not Capture-Hidden Content. Kept deliberately narrow:
    /// owner, layer, and a known status-item-sized bound must all match.
    static func isWindowServerStatusItemClone(_ window: WindowSnapshot) -> Bool {
        guard window.ownerName == "Window Server",
              window.layer == statusWindowLayer,
              let width = window.width, let height = window.height
        else { return false }
        return width <= maxStatusItemWidth && height <= maxStatusItemHeight
    }
}
