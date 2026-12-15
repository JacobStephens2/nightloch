import Foundation
import NightlochCore
import SQLite3

/// macOS's system permission database, where Screen Recording grants live.
private let systemTCCPath = "/Library/Application Support/com.apple.TCC/TCC.db"

/// Every Screen Recording grant, or nil if the database can't be read. Reading it needs
/// Full Disk Access for nightlochd. The database is opened read-only and never changed.
func readScreenCaptureGrants(path: String = systemTCCPath) -> [ScreenCaptureGrant]? {
    var db: OpaquePointer?
    defer { sqlite3_close(db) }
    guard sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { return nil }

    var statement: OpaquePointer?
    defer { sqlite3_finalize(statement) }
    let sql = "SELECT client, auth_value FROM access WHERE service = 'kTCCServiceScreenCapture'"
    guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { return nil }

    var grants: [ScreenCaptureGrant] = []
    while true {
        switch sqlite3_step(statement) {
        case SQLITE_ROW:
            guard let client = sqlite3_column_text(statement, 0) else { continue }
            grants.append(ScreenCaptureGrant(client: String(cString: client), authValue: Int(sqlite3_column_int(statement, 1))))
        case SQLITE_DONE:
            return grants
        default:
            return nil
        }
    }
}
