import Foundation

/// Protected video in a Chrome-based browser, seen from the process list (#73).
/// While a page plays DRM video, the browser runs a helper whose utility sub-type is
/// the content decryption module; it exits soon after the tab closes. Only browsers
/// count: Spotify and other Chrome-engine apps run the same helper for music.
public enum BrowserDRMDetector {
    public static let drmSubTypes: Set<String> = ["media.mojom.CdmServiceBroker"]

    /// Browsers built on Chrome, by app bundle name.
    public static let browsers: Set<String> = [
        "Google Chrome", "Google Chrome Beta", "Google Chrome Dev", "Google Chrome Canary",
        "Microsoft Edge", "Brave Browser", "Arc", "Chromium",
    ]

    /// Whether a process's arguments are worth reading: only a browser's helpers.
    public static func shouldReadSubType(executablePath: String?, name: String) -> Bool {
        name.contains("Helper") && browserName(executablePath: executablePath) != nil
    }

    public static func detect(processes: [ProcessSnapshot], timestamp: Date, macName: String) -> [DetectionPayload] {
        let names = Set(processes.compactMap { process -> String? in
            guard let subType = process.utilitySubType, drmSubTypes.contains(subType) else { return nil }
            return browserName(executablePath: process.executablePath)
        })
        return names.sorted().map { name in
            DetectionPayload(
                detail: "browser DRM module running",
                macName: macName,
                signal: .protectedVideo,
                subject: name,
                timestamp: timestamp
            )
        }
    }

    /// The outermost app bundle in the path, if it is a Chrome-based browser.
    public static func browserName(executablePath: String?) -> String? {
        guard let path = executablePath,
              let app = path.split(separator: "/").first(where: { $0.hasSuffix(".app") })
        else { return nil }
        let name = String(app.dropLast(".app".count))
        return browsers.contains(name) ? name : nil
    }
}
