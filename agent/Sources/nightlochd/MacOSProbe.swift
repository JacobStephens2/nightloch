import Darwin
import Foundation
import IOKit
import NightlochCore
import SystemConfiguration

public final class MacOSProbe: SystemProbe, @unchecked Sendable {
    private let lock = NSLock()
    private var latestUserReport: UserAgentReport?
    // Awake time (systemUptime stops during sleep), so a report from just before
    // a sleep isn't read as a dead user agent just after it.
    private var latestUserReportUptime: TimeInterval = 0
    private let userAgentStaleAfterSeconds: TimeInterval = 30

    public init() {}

    public func updateUserReport(_ report: UserAgentReport) {
        lock.lock()
        latestUserReport = report
        latestUserReportUptime = ProcessInfo.processInfo.systemUptime
        lock.unlock()
    }

    public func captureSnapshot() -> SystemSnapshot {
        let now = Date()
        let macName = Host.current().localizedName ?? ProcessInfo.processInfo.hostName
        let serial = Self.readHardwareSerial()
        let uptimeSeconds = Int(ProcessInfo.processInfo.systemUptime)

        let processes = Self.readProcesses()
        let connections = Self.readOpenSockets(processes: processes)
        let sipEnabled = Self.readSipEnabled()
        let everAccountableRunning = processes.contains { proc in
            let loweredName = proc.name.lowercased()
            let loweredPath = (proc.executablePath ?? "").lowercased()
            return loweredName.contains("everaccountable") || loweredPath.contains("everaccountable")
        }

        lock.lock()
        let report = latestUserReport
        let reportAge = ProcessInfo.processInfo.systemUptime - latestUserReportUptime
        lock.unlock()

        let userAgentReachable: Bool
        let windows: [WindowSnapshot]
        let screenRecordingGranted: Bool
        let windowDarkness: [WindowDarkness]
        let audioStates: [AudioStateSnapshot]

        if let report, reportAge <= userAgentStaleAfterSeconds {
            userAgentReachable = true
            windows = report.windows
            screenRecordingGranted = report.screenRecordingGranted
            windowDarkness = report.windowDarkness
            audioStates = report.audioStates
        } else {
            userAgentReachable = false
            windows = []
            screenRecordingGranted = false
            windowDarkness = []
            audioStates = []
        }

        let monitors = MonitorSnapshot(
            everAccountableRunning: everAccountableRunning,
            everAccountableScreenRecordingGranted: ScreenCaptureGrants.everAccountableGranted(ScreenCaptureGrants.read()),
            sipEnabled: sipEnabled,
            userAgentReachable: userAgentReachable,
            nightlochScreenRecordingGranted: screenRecordingGranted
        )

        return SystemSnapshot(
            timestamp: now,
            macName: macName,
            hardwareSerial: serial,
            uptimeSeconds: uptimeSeconds,
            windows: windows,
            connections: connections,
            processes: processes,
            monitors: monitors,
            networkConnected: Self.readNetworkConnected(),
            windowDarkness: windowDarkness,
            audioStates: audioStates
        )
    }

