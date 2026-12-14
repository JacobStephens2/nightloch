import Darwin
import Foundation
import NightlochCore

/// Shutdowns and startups from macOS's login records, the source `last` reads.
/// `pmset -g log` covers only about a week and hasn't been seen to record them.
/// Losing power leaves a startup with no shutdown, so that silence stays unexplained.
func readShutdownEvents(since cutoff: Date) -> [PowerEvent] {
    setutxent_wtmp(1)
    defer { endutxent_wtmp() }
    var events: [PowerEvent] = []
    while let entry = getutxent_wtmp() {
        let kind: PowerEventKind
        switch Int32(entry.pointee.ut_type) {
        case SHUTDOWN_TIME: kind = .shutdown
        case BOOT_TIME: kind = .boot
        default: continue
        }
        let timestamp = Date(timeIntervalSince1970: TimeInterval(entry.pointee.ut_tv.tv_sec))
        if timestamp >= cutoff {
            events.append(PowerEvent(kind: kind, timestamp: timestamp))
        }
    }
    return events.sorted { $0.timestamp < $1.timestamp }
}

func readBootTime() -> Date? {
    var boot = timeval()
    var size = MemoryLayout<timeval>.stride
    guard sysctlbyname("kern.boottime", &boot, &size, nil, 0) == 0, boot.tv_sec > 0 else { return nil }
    return Date(timeIntervalSince1970: TimeInterval(boot.tv_sec))
}
