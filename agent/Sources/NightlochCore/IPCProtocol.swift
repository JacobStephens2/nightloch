import Foundation

public struct UserAgentReport: Sendable, Equatable, Codable {
    public let timestamp: Date
    public let screenRecordingGranted: Bool
    public let windows: [WindowSnapshot]

    public init(timestamp: Date, screenRecordingGranted: Bool, windows: [WindowSnapshot]) {
        self.timestamp = timestamp
        self.screenRecordingGranted = screenRecordingGranted
        self.windows = windows
    }
}

public enum NightlochIPC {
    public static let defaultSocketPath = "/var/run/nightloch-agent.sock"
}
