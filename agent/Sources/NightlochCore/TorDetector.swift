import Foundation

public enum TorDetector {
    public static let relayStalenessThresholdSeconds: TimeInterval = 86_400

    private static let exactTorNames: Set<String> = [
        "tor",
        "tor.real",
        "arti",
        "arti-client",
        "torbrowser",
        "tor-browser",
        "obfs4proxy",
        "snowflake-client",
        "lyrebird",
        "webtunnel-client",
    ]

    public static func normalizeIP(_ raw: String) -> String {
        var cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.hasPrefix("[") && cleaned.hasSuffix("]") {
            cleaned = String(cleaned.dropFirst().dropLast())
        }
        if let pct = cleaned.firstIndex(of: "%") {
            cleaned = String(cleaned[..<pct])
        }
        // Dual-stack sockets report an IPv4 peer as ::a.b.c.d or ::ffff:a.b.c.d.
        if cleaned.contains("."), cleaned.hasPrefix("::"), let colon = cleaned.lastIndex(of: ":") {
            cleaned = String(cleaned[cleaned.index(after: colon)...])
        }
        return cleaned.lowercased()
    }

    public static func isTorProcess(_ proc: ProcessSnapshot) -> Bool {
        let procName = proc.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if exactTorNames.contains(procName) {
            return true
        }
        if let rawPath = proc.executablePath?.trimmingCharacters(in: .whitespacesAndNewlines), !rawPath.isEmpty {
            let loweredPath = rawPath.lowercased()
            if loweredPath.contains("/tor browser.app/") || loweredPath.contains("/torbrowser.app/") {
                return true
            }
            let basename = URL(fileURLWithPath: loweredPath).lastPathComponent
            if exactTorNames.contains(basename) {
                return true
            }
        }
        return false
    }

    public static func detect(
        connections: [SocketConnectionSnapshot],
        processes: [ProcessSnapshot],
        relayList: RelayListState,
        now: Date,
        macName: String,
        agentStartedAt: Date? = nil
    ) -> [DetectionPayload] {
        var detections: [DetectionPayload] = []

        // Relay connections deduplicated by process subject
        var relayBySubject: [String: RelayEndpoint] = [:]
        for conn in connections {
            let remote = RelayEndpoint(ip: conn.remoteAddress, port: conn.remotePort)
            guard !remote.ip.isEmpty, relayList.matches(remote) else {
                continue
            }
            let trimmed = conn.processName.trimmingCharacters(in: .whitespacesAndNewlines)
            let subject = trimmed.isEmpty ? "PID \(conn.pid)" : trimmed
            if relayBySubject[subject] == nil {
                relayBySubject[subject] = remote
            }
        }
        for subject in relayBySubject.keys.sorted() {
            if let match = relayBySubject[subject] {
                detections.append(
                    DetectionPayload(
                        detail: "connected to Tor relay \(match.ip):\(match.port)",
                        macName: macName,
                        signal: .torRelayConnection,
                        subject: subject,
                        timestamp: now
                    )
                )
            }
        }

        // Tor / Arti processes deduplicated by subject
        var processBySubject: [String: Int32] = [:]
        for proc in processes where isTorProcess(proc) {
            let trimmed = proc.name.trimmingCharacters(in: .whitespacesAndNewlines)
            let subject = trimmed.isEmpty ? "PID \(proc.pid)" : trimmed
            if processBySubject[subject] == nil {
                processBySubject[subject] = proc.pid
            }
        }
        for subject in processBySubject.keys.sorted() {
            if let pid = processBySubject[subject] {
                detections.append(
                    DetectionPayload(
                        detail: "Tor/Arti process running (pid \(pid))",
                        macName: macName,
                        signal: .torProcess,
                        subject: subject,
                        timestamp: now
                    )
                )
            }
        }

        // Relay list staleness (> 24h)
        let referenceDate = relayList.fetchedAt ?? agentStartedAt
        if let ref = referenceDate, now.timeIntervalSince(ref) > relayStalenessThresholdSeconds {
            detections.append(
                DetectionPayload(
                    detail: "relay list is older than 24 hours",
                    macName: macName,
                    signal: .relayListStale,
                    subject: "tor_relay_list",
                    timestamp: now
                )
            )
        }

        return detections
    }
}
