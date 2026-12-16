import CryptoKit
import Foundation

public struct SignedRequest: Sendable, Equatable {
    public let path: String
    public let timestamp: Int64
    public let signatureHex: String
    public let body: Data
    public let macID: String?

    public init(path: String, timestamp: Int64, signatureHex: String, body: Data, macID: String? = nil) {
        self.path = path
        self.timestamp = timestamp
        self.signatureHex = signatureHex
        self.body = body
        self.macID = macID
    }

    public func urlRequest(baseURL: URL) -> URLRequest? {
        guard let url = URL(string: path, relativeTo: baseURL) else { return nil }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 10
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(String(timestamp), forHTTPHeaderField: "X-Nightloch-Timestamp")
        request.setValue(signatureHex, forHTTPHeaderField: "X-Nightloch-Signature")
        request.setValue(macID, forHTTPHeaderField: "X-Nightloch-Mac-Id")
        request.httpBody = body
        return request
    }
}

public enum WireSigner {
    public static func sign(
        path: String,
        body: Data,
        timestamp: Int64,
        secretKey: String,
        macID: String? = nil
    ) -> SignedRequest {
        let prefix = macID.map { "mac:\($0).\(timestamp)." } ?? "\(timestamp)."
        var message = Data(prefix.utf8)
        message.append(body)

        let key = SymmetricKey(data: Data(secretKey.utf8))
        let mac = HMAC<SHA256>.authenticationCode(for: message, using: key)
        let signatureHex = mac.map { String(format: "%02x", $0) }.joined()

        return SignedRequest(
            path: path,
            timestamp: timestamp,
            signatureHex: signatureHex,
            body: body,
            macID: macID
        )
    }
}
