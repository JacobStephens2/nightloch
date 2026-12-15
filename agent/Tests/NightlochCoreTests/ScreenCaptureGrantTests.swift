import Foundation
import SQLite3
import XCTest
@testable import NightlochCore

/// EverAccountable's Screen Recording grant, read from synthetic permission databases
/// (never the real one, and never by revoking the grant).
final class ScreenCaptureGrantTests: XCTestCase {
    private func grant(_ client: String, _ authValue: Int) -> ScreenCaptureGrant {
        ScreenCaptureGrant(client: client, authValue: authValue)
    }

    /// A throwaway database shaped like TCC's `access` table.
    private func database(_ rows: [(service: String, client: String, authValue: Int)]) throws -> String {
        let path = FileManager.default.temporaryDirectory.appendingPathComponent("tcc-\(UUID().uuidString).db").path
        var db: OpaquePointer?
        XCTAssertEqual(sqlite3_open(path, &db), SQLITE_OK)
        defer { sqlite3_close(db) }
        var sql = "CREATE TABLE access (service TEXT, client TEXT, client_type INTEGER, auth_value INTEGER);"
        for row in rows {
            sql += "INSERT INTO access VALUES ('\(row.service)', '\(row.client)', 0, \(row.authValue));"
        }
        XCTAssertEqual(sqlite3_exec(db, sql, nil, nil, nil), SQLITE_OK)
        return path
    }

    // MARK: Deciding

    func testNotCheckedWhenTheDatabaseCantBeRead() {
        XCTAssertNil(ScreenCaptureGrants.everAccountableGranted(nil))
    }

    func testGrantedWhenTheAppOrItsHelperIsAllowed() {
        XCTAssertEqual(ScreenCaptureGrants.everAccountableGranted([grant("com.everaccountable.macos", 2)]), true)
        XCTAssertEqual(
            ScreenCaptureGrants.everAccountableGranted([
                grant("com.everaccountable.macos", 0),
                grant("com.everaccountable.macos.helper", 2),
            ]),
            true
        )
    }

    func testNotGrantedWhenDeniedOrMissing() {
        XCTAssertEqual(ScreenCaptureGrants.everAccountableGranted([grant("com.everaccountable.macos", 0)]), false)
        XCTAssertEqual(ScreenCaptureGrants.everAccountableGranted([grant("com.other.app", 2)]), false)
        XCTAssertEqual(ScreenCaptureGrants.everAccountableGranted([]), false)
    }

    // Another app can't pass for EverAccountable by sharing part of its name.
    func testOnlyEverAccountablesOwnIdentifiersCount() {
        XCTAssertEqual(ScreenCaptureGrants.everAccountableGranted([grant("com.everaccountable.macos.fake.lookalike", 2)]), false)
        XCTAssertEqual(ScreenCaptureGrants.everAccountableGranted([grant("com.everaccountable.macosx", 2)]), false)
    }

    // MARK: Reading

    func testReadsOnlyScreenRecordingRows() throws {
        let path = try database([
            ("kTCCServiceScreenCapture", "com.everaccountable.macos", 2),
            ("kTCCServiceMicrophone", "com.everaccountable.macos", 0),
            ("kTCCServiceScreenCapture", "com.other.app", 0),
        ])
        XCTAssertEqual(
            ScreenCaptureGrants.read(path: path),
            [grant("com.everaccountable.macos", 2), grant("com.other.app", 0)]
        )
        XCTAssertEqual(ScreenCaptureGrants.everAccountableGranted(ScreenCaptureGrants.read(path: path)), true)
    }

    func testUnreadableWhenTheDatabaseIsMissingOrNotTCC() throws {
        XCTAssertNil(ScreenCaptureGrants.read(path: "/nonexistent/TCC.db"))
        let notTCC = FileManager.default.temporaryDirectory.appendingPathComponent("other-\(UUID().uuidString).db").path
        var db: OpaquePointer?
        sqlite3_open(notTCC, &db)
        sqlite3_exec(db, "CREATE TABLE something (x INTEGER);", nil, nil, nil)
        sqlite3_close(db)
        XCTAssertNil(ScreenCaptureGrants.read(path: notTCC))
    }

    // The read-only open leaves the database exactly as it was.
    func testReadingDoesNotChangeTheDatabase() throws {
        let path = try database([("kTCCServiceScreenCapture", "com.everaccountable.macos", 2)])
        let before = try Data(contentsOf: URL(fileURLWithPath: path))
        _ = ScreenCaptureGrants.read(path: path)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: path)), before)
    }
}
