import Foundation

public final class AgentEngine: @unchecked Sendable {
    /// Match this to the version tag when building a signed release (ADR 0007).
    public static let releaseVersion = "0.2.2"

    private let agentVersion: String
    private let secretKey: String
    private let macID: String
    private let startedAt: Date
    private let blackRegionDetector: BlackRegionDetector
    public private(set) var relayList: RelayListState
    private var previousPollKeys: Set<String> = []

    public init(
        secretKey: String,
        macID: String? = nil,
        relayList: RelayListState = RelayListState(),
        startedAt: Date = Date(),
        blackRegionConfig: BlackRegionConfig = BlackRegionConfig(),
        agentVersion: String = AgentEngine.releaseVersion
    ) {
        self.secretKey = secretKey
        self.macID = macID ?? "legacy"
        self.relayList = relayList
        self.startedAt = startedAt
        self.blackRegionDetector = BlackRegionDetector(config: blackRegionConfig)
        self.agentVersion = agentVersion
    }

    public func allDetections(for snapshot: SystemSnapshot) -> [DetectionPayload] {
        // Without Screen Recording permission, macOS reports every window as hidden.
        // The failed permission check in the Heartbeat reports the blindness instead.
        let windowDetections = WindowFlagDetector.detect(
            windows: snapshot.monitors.nightlochScreenRecordingGranted ? snapshot.windows : [],
            timestamp: snapshot.timestamp,
            macName: snapshot.macName
        )
        let torDetections = TorDetector.detect(
            connections: snapshot.connections,
            processes: snapshot.processes,
            relayList: relayList,
            now: snapshot.timestamp,
            macName: snapshot.macName,
            agentStartedAt: startedAt
        )
        // Without the permission the samples would be black or missing; report nothing.
        let protectedVideoDetections = blackRegionDetector.evaluate(
            darkness: snapshot.monitors.nightlochScreenRecordingGranted ? snapshot.windowDarkness : [],
            audioStates: snapshot.audioStates,
            now: snapshot.timestamp,
            macName: snapshot.macName
        )
        let browserDRMDetections = BrowserDRMDetector.detect(
            processes: snapshot.processes,
            timestamp: snapshot.timestamp,
            macName: snapshot.macName
        )
        // Both protected-video checks can name the same browser; it's one Episode.
        var seen = Set<String>()
        return (windowDetections + torDetections + protectedVideoDetections + browserDRMDetections).filter {
            seen.insert("\($0.signal.rawValue)|\($0.subject)").inserted
        }
    }

    /// Returns a detection only when it first appears. Heartbeats carry every
    /// active detection each minute, which keeps its Episode open server-side.
    public func evaluatePoll(snapshot: SystemSnapshot) -> [DetectionPayload] {
        let detections = allDetections(for: snapshot)
        let keys = Set(detections.map { "\($0.signal.rawValue)|\($0.subject)" })
        let fresh = detections.filter { !previousPollKeys.contains("\($0.signal.rawValue)|\($0.subject)") }
        previousPollKeys = keys
        return fresh
    }

    /// Signed when sent, not when seen: the server refuses signatures over 5 minutes old.
    public func buildDetection(_ detection: DetectionPayload, sentAt: Date) throws -> SignedRequest {
        try sign(detection, path: "/v1/detection", sentAt: sentAt)
    }

    public func buildHeartbeat(snapshot: SystemSnapshot, clocks: ClockReport? = nil) throws -> SignedRequest {
        let summaries = allDetections(for: snapshot).map {
            ActiveDetectionSummary(signal: $0.signal, subject: $0.subject)
        }
        let payload = HeartbeatPayload(
            activeDetections: summaries,
            agentVersion: agentVersion,
            clocks: clocks,
            macName: snapshot.macName,
            monitors: snapshot.monitors,
            relayListVersion: relayList.version,
            serial: snapshot.hardwareSerial,
            timestamp: snapshot.timestamp,
            uptimeSeconds: snapshot.uptimeSeconds
        )
        return try sign(payload, path: "/v1/heartbeat", sentAt: snapshot.timestamp)
    }

    public func buildNotice(
        type: NoticeType,
        macName: String,
        serial: String,
        timestamp: Date
    ) throws -> SignedRequest {
        let payload = NoticePayload(
            macName: macName,
            noticeType: type,
            serial: serial,
            timestamp: timestamp
        )
        return try sign(payload, path: "/v1/notice", sentAt: timestamp)
    }

    public func buildWake(
        macName: String,
        serial: String,
        powerEvents: [PowerEvent],
        clocks: ClockReport? = nil,
        timestamp: Date
    ) throws -> SignedRequest {
        let payload = WakePayload(
            clocks: clocks,
            macName: macName,
            powerEvents: powerEvents,
            serial: serial,
            timestamp: timestamp
        )
        return try sign(payload, path: "/v1/wake", sentAt: timestamp)
    }

    /// Carries when this daemon started, so the server can tell a gap it ran through from one it didn't.
    public func buildOffline(
        periods: [OfflinePeriod],
        macName: String,
        serial: String,
        timestamp: Date
    ) throws -> SignedRequest {
        let payload = OfflinePayload(
            agentStartedAt: startedAt,
            macName: macName,
            periods: periods,
            serial: serial,
            timestamp: timestamp
        )
        return try sign(payload, path: "/v1/offline", sentAt: timestamp)
    }

    public func buildUninstalling(
        macName: String,
        serial: String,
        timestamp: Date
    ) throws -> SignedRequest {
        let payload = UninstallingPayload(
            macName: macName,
            serial: serial,
            timestamp: timestamp
        )
        return try sign(payload, path: "/v1/uninstalling", sentAt: timestamp)
    }

    private func sign<T: Encodable>(_ payload: T, path: String, sentAt: Date) throws -> SignedRequest {
        WireSigner.sign(
            path: path,
            body: try CanonicalJSON.encode(payload),
            timestamp: Int64(sentAt.timeIntervalSince1970),
            secretKey: secretKey,
            macID: macID
        )
    }

    public func applyHeartbeatResponse(_ response: HeartbeatResponse) {
        guard response.relayList.status == "updated" else {
            return
        }
        let ips = response.relayList.ips ?? []
        relayList = RelayListState(
            version: response.relayList.version,
            fetchedAt: response.relayList.fetchedAt,
            ips: Set(ips),
            endpoints: response.relayList.endpoints ?? []
        )
    }
}
