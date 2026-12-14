import Foundation

public enum SendOutcome: Sendable, Equatable {
    case delivered
    /// The server read it and said it's invalid, so sending it again won't help.
    case refused
    case failed
}

/// Detections waiting to reach the server, oldest first. A detection that starts
/// and ends while the Mac is offline would otherwise never be reported.
public struct DetectionOutbox: Sendable {
    /// Keeps one flush from holding up polling for long.
    private static let flushLimit = 50

    private var waiting: [DetectionPayload] = []
    private let capacity: Int

    public init(capacity: Int = 2000) {
        self.capacity = capacity
    }

    public var isEmpty: Bool { waiting.isEmpty }

    /// When full, drops only repeat sightings, so one noisy app can't push out something new.
    public mutating func add(_ detections: [DetectionPayload]) {
        for detection in detections {
            let isFull = waiting.count >= capacity
            if isFull && waiting.contains(where: { $0.signal == detection.signal && $0.subject == detection.subject }) {
                continue
            }
            waiting.append(detection)
        }
    }

    /// Sends in order and stops at the first failure. Returns false if one failed.
    public mutating func flush(send: (DetectionPayload) async -> SendOutcome) async -> Bool {
        for _ in 0..<Self.flushLimit {
            guard let next = waiting.first else { break }
            if await send(next) == .failed { return false }
            waiting.removeFirst()
        }
        return true
    }
}
