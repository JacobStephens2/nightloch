import CoreGraphics
import Foundation
import NightlochCore
import ScreenCaptureKit

/// Samples windows for protected video. Each window is captured at thumbnail size,
/// reduced to the fraction of near-black pixels, and the pixels are dropped at once:
/// they are never written to disk or sent anywhere (issue #13).
public enum MacOSFrameProbe {
    /// Enough pixels to judge a large black area, too few to show what is on screen.
    static let sampleWidth = 64

    public static func darkness(of windows: [WindowSnapshot], lumaThreshold: UInt8) async -> [WindowDarkness] {
        guard !windows.isEmpty,
              let content = try? await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        else { return [] }
        let byID = Dictionary(content.windows.map { ($0.windowID, $0) }, uniquingKeysWith: { first, _ in first })

        var results: [WindowDarkness] = []
        for window in windows {
            guard let scWindow = byID[window.windowID],
                  let luma = await sampleLuma(scWindow)
            else { continue }
            results.append(
                WindowDarkness(
                    pid: window.ownerPID,
                    ownerName: window.ownerName ?? "",
                    darkFraction: BlackRegionDetector.computeDarkFraction(lumaBytes: luma, threshold: lumaThreshold)
                )
            )
        }
        return results
    }

    private static func sampleLuma(_ window: SCWindow) async -> [UInt8]? {
        let aspect = window.frame.width > 0 ? window.frame.height / window.frame.width : 0.625
        let width = sampleWidth
        let height = max(1, Int((Double(width) * aspect).rounded()))

        let configuration = SCStreamConfiguration()
        configuration.width = width
        configuration.height = height
        configuration.showsCursor = false
        let filter = SCContentFilter(desktopIndependentWindow: window)
        guard let image = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration) else {
            return nil
        }

        // Redraw into an 8-bit grayscale buffer: one luma byte per pixel.
        var luma = [UInt8](repeating: 255, count: width * height)
        let drawn = luma.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(
                data: buffer.baseAddress,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: width,
                space: CGColorSpaceCreateDeviceGray(),
                bitmapInfo: CGImageAlphaInfo.none.rawValue
            ) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        return drawn ? luma : nil
    }
}
