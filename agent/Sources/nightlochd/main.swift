import Darwin
import Foundation
import NightlochCore

func startSocketListener(socketPath: String, onReport: @escaping @Sendable (UserAgentReport) -> Void) {
    DispatchQueue.global(qos: .utility).async {
        Darwin.unlink(socketPath)
        let serverFD = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard serverFD >= 0 else { return }

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(socketPath.utf8CString)
        guard pathBytes.count <= MemoryLayout.size(ofValue: addr.sun_path) else {
            Darwin.close(serverFD)
            return
        }
        withUnsafeMutableBytes(of: &addr.sun_path) { buf in
            buf.copyBytes(from: pathBytes.map { UInt8(bitPattern: $0) })
        }

        let bound = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                Darwin.bind(serverFD, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard bound == 0 else {
            Darwin.close(serverFD)
            return
        }
        Darwin.chmod(socketPath, 0o666)
        guard Darwin.listen(serverFD, 16) == 0 else {
            Darwin.close(serverFD)
            return
        }

        while true {
            let clientFD = Darwin.accept(serverFD, nil, nil)
            if clientFD < 0 { continue }
            var data = Data()
            var buf = [UInt8](repeating: 0, count: 4096)
            while true {
                let n = Darwin.recv(clientFD, &buf, buf.count, 0)
                if n <= 0 { break }
                data.append(contentsOf: buf[0..<n])
            }
            Darwin.close(clientFD)

            if let report = try? CanonicalJSON.decode(UserAgentReport.self, from: data) {
                onReport(report)
            }
        }
    }
}

func sendSignedRequest(_ signed: SignedRequest, baseURL: URL) async -> Data? {
    await postSignedRequest(signed, baseURL: baseURL).data
}

func postSignedRequest(_ signed: SignedRequest, baseURL: URL) async -> (outcome: SendOutcome, data: Data?) {
    // Several slow sends in one poll can add up to more than the ledger's longest break between checks.
    defer { checkClocks() }
    guard let req = signed.urlRequest(baseURL: baseURL) else { return (.failed, nil) }
    do {
        let (data, response) = try await URLSession.shared.data(for: req)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let code = (response as? HTTPURLResponse)?.statusCode ?? -1
            fputs("nightlochd: \(signed.path) failed: HTTP \(code)\n", stderr)
            return (code == 400 ? .refused : .failed, nil)
        }
        return (.delivered, data)
    } catch {
        fputs("nightlochd: \(signed.path) failed: \(error.localizedDescription)\n", stderr)
        return (.failed, nil)
    }
}

func sendSignedRequestSync(_ signed: SignedRequest, baseURL: URL) -> Bool {
    guard let req = signed.urlRequest(baseURL: baseURL) else { return false }
    let sem = DispatchSemaphore(value: 0)
    final class Box: @unchecked Sendable {
        var ok = false
    }
    let box = Box()
    URLSession.shared.dataTask(with: req) { _, response, _ in
        if let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) {
            box.ok = true
        }
        sem.signal()
    }.resume()
    _ = sem.wait(timeout: .now() + 5)
    return box.ok
}

let env = ProcessInfo.processInfo.environment
let baseURLString = env["NIGHTLOCH_SERVER_URL"] ?? "https://app.nightloch.com"
let secretPath = env["NIGHTLOCH_SECRET_PATH"] ?? "/etc/nightloch/hmac.key"
let ledgerPath = env["NIGHTLOCH_LEDGER_PATH"] ?? "/var/db/nightloch/clock-ledger.json"
let socketPath = env["NIGHTLOCH_SOCKET_PATH"] ?? NightlochIPC.defaultSocketPath
let watchdogURL: URL? = env["NIGHTLOCH_WATCHDOG_URL"].flatMap { $0.isEmpty ? nil : URL(string: $0) }

guard let baseURL = URL(string: baseURLString) else {
    fputs("Invalid NIGHTLOCH_SERVER_URL\n", stderr)
    exit(1)
}

