import AgetorCrypto
import Foundation

/// One WebSocket to the relay. `receive` throws once it is closed.
public protocol RelaySocket: Sendable {
    func send(_ frame: Bytes) async throws
    func receive() async throws -> Bytes
    func close()
}

public protocol RelayDialer: Sendable {
    func dial(_ url: URL) -> any RelaySocket
}

/// Follows no redirect: an address either answers itself or it doesn't count.
final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) { completionHandler(nil) }
}

extension URLSession {
    /// Keeps nothing on disk and sends nothing it was not told to.
    static func plain() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.urlCredentialStorage = nil
        return URLSession(configuration: configuration, delegate: NoRedirects(), delegateQueue: nil)
    }
}

public struct WebSocketDialer: RelayDialer {
    private let session = URLSession.plain()

    public init() {}

    public func dial(_ url: URL) -> any RelaySocket {
        let task = session.webSocketTask(with: url)
        task.maximumMessageSize = ProtocolConstants.maxRelayFrameBytes
        task.resume()
        return WebSocket(task: task)
    }

    private struct WebSocket: RelaySocket {
        let task: URLSessionWebSocketTask

        func send(_ frame: Bytes) async throws { try await task.send(.data(Data(frame))) }

        func receive() async throws -> Bytes {
            guard case .data(let data) = try await task.receive() else { throw RelayError.badFrame }
            return Bytes(data)
        }

        func close() { task.cancel(with: .normalClosure, reason: nil) }
    }
}
