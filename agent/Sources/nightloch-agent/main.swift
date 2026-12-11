import Darwin
import Foundation
import NightlochCore

func sendReport(_ report: UserAgentReport, to socketPath: String) {
    guard let payload = try? CanonicalJSON.encode(report) else {
        return
    }
    var line = payload
    line.append(0x0A) // newline-delimited JSON

    let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return }
    defer { Darwin.close(fd) }

    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let pathBytes = Array(socketPath.utf8CString)
    guard pathBytes.count <= MemoryLayout.size(ofValue: addr.sun_path) else {
        return
    }
    withUnsafeMutableBytes(of: &addr.sun_path) { buf in
        buf.copyBytes(from: pathBytes.map { UInt8(bitPattern: $0) })
    }

    let addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
    let connected = withUnsafePointer(to: &addr) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
            Darwin.connect(fd, sockPtr, addrLen)
        }
    }
    guard connected == 0 else { return }

    line.withUnsafeBytes { rawBuf in
        guard let base = rawBuf.baseAddress else { return }
        var remaining = rawBuf.count
        var offset = 0
        while remaining > 0 {
            let sent = Darwin.send(fd, base.advanced(by: offset), remaining, 0)
            if sent <= 0 { break }
            offset += sent
            remaining -= sent
        }
    }
}

let socketPath = ProcessInfo.processInfo.environment["NIGHTLOCH_SOCKET_PATH"] ?? NightlochIPC.defaultSocketPath
let pollIntervalSeconds: UInt32 = 5

while true {
    let report = MacOSWindowProbe.captureReport()
    sendReport(report, to: socketPath)
    Darwin.sleep(pollIntervalSeconds)
}
