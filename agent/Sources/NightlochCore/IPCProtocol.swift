import Foundation

/// What the user agent sends nightlochd each poll. It carries window facts, how dark
/// the sampled windows were, and which processes play sound: never pixels.
public struct UserAgentReport: Sendable, Equatable, Codable {
    public let timestamp: Date
    public let screenRecordingGranted: Bool
    public let windows: [WindowSnapshot]
    public let windowDarkness: [WindowDarkness]
    public let audioStates: [AudioStateSnapshot]

    public init(
        timestamp: Date,
        screenRecordingGranted: Bool,
        windows: [WindowSnapshot],
        windowDarkness: [WindowDarkness] = [],
        audioStates: [AudioStateSnapshot] = []
    ) {
        self.timestamp = timestamp
        self.screenRecordingGranted = screenRecordingGranted
        self.windows = windows
        self.windowDarkness = windowDarkness
        self.audioStates = audioStates
    }

    private enum CodingKeys: String, CodingKey {
        case timestamp, screenRecordingGranted, windows, windowDarkness, audioStates
    }

    /// Reports from an older user agent have no darkness or sound; read them as empty.
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        timestamp = try container.decode(Date.self, forKey: .timestamp)
        screenRecordingGranted = try container.decode(Bool.self, forKey: .screenRecordingGranted)
        windows = try container.decode([WindowSnapshot].self, forKey: .windows)
        windowDarkness = try container.decodeIfPresent([WindowDarkness].self, forKey: .windowDarkness) ?? []
        audioStates = try container.decodeIfPresent([AudioStateSnapshot].self, forKey: .audioStates) ?? []
    }
}

public enum NightlochIPC {
    public static let defaultSocketPath = "/var/run/nightloch-agent.sock"
}

/// Which windows the user agent samples for protected video: ordinary on-screen
/// windows of apps playing sound. Everything else is never captured.
public enum ProtectedVideoSampling {
    /// Smaller windows (badges, mini players) can't hold a film worth reporting.
    public static let minimumSide = 200

    public static func windowsToSample(windows: [WindowSnapshot], audioStates: [AudioStateSnapshot]) -> [WindowSnapshot] {
        let playing = Set(audioStates.filter(\.isPlayingAudio).map(\.appPID))
        return windows.filter { window in
            window.isOnScreen
                && window.layer == 0
                && (window.width ?? 0) >= minimumSide
                && (window.height ?? 0) >= minimumSide
                && playing.contains(window.ownerPID)
        }
    }
}
