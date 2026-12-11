import XCTest
@testable import NightlochCore

final class TorDetectorTests: XCTestCase {
    private let baseTime = Date(timeIntervalSince1970: 1_765_408_500) // 2026-12-10T23:15:00Z

    func testRelayConnectionIPv4AndIPv6TriggerDetectionNamingProcess() {
        let relayList = RelayListState(
            version: "v1",
            fetchedAt: baseTime.addingTimeInterval(-3600),
            ips: ["198.51.100.10", "2001:db8::10"]
        )
        let connections = [
            SocketConnectionSnapshot(pid: 500, processName: "custom-browser", remoteAddress: "198.51.100.10", remotePort: 443),
            SocketConnectionSnapshot(pid: 500, processName: "custom-browser", remoteAddress: "198.51.100.10", remotePort: 9001),
            SocketConnectionSnapshot(pid: 501, processName: "curl", remoteAddress: "[2001:DB8::10]", remotePort: 9001),
        ]

        let detections = TorDetector.detect(
            connections: connections,
            processes: [],
            relayList: relayList,
            now: baseTime,
            macName: "MacBook-Pro"
        )

        XCTAssertEqual(detections.count, 2)
        XCTAssertEqual(detections.map(\.signal), [.torRelayConnection, .torRelayConnection])
        XCTAssertEqual(detections.map(\.subject), ["curl", "custom-browser"])
        XCTAssertEqual(detections[0].detail, "connected to Tor relay 2001:db8::10:9001")
        XCTAssertEqual(detections[1].detail, "connected to Tor relay 198.51.100.10:443")
    }

    func testNonRelayConnectionProducesNoDetections() {
        let relayList = RelayListState(
            version: "v1",
            fetchedAt: baseTime.addingTimeInterval(-600),
            ips: ["198.51.100.10"]
        )
        let connections = [
            SocketConnectionSnapshot(pid: 120, processName: "Safari", remoteAddress: "140.82.114.3", remotePort: 443),
        ]

        let detections = TorDetector.detect(
            connections: connections,
            processes: [],
            relayList: relayList,
            now: baseTime,
            macName: "MacBook-Pro"
        )
        XCTAssertTrue(detections.isEmpty)
    }

    func testTorAndArtiProcessesTriggerEvenWithoutConnections() {
        let relayList = RelayListState(
            version: "v1",
            fetchedAt: baseTime.addingTimeInterval(-600),
            ips: ["198.51.100.10"]
        )
        let processes = [
            ProcessSnapshot(pid: 4242, name: "tor", executablePath: "/opt/homebrew/bin/tor"),
            ProcessSnapshot(pid: 4243, name: "arti", executablePath: "/usr/local/bin/arti"),
            ProcessSnapshot(pid: 4244, name: "firefox", executablePath: "/Applications/Tor Browser.app/Contents/MacOS/firefox"),
        ]

        let detections = TorDetector.detect(
            connections: [],
            processes: processes,
            relayList: relayList,
            now: baseTime,
            macName: "MacBook-Pro"
        )

        XCTAssertEqual(detections.count, 3)
        XCTAssertTrue(detections.allSatisfy { $0.signal == .torProcess })
        XCTAssertEqual(detections.map(\.subject), ["arti", "firefox", "tor"])
    }

    func testBenignSubstringsDoNotTriggerTorProcess() {
        let relayList = RelayListState(
            version: "v1",
            fetchedAt: baseTime.addingTimeInterval(-600),
            ips: []
        )
        let processes = [
            ProcessSnapshot(pid: 1, name: "monitor", executablePath: "/usr/bin/monitor"),
            ProcessSnapshot(pid: 2, name: "editor", executablePath: "/usr/local/bin/editor"),
            ProcessSnapshot(pid: 3, name: "article-reader", executablePath: "/Applications/Article.app/Contents/MacOS/article-reader"),
            ProcessSnapshot(pid: 4, name: "vector", executablePath: "/opt/homebrew/bin/vector"),
            ProcessSnapshot(pid: 5, name: "historyd", executablePath: "/usr/libexec/historyd"),
            ProcessSnapshot(pid: 6, name: "update-tor-pf-blocklist.py", executablePath: "/usr/local/libexec/update-tor-pf-blocklist.py"),
        ]

        let detections = TorDetector.detect(
            connections: [],
            processes: processes,
            relayList: relayList,
            now: baseTime,
            macName: "MacBook-Pro"
        )
        XCTAssertTrue(detections.isEmpty)
    }

    func testRelayListStalenessThresholdAt24Hours() {
        let freshRelayList = RelayListState(
            version: "v1",
            fetchedAt: baseTime.addingTimeInterval(-86_400),
            ips: ["198.51.100.10"]
        )
        XCTAssertTrue(
            TorDetector.detect(
                connections: [],
                processes: [],
                relayList: freshRelayList,
                now: baseTime,
                macName: "MacBook-Pro"
            ).isEmpty
        )

        let staleRelayList = RelayListState(
            version: "v1",
            fetchedAt: baseTime.addingTimeInterval(-86_401),
            ips: ["198.51.100.10"]
        )
        let detections = TorDetector.detect(
            connections: [],
            processes: [],
            relayList: staleRelayList,
            now: baseTime,
            macName: "MacBook-Pro"
        )
        XCTAssertEqual(detections.count, 1)
        XCTAssertEqual(detections[0].signal, .relayListStale)
        XCTAssertEqual(detections[0].subject, "tor_relay_list")
    }
}