let identity: (signingKey: String, macID: String?)
let configuredMacID = env["NIGHTLOCH_MAC_ID"]
if let envSecret = env["NIGHTLOCH_HMAC_SECRET"], !envSecret.isEmpty {
    identity = (envSecret, configuredMacID)
} else if let fileSecret = try? String(contentsOfFile: secretPath, encoding: .utf8) {
    let credentials = fileSecret.trimmingCharacters(in: .whitespacesAndNewlines)
    if credentials.hasPrefix("{") {
        struct EnrollmentCredentials: Decodable {
            let macId: String
            let signingKey: String
        }
        guard let enrollment = try? JSONDecoder().decode(EnrollmentCredentials.self, from: Data(credentials.utf8)) else {
            fputs("Invalid Nightloch enrollment credentials at \(secretPath)\n", stderr)
            exit(1)
        }
        identity = (enrollment.signingKey, enrollment.macId)
    } else {
        identity = (credentials, configuredMacID)
    }
} else {
    fputs("Missing HMAC secret (set NIGHTLOCH_HMAC_SECRET or \(secretPath))\n", stderr)
    exit(1)
}

let engine = AgentEngine(secretKey: identity.signingKey, macID: identity.macID)
let macName = Host.current().localizedName ?? ProcessInfo.processInfo.hostName
let hardwareSerial = MacOSProbe.readHardwareSerial()

if CommandLine.arguments.contains("--send-uninstalling") {
    if let req = try? engine.buildUninstalling(macName: macName, serial: hardwareSerial, timestamp: Date()),
       sendSignedRequestSync(req, baseURL: baseURL) {
        exit(0)
    }
    exit(1)
}

let probe = MacOSProbe()
startSocketListener(socketPath: socketPath) { report in
    probe.updateUserReport(report)
}

// Created before anything that can call checkClocks from another queue.
let sleepTracker = SleepTracker(reportOwedAtStart: true)
let clockKeeper = ClockKeeper(
    path: ledgerPath,
    readClocks: { probe.readClocks() },
    powerRecords: { cutoff in
        // The login records have every shutdown and startup, so only sleep comes from the power log.
        let sleep = PowerLogParser.parse(readPowerLog() ?? "", since: cutoff).filter { $0.kind == .sleep || $0.kind == .wake }
        return readShutdownEvents(since: cutoff) + sleep
    },
    firstLogin: { readFirstLogin(since: $0) },
    log: { fputs("nightlochd: \($0)\n", stderr) }
)

/// Only the poll says whether there's a network. Asking macOS while it shuts down could hang.
@discardableResult
@Sendable func checkClocks(connected: Bool? = nil) -> ClockReport {
    clockKeeper.check(connected: connected, resting: sleepTracker.isResting)
}

// Send a shutdown notice on SIGTERM before exiting. Stopping the daemon by hand
// sends it too, so the server trusts it only once the wake report at the next start
// confirms it. @Sendable because this runs off the main actor, and Swift traps otherwise.
Darwin.signal(SIGTERM, SIG_IGN)
let sigTermSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
sigTermSource.setEventHandler { @Sendable in
    checkClocks()
    if let notice = try? engine.buildNotice(
        type: .shutdown,
        macName: macName,
        serial: hardwareSerial,
        timestamp: Date()
    ) {
        _ = sendSignedRequestSync(notice, baseURL: baseURL)
    }
    Darwin.exit(0)
}
sigTermSource.resume()

// Sleep notice before each sleep, repeated through DarkWakes; wake report (with
// the power log) after a full Wake. Without them the server reads every
// closed-lid night as Heartbeat Gaps.
@Sendable func sleepNotice() -> SignedRequest? {
    try? engine.buildNotice(type: .sleep, macName: macName, serial: hardwareSerial, timestamp: Date())
}
let powerWatcher = PowerWatcher(onWillSleep: {
    checkClocks() // Count the time so far before the Mac is taken to be resting
    sleepTracker.willSleep()
    if let notice = sleepNotice() {
        _ = sendSignedRequestSync(notice, baseURL: baseURL)
    }
})
if !powerWatcher.start(queue: DispatchQueue(label: "com.nightloch.power")) {
    fputs("nightlochd: could not register for sleep notifications\n", stderr)
}
let wakeReportHistorySeconds: TimeInterval = 48 * 3600
/// Longer, because the Mac can stay off for days. The server keeps Heartbeats for 14.
let shutdownHistorySeconds: TimeInterval = 15 * 86_400
let bootedAt = readBootTime()

