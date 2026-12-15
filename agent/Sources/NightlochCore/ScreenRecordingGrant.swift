/// One Screen Recording row from macOS's permission (TCC) database.
public struct ScreenCaptureGrant: Equatable, Sendable {
    public let client: String
    /// 2 means allowed; anything else means not.
    public let authValue: Int

    public init(client: String, authValue: Int) {
        self.client = client
        self.authValue = authValue
    }
}

/// EverAccountable's app and the helper it bundles. Only these exact identifiers count.
public let everAccountableClients: Set<String> = ["com.everaccountable.macos", "com.everaccountable.macos.helper"]

/// Whether EverAccountable may record the screen: nil when the database couldn't be read
/// (Nightloch lacks Full Disk Access), so "not checked" is never shown as a failure.
public func everAccountableScreenRecordingGranted(_ grants: [ScreenCaptureGrant]?) -> Bool? {
    guard let grants else { return nil }
    return grants.contains { everAccountableClients.contains($0.client) && $0.authValue == 2 }
}
