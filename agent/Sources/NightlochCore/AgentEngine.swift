import Foundation

public final class AgentEngine: @unchecked Sendable {
    private let secretKey: String
    private let startedAt: Date
    private let blackRegionDetector: BlackRegionDetector
    public private(set) var relayList: RelayListState
    private var previousPollKeys: Set<String> = []

    public init(
        secretKey: String,
        relayList: RelayListState = RelayListState(),
        startedAt: Date = Date(),
        blackRegionConfig: BlackRegionConfig = BlackRegionConfig()
    ) {
        self.secretKey = secretKey
        self.relayList = relayList
        self.startedAt = startedAt
        self.blackRegionDetector = BlackRegionDetector(config: blackRegionConfig)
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
        return windowDetections + torDetections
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
        let body = try CanonicalJSON.encode(detection)
        let ts = Int64(sentAt.timeIntervalSince1970)
        return WireSigner.sign(path: "/v1/detection", body: body, timestamp: ts, secretKey: secretKey)
    }

    public func evaluateProtectedVideo(
        frames: [FrameSample],
        audioStates: [AudioStateSnapshot],
        now: Date,
        macName: String
    ) throws -> [SignedRequest] {
        let ts = Int64(now.timeIntervalSince1970)
        let detections = blackRegionDetector.evaluate(
            frames: frames,
            audioStates: audioStates,
            now: now,
            macName: macName
        )
        return try detections.map { detection in
            let body = try CanonicalJSON.encode(detection)
            return WireSigner.sign(path: "/v1/detection", body: body, timestamp: ts, secretKey: secretKey)
        }
    }

    public func buildHeartbeat(snapshot: SystemSnapshot) throws -> SignedRequest {
        let summaries = allDetections(for: snapshot).map {
            ActiveDetectionSummary(signal: $0.signal, subject: $0.subject)
        }
        let payload = HeartbeatPayload(
            activeDetections: summaries,
            macName: snapshot.macName,
            monitors: snapshot.monitors,
            relayListVersion: relayList.version,
            serial: snapshot.hardwareSerial,
            timestamp: snapshot.timestamp,
            uptimeSeconds: snapshot.uptimeSeconds
        )
        let body = try CanonicalJSON.encode(payload)
        let ts = Int64(snapshot.timestamp.timeIntervalSince1970)
        return WireSigner.sign(path: "/v1/heartbeat", body: body, timestamp: ts, secretKey: secretKey)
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
        let body = try CanonicalJSON.encode(payload)
        let ts = Int64(timestamp.timeIntervalSince1970)
        return WireSigner.sign(path: "/v1/notice", body: body, timestamp: ts, secretKey: secretKey)
    }

    public func buildWake(
        macName: String,
        serial: String,
        powerEvents: [PowerEvent],
        timestamp: Date
    ) throws -> SignedRequest {
        let payload = WakePayload(
            macName: macName,
            powerEvents: powerEvents,
            serial: serial,
            timestamp: timestamp
        )
        let body = try CanonicalJSON.encode(payload)
        let ts = Int64(timestamp.timeIntervalSince1970)
        return WireSigner.sign(path: "/v1/wake", body: body, timestamp: ts, secretKey: secretKey)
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
        let body = try CanonicalJSON.encode(payload)
        let ts = Int64(timestamp.timeIntervalSince1970)
        return WireSigner.sign(path: "/v1/offline", body: body, timestamp: ts, secretKey: secretKey)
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
        let body = try CanonicalJSON.encode(payload)
        let ts = Int64(timestamp.timeIntervalSince1970)
        return WireSigner.sign(path: "/v1/uninstalling", body: body, timestamp: ts, secretKey: secretKey)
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
