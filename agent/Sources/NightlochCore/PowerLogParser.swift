import Foundation

public enum PowerLogParser {
    // A pmset -g log line: "YYYY-MM-DD HH:MM:SS -0500 Domain              \tMessage".
    private static let timestampLength = 25

    public static func parse(_ rawOutput: String) -> [PowerEvent] {
        var events: [PowerEvent] = []
        let formatter = timestampFormatter()

        for rawLine in rawOutput.split(whereSeparator: \.isNewline) {
            guard let kind = eventKind(rawLine),
                  let timestamp = formatter.date(from: String(rawLine.prefix(timestampLength)))
            else { continue }
            events.append(PowerEvent(kind: kind, timestamp: timestamp))
        }

        return events.sorted { $0.timestamp < $1.timestamp }
    }

    /// Events at or after `cutoff`, so a wake report carries only recent history.
    public static func parse(_ rawOutput: String, since cutoff: Date) -> [PowerEvent] {
        parse(rawOutput).filter { $0.timestamp >= cutoff }
    }

    /// True when the last sleep/wake transition is a full Wake. False during a
    /// DarkWake (lid closed, background maintenance), and while the log still
    /// ends at a Sleep because powerd hasn't written the wake yet. A sleep from
    /// before the Mac last started up doesn't count: starting up ended it.
    public static func isFullyAwake(_ rawOutput: String, bootedAt: Date? = nil) -> Bool {
        for rawLine in rawOutput.split(whereSeparator: \.isNewline).reversed() {
            switch domain(rawLine) {
            case "Wake", "Start": return true
            case "Sleep", "DarkWake":
                guard let bootedAt,
                      let timestamp = timestampFormatter().date(from: String(rawLine.prefix(timestampLength)))
                else { return false }
                return timestamp < bootedAt
            default: continue
            }
        }
        return true
    }

    private static func timestampFormatter() -> DateFormatter {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss Z"
        return formatter
    }

    /// Matches the domain column exactly. Other domains ("Wake Requests",
    /// "Kernel Client Acks") mention waking in their text without being wakes.
    private static func eventKind(_ line: Substring) -> PowerEventKind? {
        switch domain(line) {
        case "Sleep": return .sleep
        case "Wake": return .wake
        case "Shutdown": return .shutdown
        case "Start": return .boot
        default: return nil // DarkWake included: the night's sleep stays open
        }
    }

    private static func domain(_ line: Substring) -> String? {
        guard let tab = line.firstIndex(of: "\t") else { return nil }
        return line[..<tab].dropFirst(timestampLength).trimmingCharacters(in: .whitespaces)
    }
}
