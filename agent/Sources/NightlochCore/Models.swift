import Foundation

public enum WindowSharingState: Int, Sendable, Equatable, Codable {
    case none = 0
    case readOnly = 1
    case readWrite = 2
}

public struct WindowSnapshot: Sendable, Equatable, Codable {
    public let windowID: UInt32
    public let ownerPID: Int32
    public let ownerName: String?
    public let sharingState: WindowSharingState
    public let isOnScreen: Bool
    public let layer: Int
    /// Window bounds in points. Optional so reports from older agents still decode.
    public let width: Int?
    public let height: Int?

    public init(
        windowID: UInt32,
        ownerPID: Int32,
        ownerName: String?,
        sharingState: WindowSharingState,
        isOnScreen: Bool,
        layer: Int = 0,
        width: Int? = nil,
        height: Int? = nil
    ) {
        self.windowID = windowID
        self.ownerPID = ownerPID
        self.ownerName = ownerName
        self.sharingState = sharingState
        self.isOnScreen = isOnScreen
        self.layer = layer
        self.width = width
        self.height = height
    }
}

public struct SocketConnectionSnapshot: Sendable, Equatable, Codable {
    public let pid: Int32
    public let processName: String
    public let remoteAddress: String
    public let remotePort: UInt16

    public init(pid: Int32, processName: String, remoteAddress: String, remotePort: UInt16) {
        self.pid = pid
        self.processName = processName
        self.remoteAddress = remoteAddress
        self.remotePort = remotePort
    }
}

public struct ProcessSnapshot: Sendable, Equatable, Codable {
    public let pid: Int32
    public let name: String
    public let executablePath: String?
    /// A Chrome-engine helper's `--utility-sub-type` value, read only for browser
    /// helpers. The rest of the command line is never kept.
    public let utilitySubType: String?

    public init(pid: Int32, name: String, executablePath: String? = nil, utilitySubType: String? = nil) {
        self.pid = pid
        self.name = name
        self.executablePath = executablePath
        self.utilitySubType = utilitySubType
    }
}

public struct MonitorSnapshot: Sendable, Equatable, Codable {
    public let everAccountableRunning: Bool
    public let everAccountableScreenRecordingGranted: Bool?
    public let sipEnabled: Bool
    public let userAgentReachable: Bool
    public let nightlochScreenRecordingGranted: Bool

    public init(
        everAccountableRunning: Bool,
        everAccountableScreenRecordingGranted: Bool? = nil,
        sipEnabled: Bool,
        userAgentReachable: Bool,
        nightlochScreenRecordingGranted: Bool
    ) {
        self.everAccountableRunning = everAccountableRunning
        self.everAccountableScreenRecordingGranted = everAccountableScreenRecordingGranted
        self.sipEnabled = sipEnabled
        self.userAgentReachable = userAgentReachable
        self.nightlochScreenRecordingGranted = nightlochScreenRecordingGranted
    }
}

public enum PowerEventKind: String, Sendable, Equatable, Codable {
    case sleep
    case wake
    case shutdown
    case boot
}

public struct PowerEvent: Sendable, Equatable, Codable {
    public let kind: PowerEventKind
    public let timestamp: Date

    public init(kind: PowerEventKind, timestamp: Date) {
        self.kind = kind
        self.timestamp = timestamp
    }
}

/// Ephemeral in-memory frame sample (explicitly NOT Codable so pixels can never leave the Mac).
public struct FrameSample: Sendable, Equatable {
    public let pid: Int32
    public let ownerName: String
    public let width: Int
    public let height: Int
    public let lumaBytes: [UInt8]

    public init(pid: Int32, ownerName: String, width: Int, height: Int, lumaBytes: [UInt8]) {
        self.pid = pid
        self.ownerName = ownerName
        self.width = width
        self.height = height
        self.lumaBytes = lumaBytes
    }
}

/// How much of one sampled window was near-black. The pixels it came from never leave
/// the user agent: only this fraction is sent to nightlochd.
public struct WindowDarkness: Sendable, Equatable, Codable {
    public let pid: Int32
    public let ownerName: String
    public let darkFraction: Double

