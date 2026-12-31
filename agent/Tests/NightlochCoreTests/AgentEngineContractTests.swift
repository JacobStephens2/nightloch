import XCTest
@testable import NightlochCore

private struct HmacVector: Decodable {
    struct MacHeartbeat: Decodable {
        let macId: String
        let key: String
        let signatureHex: String
        let timestamp: Int64
    }

    let body: String
    let key: String
    let signatureHex: String
    let timestamp: Int64
    let macHeartbeat: MacHeartbeat
}

private extension AgentEngine {
    func signedPoll(snapshot: SystemSnapshot) throws -> [SignedRequest] {
        try evaluatePoll(snapshot: snapshot).map { try buildDetection($0, sentAt: snapshot.timestamp) }
    }
}

final class AgentEngineContractTests: XCTestCase {
    private var contractsDir: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("contracts")
    }

    private func loadContract(_ name: String) throws -> Data {
        try Data(contentsOf: contractsDir.appendingPathComponent(name))
    }

    private var sampleClocks: ClockReport {
        var totals = ClockTotals<Int>()
        totals.asleep = 28800
        totals.offline = 300
        totals.online = 8000
        totals.resting = 900
        return ClockReport(
            awakeSeconds: 9200,
            bootId: "6A1F0D3C-2B7E-4C55-9A0B-1D2E3F405162",
            elapsedSeconds: 38000,
            ledgerId: "0B9C6E5A-7D14-4F0E-8C3A-5E6F70819203",
            totals: totals
        )
    }

    func testWakeReportWithClocksMatchesSharedContract() throws {
        let sentAt = try isoDate("2026-12-11T06:00:10Z")
        let request = try AgentEngine(secretKey: "k", startedAt: sentAt).buildWake(
            macName: "MacBook-Pro",
            serial: "C02NIGHTLOCH1",
            powerEvents: [
                PowerEvent(kind: .sleep, timestamp: try isoDate("2026-12-10T22:00:05Z")),
                PowerEvent(kind: .wake, timestamp: try isoDate("2026-12-11T06:00:00Z")),
            ],
            clocks: sampleClocks,
            timestamp: sentAt
        )
        XCTAssertEqual(String(data: request.body, encoding: .utf8),
                       try String(data: loadContract("wake-clocks.json"), encoding: .utf8))
    }

    private func isoDate(_ raw: String) throws -> Date {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        f.timeZone = TimeZone(secondsFromGMT: 0)
        return try XCTUnwrap(f.date(from: raw))
    }

    func testHmacMatchesSharedTestVector() throws {
        let data = try loadContract("hmac-test-vector.json")
        let vector = try JSONDecoder().decode(HmacVector.self, from: data)
        let signed = WireSigner.sign(
            path: "/v1/ping",
            body: Data(vector.body.utf8),
            timestamp: vector.timestamp,
            secretKey: vector.key
        )
        XCTAssertEqual(signed.signatureHex, vector.signatureHex)
    }

    func testHeartbeatMatchesSharedContract() throws {
        let expected = try String(data: loadContract("heartbeat.json"), encoding: .utf8)
        let ts = try isoDate("2026-12-10T18:00:00Z")
        let engine = AgentEngine(
            secretKey: "nightloch-test-secret-key",
            relayList: RelayListState(version: "v1-sample", fetchedAt: ts, ips: ["198.51.100.10"]),
            startedAt: ts,
            agentVersion: "1.2.3"
        )
        let snapshot = SystemSnapshot(
            timestamp: ts,
            macName: "MacBook-Pro",
            hardwareSerial: "C02NIGHTLOCH1",
            uptimeSeconds: 3600,
            monitors: MonitorSnapshot(
                everAccountableRunning: true,
                everAccountableScreenRecordingGranted: true,
                sipEnabled: true,
                userAgentReachable: true,
                nightlochScreenRecordingGranted: true
            )
        )

        let req = try engine.buildHeartbeat(snapshot: snapshot)
        XCTAssertEqual(req.path, "/v1/heartbeat")
        XCTAssertEqual(String(data: req.body, encoding: .utf8), expected)
        let url = try XCTUnwrap(URL(string: "https://app.nightloch.com"))
        let request = try XCTUnwrap(req.urlRequest(baseURL: url))
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Nightloch-Mac-Id"), "legacy")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Nightloch-Signature"),
                       "6e26d1d64fef2dcd5dfc703a4cc983393df31b4012272398a3e058d6b4dbc220")

        let withClocks = try engine.buildHeartbeat(snapshot: snapshot, clocks: sampleClocks)
        XCTAssertEqual(String(data: withClocks.body, encoding: .utf8),
                       try String(data: loadContract("heartbeat-clocks.json"), encoding: .utf8))

        let macHeartbeat = try JSONDecoder().decode(HmacVector.self, from: loadContract("hmac-test-vector.json")).macHeartbeat
        let secondEngine = AgentEngine(
            secretKey: macHeartbeat.key,
            macID: macHeartbeat.macId,
            relayList: engine.relayList,
            startedAt: ts,
            agentVersion: "1.2.3"
        )
        let secondHeartbeat = try secondEngine.buildHeartbeat(snapshot: snapshot)
        let secondRequest = try XCTUnwrap(secondHeartbeat.urlRequest(baseURL: url))
        XCTAssertEqual(secondHeartbeat.body, req.body)
        XCTAssertEqual(secondRequest.value(forHTTPHeaderField: "X-Nightloch-Mac-Id"), macHeartbeat.macId)
        XCTAssertEqual(secondRequest.value(forHTTPHeaderField: "X-Nightloch-Timestamp"), String(macHeartbeat.timestamp))
        XCTAssertEqual(secondRequest.value(forHTTPHeaderField: "X-Nightloch-Signature"), macHeartbeat.signatureHex)
    }

    func testDetectionsMatchSharedContracts() throws {
        let secret = "nightloch-test-secret-key"

        // 1. Capture-hidden window
        let captureTs = try isoDate("2026-12-10T23:14:00Z")
        let engine1 = AgentEngine(
            secretKey: secret,
            relayList: RelayListState(version: "v1", fetchedAt: captureTs, ips: []),
            startedAt: captureTs
        )
        let captureReqs = try engine1.signedPoll(
            snapshot: SystemSnapshot(
                timestamp: captureTs,
                macName: "MacBook-Pro",
                hardwareSerial: "C02NIGHTLOCH1",
                uptimeSeconds: 100,
                windows: [
                    WindowSnapshot(windowID: 1, ownerPID: 10, ownerName: "MysteryBrowser", sharingState: .none, isOnScreen: true),
                ],
                monitors: MonitorSnapshot(everAccountableRunning: true, sipEnabled: true, userAgentReachable: true, nightlochScreenRecordingGranted: true)
            )
        )
        XCTAssertEqual(captureReqs.count, 1)
        XCTAssertEqual(
            String(data: captureReqs[0].body, encoding: .utf8),
            try String(data: loadContract("detection-capture-hidden.json"), encoding: .utf8)
        )

        // 2. Tor relay connection
        let relayTs = try isoDate("2026-12-10T23:15:00Z")
        let engine2 = AgentEngine(
            secretKey: secret,
            relayList: RelayListState(version: "v1", fetchedAt: relayTs, ips: ["198.51.100.10"]),
            startedAt: relayTs
        )
        let relayReqs = try engine2.signedPoll(
            snapshot: SystemSnapshot(
                timestamp: relayTs,
                macName: "MacBook-Pro",
                hardwareSerial: "C02NIGHTLOCH1",
                uptimeSeconds: 100,
                connections: [
                    SocketConnectionSnapshot(pid: 20, processName: "custom-browser", remoteAddress: "198.51.100.10", remotePort: 443),
                ],
                monitors: MonitorSnapshot(everAccountableRunning: true, sipEnabled: true, userAgentReachable: true, nightlochScreenRecordingGranted: true)
            )
        )
        XCTAssertEqual(relayReqs.count, 1)
        XCTAssertEqual(
            String(data: relayReqs[0].body, encoding: .utf8),
            try String(data: loadContract("detection-tor-relay.json"), encoding: .utf8)
        )

        // 3. Tor process
        let procTs = try isoDate("2026-12-10T23:16:00Z")
        let engine3 = AgentEngine(
            secretKey: secret,
            relayList: RelayListState(version: "v1", fetchedAt: procTs, ips: []),
            startedAt: procTs
        )
        let procReqs = try engine3.signedPoll(
            snapshot: SystemSnapshot(
                timestamp: procTs,
                macName: "MacBook-Pro",
                hardwareSerial: "C02NIGHTLOCH1",
                uptimeSeconds: 100,
                processes: [
                    ProcessSnapshot(pid: 4242, name: "tor", executablePath: "/opt/homebrew/bin/tor"),
                ],
                monitors: MonitorSnapshot(everAccountableRunning: true, sipEnabled: true, userAgentReachable: true, nightlochScreenRecordingGranted: true)
            )
        )
        XCTAssertEqual(procReqs.count, 1)
        XCTAssertEqual(
            String(data: procReqs[0].body, encoding: .utf8),
            try String(data: loadContract("detection-tor-process.json"), encoding: .utf8)
        )

        // 4. Relay list stale
        let staleTs = try isoDate("2026-12-10T23:17:00Z")
        let engine4 = AgentEngine(
            secretKey: secret,
            relayList: RelayListState(version: "v1", fetchedAt: staleTs.addingTimeInterval(-90_000), ips: ["198.51.100.10"]),
            startedAt: staleTs
        )
        let staleReqs = try engine4.signedPoll(
            snapshot: SystemSnapshot(
                timestamp: staleTs,
                macName: "MacBook-Pro",
                hardwareSerial: "C02NIGHTLOCH1",
                uptimeSeconds: 100,
                monitors: MonitorSnapshot(everAccountableRunning: true, sipEnabled: true, userAgentReachable: true, nightlochScreenRecordingGranted: true)
            )
        )
        XCTAssertEqual(staleReqs.count, 1)
        XCTAssertEqual(
            String(data: staleReqs[0].body, encoding: .utf8),
            try String(data: loadContract("detection-relay-stale.json"), encoding: .utf8)
        )
    }

    func testHeartbeatResponseUpdatesAndPreservesRelayList() throws {
        let engine = AgentEngine(secretKey: "nightloch-test-secret-key", startedAt: try isoDate("2026-12-10T17:00:00Z"))

        let updatedResp = try CanonicalJSON.decode(HeartbeatResponse.self, from: loadContract("heartbeat-response-updated.json"))
        engine.applyHeartbeatResponse(updatedResp)
        XCTAssertEqual(engine.relayList.version, "v2-sample")
        XCTAssertEqual(engine.relayList.ips, Set(["198.51.100.10", "2001:db8::10"]))

        let unchangedResp = try CanonicalJSON.decode(HeartbeatResponse.self, from: loadContract("heartbeat-response-unchanged.json"))
        engine.applyHeartbeatResponse(unchangedResp)
        XCTAssertEqual(engine.relayList.version, "v2-sample")
        XCTAssertEqual(engine.relayList.ips, Set(["198.51.100.10", "2001:db8::10"]))

        let pollTs = try isoDate("2026-12-10T18:00:00Z")
        let reqs = try engine.signedPoll(
            snapshot: SystemSnapshot(
                timestamp: pollTs,
                macName: "MacBook-Pro",
                hardwareSerial: "C02NIGHTLOCH1",
                uptimeSeconds: 100,
                connections: [
                    SocketConnectionSnapshot(pid: 98, processName: "syncthing", remoteAddress: "198.51.100.10", remotePort: 22067),
                    SocketConnectionSnapshot(pid: 99, processName: "curl", remoteAddress: "2001:DB8::10", remotePort: 9001),
                ],
                monitors: MonitorSnapshot(everAccountableRunning: true, sipEnabled: true, userAgentReachable: true, nightlochScreenRecordingGranted: true)
            )
        )
        XCTAssertEqual(reqs.count, 1)
        let decoded = try CanonicalJSON.decode(DetectionPayload.self, from: reqs[0].body)
        XCTAssertEqual(decoded.signal, .torRelayConnection)
        XCTAssertEqual(decoded.subject, "curl")
    }

    // Heartbeats carry every active detection each minute, so a poll posts a
    // detection only when it first appears. Resending all of them every 5 s ran
    // to ~240k requests a day.
    func testPollPostsDetectionOnlyWhenItFirstAppears() throws {
        let t0 = Date(timeIntervalSince1970: 1_797_000_000)
        let engine = AgentEngine(secretKey: "k", startedAt: t0)
        func poll(_ seconds: TimeInterval, hidden: Bool) throws -> Int {
            try engine.signedPoll(snapshot: SystemSnapshot(
                timestamp: t0.addingTimeInterval(seconds),
                macName: "MacBook-Pro",
                hardwareSerial: "C02NIGHTLOCH1",
                uptimeSeconds: 100,
                windows: hidden
                    ? [WindowSnapshot(windowID: 1, ownerPID: 10, ownerName: "MysteryBrowser", sharingState: .none, isOnScreen: true)]
                    : [],
                monitors: MonitorSnapshot(everAccountableRunning: true, sipEnabled: true, userAgentReachable: true, nightlochScreenRecordingGranted: true)
            )).count
        }
        XCTAssertEqual(try poll(0, hidden: true), 1)
        XCTAssertEqual(try poll(5, hidden: true), 0)
        XCTAssertEqual(try poll(10, hidden: false), 0)
        XCTAssertEqual(try poll(15, hidden: true), 1) // back again: a new sighting
    }

    /// Without Screen Recording permission macOS reports every window as hidden,
    /// so those detections mean nothing. Tor detection doesn't depend on it.
    func testHiddenWindowsAreReportedOnlyWithScreenRecordingPermission() throws {
        let ts = try isoDate("2026-12-13T13:24:00Z")
        func signals(granted: Bool) throws -> (posted: Int, heartbeat: String) {
            let engine = AgentEngine(secretKey: "k", startedAt: ts)
            let snapshot = SystemSnapshot(
                timestamp: ts,
                macName: "MacBook-Pro",
                hardwareSerial: "C02NIGHTLOCH1",
                uptimeSeconds: 100,
                windows: [
                    WindowSnapshot(windowID: 1, ownerPID: 10, ownerName: "Finder", sharingState: .none, isOnScreen: true),
                ],
                processes: [ProcessSnapshot(pid: 4242, name: "tor")],
                monitors: MonitorSnapshot(everAccountableRunning: true, sipEnabled: true, userAgentReachable: true, nightlochScreenRecordingGranted: granted)
            )
            let heartbeat = try engine.buildHeartbeat(snapshot: snapshot)
            return (try engine.signedPoll(snapshot: snapshot).count, String(decoding: heartbeat.body, as: UTF8.self))
        }

        let blind = try signals(granted: false)
        XCTAssertEqual(blind.posted, 1)
        XCTAssertFalse(blind.heartbeat.contains("capture_hidden_window"))
        XCTAssertTrue(blind.heartbeat.contains("tor_process"))
        XCTAssertTrue(blind.heartbeat.contains("\"nightlochScreenRecordingGranted\":false"))

        let sighted = try signals(granted: true)
        XCTAssertEqual(sighted.posted, 2)
        XCTAssertTrue(sighted.heartbeat.contains("capture_hidden_window"))
    }
}
