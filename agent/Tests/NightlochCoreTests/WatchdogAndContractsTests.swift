import XCTest
@testable import NightlochCore

private final class MockWatchdogTransport: WatchdogTransport, @unchecked Sendable {
    var pingedURLs: [URL] = []
    var shouldThrow = false

    func ping(url: URL) async throws {
        pingedURLs.append(url)
        if shouldThrow {
            throw URLError(.cannotConnectToHost)
        }
    }
}

final class WatchdogAndContractsTests: XCTestCase {
    private var contractsDir: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("contracts")
    }

    private func loadContractString(_ name: String) throws -> String {
        let data = try Data(contentsOf: contractsDir.appendingPathComponent(name))
        return try XCTUnwrap(String(data: data, encoding: .utf8))
    }

    private func isoDate(_ raw: String) throws -> Date {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        f.timeZone = TimeZone(secondsFromGMT: 0)
        return try XCTUnwrap(f.date(from: raw))
    }

    func testWatchdogPingerSuccessAndFailureIsolation() async throws {
        let transport = MockWatchdogTransport()
        let pinger = WatchdogPinger(transport: transport)
        let url = try XCTUnwrap(URL(string: "https://hc-ping.com/example-uuid"))

        let ok = await pinger.pingBestEffort(url: url)
        XCTAssertTrue(ok)
        XCTAssertEqual(transport.pingedURLs, [url])

        transport.shouldThrow = true
        let failedGracefully = await pinger.pingBestEffort(url: url)
        XCTAssertFalse(failedGracefully)

        let skipped = await pinger.pingBestEffort(url: nil)
        XCTAssertFalse(skipped)
    }

    func testNoticeWakeUninstallingAndProtectedVideoContracts() throws {
        let engine = AgentEngine(
            secretKey: "nightloch-test-secret-key",
            blackRegionConfig: BlackRegionConfig(lumaThreshold: 12, minDarkFraction: 0.25, minPersistenceSeconds: 10)
        )

        let sleepReq = try engine.buildNotice(
            type: .sleep,
            macName: "MacBook-Pro",
            serial: "C02NIGHTLOCH1",
            timestamp: try isoDate("2026-12-10T22:00:00Z")
        )
        XCTAssertEqual(sleepReq.path, "/v1/notice")
        XCTAssertEqual(String(data: sleepReq.body, encoding: .utf8), try loadContractString("notice-sleep.json"))

        let shutdownReq = try engine.buildNotice(
            type: .shutdown,
            macName: "MacBook-Pro",
            serial: "C02NIGHTLOCH1",
            timestamp: try isoDate("2026-12-10T22:00:00Z")
        )
        XCTAssertEqual(String(data: shutdownReq.body, encoding: .utf8), try loadContractString("notice-shutdown.json"))

        let wakeReq = try engine.buildWake(
            macName: "MacBook-Pro",
            serial: "C02NIGHTLOCH1",
            powerEvents: [
                PowerEvent(kind: .sleep, timestamp: try isoDate("2026-12-10T22:00:05Z")),
                PowerEvent(kind: .wake, timestamp: try isoDate("2026-12-11T06:00:00Z")),
            ],
            timestamp: try isoDate("2026-12-11T06:00:10Z")
        )
        XCTAssertEqual(wakeReq.path, "/v1/wake")
        XCTAssertEqual(String(data: wakeReq.body, encoding: .utf8), try loadContractString("wake.json"))

        let uninstallReq = try engine.buildUninstalling(
            macName: "MacBook-Pro",
            serial: "C02NIGHTLOCH1",
            timestamp: try isoDate("2026-12-10T19:00:00Z")
        )
        XCTAssertEqual(uninstallReq.path, "/v1/uninstalling")
        XCTAssertEqual(String(data: uninstallReq.body, encoding: .utf8), try loadContractString("uninstalling.json"))

        let pvStart = try isoDate("2026-12-10T23:19:50Z")
        let pvFire = try isoDate("2026-12-10T23:20:00Z")
        func protectedVideoPoll(at time: Date) -> [DetectionPayload] {
            engine.evaluatePoll(snapshot: SystemSnapshot(
                timestamp: time,
                macName: "MacBook-Pro",
                hardwareSerial: "C02NIGHTLOCH1",
                uptimeSeconds: 1000,
                monitors: MonitorSnapshot(everAccountableRunning: true, sipEnabled: true, userAgentReachable: true, nightlochScreenRecordingGranted: true),
                windowDarkness: [WindowDarkness(pid: 500, ownerName: "Safari", darkFraction: 1.0)],
                audioStates: [AudioStateSnapshot(pid: 500, ownerName: "Safari", isPlayingAudio: true)]
            )).filter { $0.signal == .protectedVideo }
        }
        _ = protectedVideoPoll(at: pvStart)
        let pvReqs = try protectedVideoPoll(at: pvFire).map { try engine.buildDetection($0, sentAt: pvFire) }
        XCTAssertEqual(pvReqs.count, 1)
        XCTAssertEqual(String(data: pvReqs[0].body, encoding: .utf8), try loadContractString("detection-protected-video.json"))
    }
}
