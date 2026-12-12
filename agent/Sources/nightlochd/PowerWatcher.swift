import Foundation
import IOKit
import IOKit.pwr_mgt
import NightlochCore

// iokit_common_msg() is a function-like C macro, so Swift can't import these.
private let messageCanSystemSleep: UInt32 = 0xE000_0270
private let messageSystemWillSleep: UInt32 = 0xE000_0280
private let messageSystemHasPoweredOn: UInt32 = 0xE000_0300

/// Sleep/wake state shared between the power callback and the poll loop.
final class PowerState: @unchecked Sendable {
    private let lock = NSLock()
    private var sleepNoticeAt: DispatchTime?
    private var wakePending = false
    private var wakeAttempts = 0

    /// After the sleep notice goes out, no Heartbeat may follow it before the
    /// Mac sleeps: the server drops the notice on every Heartbeat. DispatchTime
    /// stops during sleep, so the hold lapses after 60 s awake even if a wake
    /// message were missed, and Heartbeats can never stop for good.
    var isAsleep: Bool {
        lock.withLock {
            guard let at = sleepNoticeAt else { return false }
            return DispatchTime.now() < at + .seconds(60)
        }
    }

    func willSleep() { lock.withLock { sleepNoticeAt = .now() } }

    func poweredOn() {
        lock.withLock {
            sleepNoticeAt = nil
            wakePending = true
            wakeAttempts = 0
        }
    }

    /// True when a wake report is still owed; counts the attempt.
    func takeWakeAttempt(maxAttempts: Int) -> Bool {
        lock.withLock {
            guard wakePending, wakeAttempts < maxAttempts else {
                wakePending = false
                return false
            }
            wakeAttempts += 1
            return true
        }
    }

    func wakeReported() { lock.withLock { wakePending = false } }
}

/// Registers with the IOKit root power domain. `onWillSleep` runs before the
/// system is allowed to sleep, so it can send the sleep notice first.
final class PowerWatcher: @unchecked Sendable {
    private var rootPort: io_connect_t = 0
    private var notifyPort: IONotificationPortRef?
    private var notifier: io_object_t = 0
    private let onWillSleep: () -> Void
    private let onPoweredOn: () -> Void

    init(onWillSleep: @escaping () -> Void, onPoweredOn: @escaping () -> Void) {
        self.onWillSleep = onWillSleep
        self.onPoweredOn = onPoweredOn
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
        case messageSystemHasPoweredOn:
            onPoweredOn()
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
