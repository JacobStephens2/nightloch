import Darwin
import Foundation
import NightlochCore

/// Shutdowns and startups from macOS's login records, the source `last` reads.
/// `pmset -g log` covers only about a week and hasn't been seen to record them.
/// Losing power leaves a startup with no shutdown, so that silence stays unexplained.
func readShutdownEvents(since cutoff: Date) -> [PowerEvent] {
    readLoginRecords(since: cutoff).compactMap { record in
        switch record.type {
        case SHUTDOWN_TIME: PowerEvent(kind: .shutdown, timestamp: record.at)
        case BOOT_TIME: PowerEvent(kind: .boot, timestamp: record.at)
        default: nil
        }
    }
}

/// When someone first logged in after the Mac started up at `bootedAt`, or nil if nobody has yet.
/// Used only to time Nightloch's own start, and never sent.
func readFirstLogin(since bootedAt: Date) -> Date? {
    if let login = readLoginRecords(since: bootedAt).first(where: { $0.type == USER_PROCESS }) { return login.at }
    // Someone is logged in with no record of when, so allow no time for a wait at the login screen.
    return MacOSProbe.readSomeoneAtConsole() ? bootedAt : nil
}

/// In the order they were written, which isn't always by time: the clock can be put back.
private func readLoginRecords(since cutoff: Date) -> [(type: Int32, at: Date)] {
    setutxent_wtmp(1)
    defer { endutxent_wtmp() }
    var records: [(type: Int32, at: Date)] = []
    while let entry = getutxent_wtmp() {
        let at = Date(timeIntervalSince1970: TimeInterval(entry.pointee.ut_tv.tv_sec))
        records.append((Int32(entry.pointee.ut_type), at))
    }
    // In case a macOS version hands them over newest first.
    if let first = records.first, let last = records.last, first.at > last.at { records.reverse() }
    return records.filter { $0.at >= cutoff }
}

func readBootTime() -> Date? {
    var boot = timeval()
    var size = MemoryLayout<timeval>.stride
    guard sysctlbyname("kern.boottime", &boot, &size, nil, 0) == 0, boot.tv_sec > 0 else { return nil }
    return Date(timeIntervalSince1970: TimeInterval(boot.tv_sec))
}