    /// Per Apple's clock_gettime(3), CLOCK_UPTIME_RAW is mach_absolute_time, which pauses
    /// during sleep. CLOCK_MONOTONIC_RAW is mach_continuous_time, which doesn't.
    public func readClocks() -> ClockReading {
        ClockReading(
            boot: Self.bootID,
            awake: TimeInterval(clock_gettime_nsec_np(CLOCK_UPTIME_RAW)) / 1_000_000_000,
            elapsed: TimeInterval(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)) / 1_000_000_000,
            wall: Date().timeIntervalSince1970
        )
    }

    /// The kernel picks a new one each time it starts. If it can't be read, two startups look like
    /// one, so the time between them is missing from the ledger and the server says so.
    private static let bootID: String = {
        var buffer = [CChar](repeating: 0, count: 64)
        var size = buffer.count
        guard sysctlbyname("kern.bootsessionuuid", &buffer, &size, nil, 0) == 0 else { return "unknown" }
        return decodeCString(buffer)
    }()

    /// Whether a person is logged in at the Mac's own screen. The login window and Setup
    /// Assistant run as system accounts, which are numbered below 500.
    static func readSomeoneAtConsole() -> Bool {
        var uid: uid_t = 0
        guard SCDynamicStoreCopyConsoleUser(nil, &uid, nil) != nil else { return false }
        return uid >= 500
    }

    public static func readHardwareSerial() -> String {
        let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPlatformExpertDevice"))
        guard service != 0 else { return "UNKNOWN" }
        defer { IOObjectRelease(service) }
        guard let prop = IORegistryEntryCreateCFProperty(
            service,
            "IOPlatformSerialNumber" as CFString,
            kCFAllocatorDefault,
            0
        )?.takeRetainedValue() as? String else {
            return "UNKNOWN"
        }
        return prop
    }

    /// False only when macOS says no interface has a route out. Blocking one host,
    /// or the server being down, leaves this true. So does failing to ask.
    public static func readNetworkConnected() -> Bool {
        guard let store = SCDynamicStoreCreate(nil, "nightlochd" as CFString, nil, nil) else { return true }
        return ["State:/Network/Global/IPv4", "State:/Network/Global/IPv6"].contains { key in
            SCDynamicStoreCopyValue(store, key as CFString) != nil || SCError() != kSCStatusNoKey
        }
    }

    public static func readSipEnabled() -> Bool {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/csrutil")
        process.arguments = ["status"]
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        do {
            try process.run()
            process.waitUntilExit()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            let output = String(data: data, encoding: .utf8)?.lowercased() ?? ""
            return output.contains("enabled")
        } catch {
            return false
        }
    }

    private static func decodeCString(_ buf: [CChar]) -> String {
        let bytes = buf.prefix(while: { $0 != 0 }).map { UInt8(bitPattern: $0) }
        return String(decoding: bytes, as: UTF8.self)
    }

    public static func readProcesses() -> [ProcessSnapshot] {
        var byteCount = proc_listallpids(nil, 0)
        guard byteCount > 0 else { return [] }
        let capacity = Int(byteCount) + 64
        var pids = [pid_t](repeating: 0, count: capacity)
        byteCount = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
        guard byteCount > 0 else { return [] }

        let count = Int(byteCount)
        var result: [ProcessSnapshot] = []
        result.reserveCapacity(count)

        for i in 0..<count {
            let pid = pids[i]
            if pid <= 0 { continue }

            var pathBuf = [CChar](repeating: 0, count: Int(MAXPATHLEN))
            let pathLen = proc_pidpath(pid, &pathBuf, UInt32(pathBuf.count))
            let exePath = pathLen > 0 ? decodeCString(pathBuf) : nil

            var nameBuf = [CChar](repeating: 0, count: 256)
            let nameLen = proc_name(pid, &nameBuf, UInt32(nameBuf.count))
            let procName: String
            if nameLen > 0 {
                procName = decodeCString(nameBuf)
            } else if let exePath {
                procName = URL(fileURLWithPath: exePath).lastPathComponent
            } else {
                procName = "PID \(pid)"
            }

            // Only a Chrome-engine browser's helpers have a sub-type worth reading (#73).
            let subType = BrowserDRMDetector.shouldReadSubType(executablePath: exePath, name: procName)
                ? readUtilitySubType(pid: pid)
                : nil
            result.append(ProcessSnapshot(pid: pid, name: procName, executablePath: exePath, utilitySubType: subType))
        }

        return result
    }

    /// The `--utility-sub-type=` value from a process's arguments. Only that value is
    /// returned; the rest of the command line (which can hold URLs and profile paths)
    /// is dropped here.
    static func readUtilitySubType(pid: pid_t) -> String? {
        var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
        var size = 0
        guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > MemoryLayout<Int32>.size else { return nil }
        var buffer = [UInt8](repeating: 0, count: size)
        guard sysctl(&mib, 3, &buffer, &size, nil, 0) == 0 else { return nil }

        // Layout: argc, the executable path, NUL padding, then argc NUL-terminated arguments.
        let argc = buffer.withUnsafeBytes { $0.load(as: Int32.self) }
        var index = MemoryLayout<Int32>.size
        while index < size && buffer[index] != 0 { index += 1 }
        while index < size && buffer[index] == 0 { index += 1 }

        let prefix = Array("--utility-sub-type=".utf8)
        var seen: Int32 = 0
        while index < size && seen < argc {
            let start = index
            while index < size && buffer[index] != 0 { index += 1 }
            let argument = buffer[start..<index]
            if argument.starts(with: prefix) {
                return String(decoding: argument.dropFirst(prefix.count), as: UTF8.self)
            }
            seen += 1
            index += 1
        }
        return nil
    }

    public static func readOpenSockets(processes: [ProcessSnapshot]) -> [SocketConnectionSnapshot] {
        var result: [SocketConnectionSnapshot] = []

        for proc in processes {
            let bufSize = proc_pidinfo(proc.pid, PROC_PIDLISTFDS, 0, nil, 0)
            guard bufSize > 0 else { continue }
            let fdCount = Int(bufSize) / MemoryLayout<proc_fdinfo>.stride
            var fds = [proc_fdinfo](repeating: proc_fdinfo(), count: fdCount)
            let actualBytes = proc_pidinfo(proc.pid, PROC_PIDLISTFDS, 0, &fds, bufSize)
            guard actualBytes > 0 else { continue }
            let actualCount = Int(actualBytes) / MemoryLayout<proc_fdinfo>.stride

            for idx in 0..<actualCount {
                let fdInfo = fds[idx]
                guard fdInfo.proc_fdtype == PROX_FDTYPE_SOCKET else { continue }

                var sockInfo = socket_fdinfo()
                let infoSize = Int32(MemoryLayout<socket_fdinfo>.stride)
                let ret = proc_pidfdinfo(proc.pid, fdInfo.proc_fd, PROC_PIDFDSOCKETINFO, &sockInfo, infoSize)
                guard ret == infoSize else { continue }

                let family = sockInfo.psi.soi_family
                let kind = sockInfo.psi.soi_kind
                guard kind == SOCKINFO_TCP || kind == SOCKINFO_IN else { continue }

                let inInfo: in_sockinfo = (kind == SOCKINFO_TCP)
                    ? sockInfo.psi.soi_proto.pri_tcp.tcpsi_ini
                    : sockInfo.psi.soi_proto.pri_in

                let remotePort = UInt16(bigEndian: UInt16(truncatingIfNeeded: inInfo.insi_fport))
                if remotePort == 0 { continue }

                if family == AF_INET {
                    var addr = inInfo.insi_faddr.ina_46.i46a_addr4
                    var cstr = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                    guard inet_ntop(AF_INET, &addr, &cstr, socklen_t(INET_ADDRSTRLEN)) != nil else { continue }
                    let ip = decodeCString(cstr)
                    if ip == "0.0.0.0" { continue }
                    result.append(
                        SocketConnectionSnapshot(
                            pid: proc.pid,
                            processName: proc.name,
                            remoteAddress: ip,
                            remotePort: remotePort
                        )
                    )
                } else if family == AF_INET6 {
                    var addr = inInfo.insi_faddr.ina_6
                    var cstr = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
                    guard inet_ntop(AF_INET6, &addr, &cstr, socklen_t(INET6_ADDRSTRLEN)) != nil else { continue }
                    let ip = decodeCString(cstr)
                    if ip == "::" { continue }
                    result.append(
                        SocketConnectionSnapshot(
                            pid: proc.pid,
                            processName: proc.name,
                            remoteAddress: ip,
                            remotePort: remotePort
                        )
                    )
                }
            }
        }

        return result
    }
}
