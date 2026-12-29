import AgetorCrypto
import Foundation

/// The address at which Apple reaches this app.
public struct PushToken: Sendable, Equatable {
    /// Which of Apple's two services it is for: the app's `aps-environment` entitlement.
    public enum Environment: String, Sendable { case development, production }

    public let bytes: Bytes
    public let environment: Environment

    public init(bytes: Bytes, environment: Environment) {
        self.bytes = bytes
        self.environment = environment
    }

    var fields: JSONObject {
        ["platform": "ios", "environment": .string(environment.rawValue), "token": .string(bytes.hex)]
    }
}

/// The service that hands a Mac's sealed pushes to Apple (docs/specs/push-gateway-contract.md). It knows this app by a reference and a
/// key, one pair for each paired Mac.
public struct PushGateway: Sendable {
    public enum Failure: Error, Equatable {
        /// The registration doesn't exist any more.
        case gone
        /// Not now: too many requests, or the service is paused.
        case later
        case refused(Int)
    }

    /// What `make` needs of a request besides its fields, so that tests can say what it is.
    struct Stamp {
        var now = Date.now
        var nonce = Bytes.random(16)
    }

    private let address: String
    private let send: @Sendable (URLRequest) async throws -> (Data, Int)

    public init(address: String) { self.init(address: address, send: Self.overTheWeb) }

    init(address: String, send: @escaping @Sendable (URLRequest) async throws -> (Data, Int)) {
        self.address = address
        self.send = send
    }

    public func register(_ token: PushToken) async throws -> (reference: String, sendKey: Bytes) {
        let answer = try await call(try request("POST", "/v1/register", try JSONValue.object(token.fields).canonicalBytes()))
        let json = try JSONValue(content: String(decoding: answer, as: UTF8.self))
        guard let reference = json["push_ref"]?.stringValue, (try? Bytes(hex: reference))?.count == 16, let key = json["send_key"]?.stringValue,
            let sendKey = try? Bytes(hex: key), sendKey.count == 32
        else { throw Failure.refused(201) }
        return (reference, sendKey)
    }

    /// For a new token, and at least once a month: a registration that nobody uses is deleted.
    public func replace(_ reference: String, sendKey: Bytes, with token: PushToken) async throws {
        _ = try await call(try make("PUT", reference, sendKey, token.fields))
    }

    public func unregister(_ reference: String, sendKey: Bytes) async throws {
        _ = try await call(try make("DELETE", reference, sendKey, [:]))
    }

    /// A request about a registration, signed with its key and good once.
    func make(_ method: String, _ reference: String, _ sendKey: Bytes, _ fields: JSONObject, _ stamp: Stamp = Stamp()) throws -> URLRequest {
        var body = fields
        body["push_ref"] = .string(reference)
        body["ts"] = JSONValue(Int64(stamp.now.timeIntervalSince1970 * 1000))
        body["nonce"] = .string(stamp.nonce.hex)
        let bytes = try JSONValue.object(body).canonicalBytes()
        var request = try request(method, "/v1/register/\(reference)", bytes)
        request.setValue(Derive.pushRequestMAC(sendKey: sendKey, canonicalRequest: bytes).hex, forHTTPHeaderField: "x-agetor-mac")
        return request
    }

    private func request(_ method: String, _ path: String, _ body: Bytes) throws -> URLRequest {
        guard let url = URL(string: address + path) else { throw RelayError.badAddress }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 20)
        request.httpMethod = method
        request.httpBody = Data(body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        return request
    }

    private func call(_ request: URLRequest) async throws -> Bytes {
        let (data, status) = try await send(request)
        switch status {
        case 200..<300: return Bytes(data)
        case 410: throw Failure.gone
        case 429, 500...: throw Failure.later
        default: throw Failure.refused(status)
        }
    }

    private static func overTheWeb(_ request: URLRequest) async throws -> (Data, Int) {
        let session = URLSession.plain()
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: request)
        return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
    }
}
