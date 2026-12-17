import CoreAudio
import Darwin
import Foundation
import NightlochCore

/// Which processes are playing sound, from Core Audio's process list (macOS 14.2+).
/// Browsers play from helper processes, so each is tagged with the app responsible for it.
public enum MacOSAudioProbe {
    public static func capture() -> [AudioStateSnapshot] {
        processObjects().compactMap { object in
            guard let pid: pid_t = property(object, kAudioProcessPropertyPID),
                  let running: UInt32 = property(object, kAudioProcessPropertyIsRunningOutput),
                  running != 0
            else { return nil }
            let responsible = responsiblePID(for: pid)
            return AudioStateSnapshot(
                pid: pid,
                ownerName: processName(pid),
                isPlayingAudio: true,
                responsiblePID: responsible == pid ? nil : responsible
            )
        }
    }

    private static func processObjects() -> [AudioObjectID] {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyProcessObjectList,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let system = AudioObjectID(kAudioObjectSystemObject)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr, size > 0 else { return [] }
        var objects = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &objects) == noErr else { return [] }
        return objects
    }

    private static func property<T>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> T? {
        var address = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var size = UInt32(MemoryLayout<T>.size)
        let value = UnsafeMutablePointer<T>.allocate(capacity: 1)
        defer { value.deallocate() }
        guard AudioObjectGetPropertyData(object, &address, 0, nil, &size, value) == noErr else { return nil }
        return value.pointee
    }

    private typealias ResponsibleFunction = @convention(c) (pid_t) -> pid_t

    /// macOS's own record of which app a helper belongs to: Safari for "Safari Graphics
    /// and Media", Google Chrome for its helpers. Looked up at run time because the
    /// function isn't in a public header; without it, sound counts for the process itself.
    private static let responsibleFunction: ResponsibleFunction? = {
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid") else {
            return nil
        }
        return unsafeBitCast(symbol, to: ResponsibleFunction.self)
    }()

    private static func responsiblePID(for pid: pid_t) -> pid_t {
        guard let function = responsibleFunction else { return pid }
        let responsible = function(pid)
        return responsible > 0 ? responsible : pid
    }

    private static func processName(_ pid: pid_t) -> String {
        var buffer = [UInt8](repeating: 0, count: 256)
        let length = proc_name(pid, &buffer, UInt32(buffer.count))
        return length > 0 ? String(decoding: buffer.prefix(Int(length)), as: UTF8.self) : ""
    }
}
