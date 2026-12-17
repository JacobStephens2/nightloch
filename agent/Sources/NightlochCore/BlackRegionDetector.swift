import Foundation

/// Thresholds for copy-protected video detection (Issue #13).
/// Note: these defaults require tuning against a week of real-world macOS usage.
public struct BlackRegionConfig: Sendable, Equatable {
    /// Pixel luma (0..255) at or below which a pixel counts as near-black.
    public let lumaThreshold: UInt8
    /// Minimum fraction of sampled pixels that must be near-black (e.g. 0.25 = 25% of window area).
    public let minDarkFraction: Double
    /// Minimum continuous seconds the dark-region + audio condition must persist before alerting.
    public let minPersistenceSeconds: TimeInterval

    public init(
        lumaThreshold: UInt8 = 12,
        minDarkFraction: Double = 0.25,
        minPersistenceSeconds: TimeInterval = 10
    ) {
        self.lumaThreshold = lumaThreshold
        self.minDarkFraction = minDarkFraction
        self.minPersistenceSeconds = minPersistenceSeconds
    }
}

public final class BlackRegionDetector: @unchecked Sendable {
    public let config: BlackRegionConfig
    private var darkSinceBySubject: [String: Date] = [:]

    public init(config: BlackRegionConfig = BlackRegionConfig()) {
        self.config = config
    }

    /// Evaluates pixel samples by reducing each to its dark fraction first.
    public func evaluate(
        frames: [FrameSample],
        audioStates: [AudioStateSnapshot],
        now: Date,
        macName: String
    ) -> [DetectionPayload] {
        let darkness = frames.map { frame in
            WindowDarkness(
                pid: frame.pid,
                ownerName: frame.ownerName,
                darkFraction: Self.computeDarkFraction(lumaBytes: frame.lumaBytes, threshold: config.lumaThreshold)
            )
        }
        return evaluate(darkness: darkness, audioStates: audioStates, now: now, macName: macName)
    }

    /// A window counts when it stays near-black while its app plays sound. Sound counts
    /// for the app responsible for the playing process, so a browser's helper counts
    /// for the browser.
    public func evaluate(
        darkness: [WindowDarkness],
        audioStates: [AudioStateSnapshot],
        now: Date,
        macName: String
    ) -> [DetectionPayload] {
        var audioByOwner: [String: Bool] = [:]
        var audioByPID: [Int32: Bool] = [:]
        for audio in audioStates {
            let trimmed = audio.ownerName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                audioByOwner[trimmed] = (audioByOwner[trimmed] ?? false) || audio.isPlayingAudio
            }
            audioByPID[audio.appPID] = (audioByPID[audio.appPID] ?? false) || audio.isPlayingAudio
        }

        var seenSubjects = Set<String>()
        var detections: [DetectionPayload] = []

        for window in darkness {
            let trimmed = window.ownerName.trimmingCharacters(in: .whitespacesAndNewlines)
            let subject = trimmed.isEmpty ? "PID \(window.pid)" : trimmed
            seenSubjects.insert(subject)

            let isPlayingAudio = audioByPID[window.pid] ?? audioByOwner[subject] ?? false

            guard isPlayingAudio, window.darkFraction >= config.minDarkFraction else {
                darkSinceBySubject.removeValue(forKey: subject)
                continue
            }

            if let started = darkSinceBySubject[subject] {
                if now.timeIntervalSince(started) >= config.minPersistenceSeconds {
                    detections.append(
                        DetectionPayload(
                            detail: "persistent near-black region while playing audio",
                            macName: macName,
                            signal: .protectedVideo,
                            subject: subject,
                            timestamp: now
                        )
                    )
                }
            } else {
                darkSinceBySubject[subject] = now
            }
        }

        // Clear subjects no longer present in current samples
        for existing in Array(darkSinceBySubject.keys) where !seenSubjects.contains(existing) {
            darkSinceBySubject.removeValue(forKey: existing)
        }

        return detections.sorted { $0.subject < $1.subject }
    }

    public static func computeDarkFraction(lumaBytes: [UInt8], threshold: UInt8) -> Double {
        guard !lumaBytes.isEmpty else { return 0 }
        var darkCount = 0
        for byte in lumaBytes where byte <= threshold {
            darkCount += 1
        }
        return Double(darkCount) / Double(lumaBytes.count)
    }
}
