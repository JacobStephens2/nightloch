import Foundation

public enum PowerLogParser {
    public static func parse(_ rawOutput: String) -> [PowerEvent] {
        var events: [PowerEvent] = []
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss Z"

        for rawLine in rawOutput.split(whereSeparator: \.isNewline) {
            let line = rawLine.trimmingCharacters(in: .whitespaces)
            guard line.count >= 26 else { continue }

            // pmset -g log timestamps start with "YYYY-MM-DD HH:MM:SS -0500"
            let prefix = String(line.prefix(25))
            guard let timestamp = formatter.date(from: prefix) else { continue }
            let rest = String(line.dropFirst(25))

            if rest.contains("Entering Sleep") {
                events.append(PowerEvent(kind: .sleep, timestamp: timestamp))
            } else if rest.contains("DarkWake") {
                // DarkWake is background maintenance wake, not user Wake
                continue
            } else if rest.contains("Wake from") || rest.contains("\tWake ") || rest.contains(" Wake ") {
                events.append(PowerEvent(kind: .wake, timestamp: timestamp))
            } else if rest.contains("Shutdown") {
                events.append(PowerEvent(kind: .shutdown, timestamp: timestamp))
            } else if rest.contains("Kernel Boot") || rest.contains("Start ") {
                events.append(PowerEvent(kind: .boot, timestamp: timestamp))
            }
        }

        return events.sorted { $0.timestamp < $1.timestamp }
    }
}
