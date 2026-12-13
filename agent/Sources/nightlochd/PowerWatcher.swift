import Foundation
import IOKit
import IOKit.pwr_mgt

// iokit_common_msg() is a function-like C macro, so Swift can't import these.
private let messageCanSystemSleep: UInt32 = 0xE000_0270
private let messageSystemWillSleep: UInt32 = 0xE000_0280

/// Registers with the IOKit root power domain. `onWillSleep` runs before the
/// system is allowed to sleep, so it can send the sleep notice first.
final class PowerWatcher: @unchecked Sendable {
    private var rootPort: io_connect_t = 0
    private var notifyPort: IONotificationPortRef?
    private var notifier: io_object_t = 0
    private let onWillSleep: () -> Void

    init(onWillSleep: @escaping () -> Void) {
        self.onWillSleep = onWillSleep
    }

    func start(queue: DispatchQueue) -> Bool {
        let refcon = Unmanaged.passUnretained(self).toOpaque()
        rootPort = IORegisterForSystemPower(refcon, &notifyPort, { refcon, _, messageType, argument in
            guard let refcon else { return }
            let watcher = Unmanaged<PowerWatcher>.fromOpaque(refcon).takeUnretainedValue()
            watcher.handle(messageType: messageType, argument: argument)
        }, &notifier)
        guard rootPort != 0, let notifyPort else { return false }
        IONotificationPortSetDispatchQueue(notifyPort, queue)
        return true
    }

    private func handle(messageType: UInt32, argument: UnsafeMutableRawPointer?) {
        let notificationID = Int(bitPattern: argument)
        switch messageType {
        case messageCanSystemSleep:
            IOAllowPowerChange(rootPort, notificationID)
        case messageSystemWillSleep:
            onWillSleep()
            IOAllowPowerChange(rootPort, notificationID)
        default:
            break
        }
    }
}

/// Reads `pmset -g log` (several MB; about a second to produce).
func readPowerLog() -> String? {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/pmset")
    process.arguments = ["-g", "log"]
    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = FileHandle.nullDevice
    do {
        try process.run()
    } catch {
        return nil
    }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    return String(data: data, encoding: .utf8)
}
