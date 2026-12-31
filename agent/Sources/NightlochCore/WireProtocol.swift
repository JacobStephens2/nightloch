import Foundation

public enum SignalType: String, Sendable, Equatable, Codable {
    case captureHiddenWindow = "capture_hidden_window"
    case protectedVideo = "protected_video"
    case torRelayConnection = "tor_relay_connection"
    case torProcess = "tor_process"
    case relayListStale = "relay_list_stale"
}

public enum NoticeType: String, Sendable, Equatable, Codable {
    case sleep
    case shutdown
}

public struct NoticePayload: Sendable, Equatable, Codable {
    public let kind: String
    public let macName: String
    public let noticeType: NoticeType
    public let serial: String
    public let timestamp: Date

    public init(macName: String, noticeType: NoticeType, serial: String, timestamp: Date) {
        self.kind = "notice"
        self.macName = macName
        self.noticeType = noticeType
        self.serial = serial
        self.timestamp = timestamp
    }
}

public struct WakePayload: Sendable, Equatable, Codable {
    public let clocks: ClockReport?
    public let kind: String
    public let macName: String
    public let powerEvents: [PowerEvent]
    public let serial: String
    public let timestamp: Date

    public init(
        clocks: ClockReport? = nil,
        macName: String,
        powerEvents: [PowerEvent],
        serial: String,
        timestamp: Date
    ) {
        self.clocks = clocks
        self.kind = "wake"
        self.macName = macName
        self.powerEvents = powerEvents
        self.serial = serial
        self.timestamp = timestamp
    }
}

public struct OfflinePayload: Sendable, Equatable, Codable {
    public let agentStartedAt: Date
    public let kind: String
    public let macName: String
    public let periods: [OfflinePeriod]
    public let serial: String
    public let timestamp: Date

    public init(agentStartedAt: Date, macName: String, periods: [OfflinePeriod], serial: String, timestamp: Date) {
        self.agentStartedAt = agentStartedAt
        self.kind = "offline"
        self.macName = macName
        self.periods = periods
        self.serial = serial
        self.timestamp = timestamp
    }
}

public struct UninstallingPayload: Sendable, Equatable, Codable {
    public let kind: String
    public let macName: String
    public let serial: String
    public let timestamp: Date

    public init(macName: String, serial: String, timestamp: Date) {
        self.kind = "uninstalling"
        self.macName = macName
        self.serial = serial
        self.timestamp = timestamp
    }
}

public struct ActiveDetectionSummary: Sendable, Equatable, Codable {
    public let signal: SignalType
    public let subject: String

    public init(signal: SignalType, subject: String) {
        self.signal = signal
        self.subject = subject
    }
}

public struct HeartbeatPayload: Sendable, Equatable, Codable {
    public let activeDetections: [ActiveDetectionSummary]
    public let agentVersion: String?
    public let clocks: ClockReport?
    public let kind: String
    public let macName: String
    public let monitors: MonitorSnapshot
    public let relayListVersion: String?
    public let serial: String
    public let timestamp: Date
    public let uptimeSeconds: Int

    public init(
        activeDetections: [ActiveDetectionSummary],
        agentVersion: String? = nil,
        clocks: ClockReport? = nil,
        macName: String,
        monitors: MonitorSnapshot,
        relayListVersion: String?,
        serial: String,
        timestamp: Date,
        uptimeSeconds: Int
    ) {
        self.activeDetections = activeDetections
        self.agentVersion = agentVersion
        self.clocks = clocks
        self.kind = "heartbeat"
        self.macName = macName
        self.monitors = monitors
        self.relayListVersion = relayListVersion
        self.serial = serial
        self.timestamp = timestamp
        self.uptimeSeconds = uptimeSeconds
    }
}

public struct DetectionPayload: Sendable, Equatable, Codable {
    public let detail: String
    public let kind: String
    public let macName: String
    public let signal: SignalType
    public let subject: String
    public let timestamp: Date

    public init(
        detail: String,
        macName: String,
        signal: SignalType,
        subject: String,
        timestamp: Date
    ) {
        self.detail = detail
        self.kind = "detection"
        self.macName = macName
        self.signal = signal
        self.subject = subject
        self.timestamp = timestamp
    }
}

public struct RelayListWireUpdate: Sendable, Equatable, Codable {
    public let endpoints: [String]?
    public let fetchedAt: Date?
    public let ips: [String]?
    public let status: String
    public let version: String?

    public init(
        endpoints: [String]? = nil,
        fetchedAt: Date? = nil,
        ips: [String]? = nil,
        status: String,
        version: String? = nil
    ) {
        self.endpoints = endpoints
        self.fetchedAt = fetchedAt
        self.ips = ips
        self.status = status
        self.version = version
    }
}

public struct HeartbeatResponse: Sendable, Equatable, Codable {
    public let ok: Bool
    public let relayList: RelayListWireUpdate
}

public enum CanonicalJSON {
    private static func formatISO(_ date: Date) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        f.timeZone = TimeZone(secondsFromGMT: 0)
        return f.string(from: date)
    }

    private static func parseISO(_ str: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        f.timeZone = TimeZone(secondsFromGMT: 0)
        if let d = f.date(from: str) { return d }

        let frac = ISO8601DateFormatter()
        frac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        frac.timeZone = TimeZone(secondsFromGMT: 0)
        return frac.date(from: str)
    }

    public static func encode<T: Encodable>(_ value: T) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        encoder.dateEncodingStrategy = .custom { date, encoder in
            var container = encoder.singleValueContainer()
            try container.encode(formatISO(date))
        }
        return try encoder.encode(value)
    }

    public static func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let container = try decoder.singleValueContainer()
            let str = try container.decode(String.self)
            if let date = parseISO(str) {
                return date
            }
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Invalid ISO8601 date: \(str)")
        }
        return try decoder.decode(type, from: data)
    }
}
