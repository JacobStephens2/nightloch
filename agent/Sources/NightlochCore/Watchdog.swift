import Foundation

public protocol WatchdogTransport: Sendable {
    func ping(url: URL) async throws
}

public struct URLSessionWatchdogTransport: WatchdogTransport {
    public init() {}

    public func ping(url: URL) async throws {
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = 10
        let (_, response) = try await URLSession.shared.data(for: req)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            throw URLError(.badServerResponse)
        }
    }
}

public struct WatchdogPinger: Sendable {
    private let transport: any WatchdogTransport

    public init(transport: any WatchdogTransport = URLSessionWatchdogTransport()) {
        self.transport = transport
    }

    @discardableResult
    public func pingBestEffort(url: URL?) async -> Bool {
        guard let url else { return false }
        do {
            try await transport.ping(url: url)
            return true
        } catch {
            return false
        }
    }
}