    public init(pid: Int32, ownerName: String, darkFraction: Double) {
        self.pid = pid
        self.ownerName = ownerName
        self.darkFraction = darkFraction
    }
}

/// One process macOS lists as an audio client. Browsers play sound from a helper
/// process (Safari's "Safari Graphics and Media", Chrome's helpers), so
/// `responsiblePID` names the app that owns the helper, when macOS reports one.
public struct AudioStateSnapshot: Sendable, Equatable, Codable {
    public let pid: Int32
    public let ownerName: String
    public let isPlayingAudio: Bool
    public let responsiblePID: Int32?

    public init(pid: Int32, ownerName: String, isPlayingAudio: Bool, responsiblePID: Int32? = nil) {
        self.pid = pid
        self.ownerName = ownerName
        self.isPlayingAudio = isPlayingAudio
        self.responsiblePID = responsiblePID
    }

    /// The app this sound belongs to: the responsible app if known, else the process itself.
    public var appPID: Int32 { responsiblePID ?? pid }
}

/// One address and port a Tor relay listens on.
public struct RelayEndpoint: Sendable, Hashable {
    public let ip: String
    public let port: UInt16

    public init(ip: String, port: UInt16) {
        self.ip = TorDetector.normalizeIP(ip)
        self.port = port
    }

    /// Parses "1.2.3.4:443" or "[2001:db8::1]:443".
    public init?(_ raw: String) {
        guard let colon = raw.lastIndex(of: ":"),
              let port = UInt16(raw[raw.index(after: colon)...]), port != 0
        else { return nil }
        self.init(ip: String(raw[..<colon]), port: port)
        if ip.isEmpty { return nil }
    }
}

public struct RelayListState: Sendable, Equatable {
    public let version: String?
    public let fetchedAt: Date?
    public let ips: Set<String>
    public let endpoints: Set<RelayEndpoint>

    public init(version: String? = nil, fetchedAt: Date? = nil, ips: Set<String> = [], endpoints: [String] = []) {
        self.version = version
        self.fetchedAt = fetchedAt
        self.ips = Set(ips.map(TorDetector.normalizeIP).filter { !$0.isEmpty })
        self.endpoints = Set(endpoints.compactMap { RelayEndpoint($0) })
    }

    /// Matches address and port, because other services (Syncthing relays) share
    /// servers with Tor relays. With no endpoints known, any port on a relay's
    /// address matches: better a false alarm than a missed connection.
    public func matches(_ endpoint: RelayEndpoint) -> Bool {
        endpoints.isEmpty ? ips.contains(endpoint.ip) : endpoints.contains(endpoint)
    }
}

public struct SystemSnapshot: Sendable, Equatable {
    public let timestamp: Date
    public let macName: String
    public let hardwareSerial: String
    public let uptimeSeconds: Int
    public let windows: [WindowSnapshot]
    public let connections: [SocketConnectionSnapshot]
    public let processes: [ProcessSnapshot]
    public let monitors: MonitorSnapshot
    /// Whether the Mac has any network connection, not whether the server is reachable.
    public let networkConnected: Bool
    /// Darkness of the windows the user agent sampled: only those of apps playing sound.
    public let windowDarkness: [WindowDarkness]
    public let audioStates: [AudioStateSnapshot]

    public init(
        timestamp: Date,
        macName: String,
        hardwareSerial: String,
        uptimeSeconds: Int,
        windows: [WindowSnapshot] = [],
        connections: [SocketConnectionSnapshot] = [],
        processes: [ProcessSnapshot] = [],
        monitors: MonitorSnapshot,
        networkConnected: Bool = true,
        windowDarkness: [WindowDarkness] = [],
        audioStates: [AudioStateSnapshot] = []
    ) {
        self.windowDarkness = windowDarkness
        self.audioStates = audioStates
        self.timestamp = timestamp
        self.macName = macName
        self.hardwareSerial = hardwareSerial
        self.uptimeSeconds = uptimeSeconds
        self.windows = windows
        self.connections = connections
        self.processes = processes
        self.monitors = monitors
        self.networkConnected = networkConnected
    }
}

public protocol SystemProbe: Sendable {
    func captureSnapshot() -> SystemSnapshot
}
