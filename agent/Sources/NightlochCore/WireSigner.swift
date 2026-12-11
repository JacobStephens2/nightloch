import CryptoKit
import Foundation

public struct SignedRequest: Sendable, Equatable {
    public let path: String
    public let timestamp: Int64
    public let signatureHex: String
    public let body: Data

    public init(path: String, timestamp: Int64, signatureHex: String, body: Data) {
        self.path = path
        self.timestamp = timestamp
        self.signatureHex = signatureHex
        self.body = body
    }
}

public enum WireSigner {
    public static func sign(
        path: String,
        body: Data,
        timestamp: Int64,
        secretKey: String
    ) -> SignedRequest {
        var message = Data("\(timestamp).".utf8)
        message.append(body)

        let key = SymmetricKey(data: Data(secretKey.utf8))
        let mac = HMAC<SHA256>.authenticationCode(for: message, using: key)
        let signatureHex = mac.map { String(format: "%02x", $0) }.joined()

        return SignedRequest(
            path: path,
            timestamp: timestamp,
            signatureHex: signatureHex,
            body: body
        )
    }
}
