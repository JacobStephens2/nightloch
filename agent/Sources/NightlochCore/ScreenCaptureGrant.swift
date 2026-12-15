import SQLite3

/// One Screen Recording row from macOS's permission (TCC) database.
public struct ScreenCaptureGrant: Equatable, Sendable {
    public let client: String
    public let authValue: Int

    public init(client: String, authValue: Int) {
        self.client = client
        self.authValue = authValue
    }

    /// TCC's auth_value 2 means allowed; 0 denied, others limited or unknown.
    public var isAllowed: Bool { authValue == 2 }
}

/// Reads Screen Recording grants and decides whether EverAccountable has one.
/// The database is only ever opened read-only, and EverAccountable is never changed.
public enum ScreenCaptureGrants {
    /// macOS's system permission database, where Screen Recording grants live.
    public static let systemDatabasePath = "/Library/Application Support/com.apple.TCC/TCC.db"

    /// EverAccountable's app and the helper it bundles. Only these exact identifiers count.
    static let everAccountableClients: Set<String> = ["com.everaccountable.macos", "com.everaccountable.macos.helper"]

    /// Whether EverAccountable may record the screen: nil when the database couldn't be read,
    /// so "not checked" is never shown as a failure on a Mac that was never able to check.
    public static func everAccountableGranted(_ grants: [ScreenCaptureGrant]?) -> Bool? {
        guard let grants else { return nil }
        return grants.contains { everAccountableClients.contains($0.client) && $0.isAllowed }
    }

    /// Every Screen Recording grant, or nil if the database can't be read. Reading the
    /// system database needs Full Disk Access for nightlochd.
    public static func read(path: String = systemDatabasePath) -> [ScreenCaptureGrant]? {
        var db: OpaquePointer?
        defer { sqlite3_close(db) }
        guard sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { return nil }
        // tccd may be writing; wait briefly rather than report "not checked" for one poll.
        sqlite3_busy_timeout(db, 1000)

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
}
