import XCTest
@testable import NightlochCore

/// EverAccountable's Screen Recording grant, read from synthetic rows of macOS's
/// permission database (never the real one, and never by revoking the grant).
final class ScreenRecordingGrantTests: XCTestCase {
    private func grant(_ client: String, _ authValue: Int) -> ScreenCaptureGrant {
        ScreenCaptureGrant(client: client, authValue: authValue)
    }

    func testNotCheckedWhenTheDatabaseCantBeRead() {
        XCTAssertNil(everAccountableScreenRecordingGranted(nil))
    }

    func testGrantedWhenTheAppOrItsHelperIsAllowed() {
        XCTAssertEqual(everAccountableScreenRecordingGranted([grant("com.everaccountable.macos", 2)]), true)
        XCTAssertEqual(
            everAccountableScreenRecordingGranted([
                grant("com.everaccountable.macos", 0),
                grant("com.everaccountable.macos.helper", 2),
            ]),
            true
        )
    }

    func testNotGrantedWhenDeniedOrMissing() {
        XCTAssertEqual(everAccountableScreenRecordingGranted([grant("com.everaccountable.macos", 0)]), false)
        XCTAssertEqual(everAccountableScreenRecordingGranted([grant("com.other.app", 2)]), false)
        XCTAssertEqual(everAccountableScreenRecordingGranted([]), false)
    }

    // Another app can't pass for EverAccountable by sharing part of its name.
    func testOnlyEverAccountablesOwnIdentifiersCount() {
        XCTAssertEqual(everAccountableScreenRecordingGranted([grant("com.everaccountable.macos.fake.lookalike", 2)]), false)
        XCTAssertEqual(everAccountableScreenRecordingGranted([grant("com.everaccountable.macosx", 2)]), false)
    }
}