func reportWake(log: String) async -> Bool {
    let now = Date()
    guard let req = try? engine.buildWake(
        macName: macName,
        serial: hardwareSerial,
        powerEvents: PowerLogParser.parse(log, since: now.addingTimeInterval(-wakeReportHistorySeconds))
            + readShutdownEvents(since: now.addingTimeInterval(-shutdownHistorySeconds)),
        clocks: checkClocks(),
        timestamp: now
    ) else { return false }
    return await sendSignedRequest(req, baseURL: baseURL) != nil
}

let watchdog = WatchdogPinger()
let pollIntervalSeconds: UInt64 = 5
var ticksSinceHeartbeat = 12 // send heartbeat immediately on boot

var offlineTracker = OfflineTracker()
var outbox = DetectionOutbox()
var outboxFailed = false

/// Returns false if the next Heartbeat or wake report should wait for another try.
@MainActor func reportOfflineTime(connected: Bool) async -> Bool {
    let periods = offlineTracker.reportable
    guard !periods.isEmpty else { return true }
    if let req = try? engine.buildOffline(
        periods: periods,
        macName: macName,
        serial: hardwareSerial,
        timestamp: Date()
    ), await sendSignedRequest(req, baseURL: baseURL) != nil {
        offlineTracker.reportDelivered()
        return true
    }
    return offlineTracker.reportFailed(connected: connected)
}

while true {
    let snapshot = probe.captureSnapshot()
    checkClocks(connected: snapshot.networkConnected)
    if offlineTracker.poll(connected: snapshot.networkConnected, at: snapshot.timestamp) {
        ticksSinceHeartbeat = 12 // Back online: check in now, not up to a minute later
    }
    let checkInDue = ticksSinceHeartbeat >= 12

    // After a failure, waiting detections are retried once a minute, not every poll.
    outbox.add(engine.evaluatePoll(snapshot: snapshot))
    if !outbox.isEmpty && (checkInDue || (snapshot.networkConnected && !outboxFailed)) {
        var flushing = outbox // Swift won't run a mutating async call on a global
        outboxFailed = await !flushing.flush { detection in
            guard let req = try? engine.buildDetection(detection, sentAt: Date()) else { return .refused }
            return await postSignedRequest(req, baseURL: baseURL).outcome
        }
        outbox = flushing
    }

    if !checkInDue {
        ticksSinceHeartbeat += 1
    } else if await !reportOfflineTime(connected: snapshot.networkConnected) {
        // Try again at the next poll, or in a minute if there's no network. Reconnecting is noticed sooner.
        ticksSinceHeartbeat = snapshot.networkConnected ? 12 : 0
        sleepTracker.noticeWake(bootedAt: bootedAt, readLog: readPowerLog)
    } else {
        ticksSinceHeartbeat = 0
        switch sleepTracker.next(connected: snapshot.networkConnected, bootedAt: bootedAt, readLog: readPowerLog) {
        case .sendSleepNotice:
            if let notice = sleepNotice() {
                _ = await sendSignedRequest(notice, baseURL: baseURL)
            }
        case .sendWakeReport(let log):
            if await reportWake(log: log) {
                sleepTracker.wakeReported()
            }
            if snapshot.networkConnected {
                ticksSinceHeartbeat = 12 // Heartbeat, or retry, at the next poll
            }
        case .heartbeat:
            if let hbReq = try? engine.buildHeartbeat(snapshot: snapshot, clocks: checkClocks()),
               let respData = await sendSignedRequest(hbReq, baseURL: baseURL),
               let decoded = try? CanonicalJSON.decode(HeartbeatResponse.self, from: respData) {
                engine.applyHeartbeatResponse(decoded)
            }
            await watchdog.pingBestEffort(url: watchdogURL)
            checkClocks()
        }
    }

    try? await Task.sleep(nanoseconds: pollIntervalSeconds * 1_000_000_000)
}
