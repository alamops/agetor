import AgetorCrypto
import AgetorModels

/// A call to one of the Mac's routes.
public struct Request: Sendable, Equatable {
    public var method: HTTPMethod
    public var path: String
    public var query: String?
    public var body: JSONValue?
    /// Names a change once and for all: the Mac answers a repeat with the first result instead of doing it again. A retry keeps it.
    public var idem: Bytes?
    public var decision: SignedDecision?

    private init(method: HTTPMethod, path: String, query: String?, body: JSONValue?, idem: Bytes?, decision: SignedDecision?) {
        self.method = method
        self.path = path
        self.query = query
        self.body = body
        self.idem = idem
        self.decision = decision
    }

    public static func get(_ path: String, query: String? = nil) -> Request {
        Request(method: .get, path: path, query: query, body: nil, idem: nil, decision: nil)
    }

    public static func change(_ method: HTTPMethod, _ path: String, body: JSONValue? = nil, decision: SignedDecision? = nil) -> Request {
        Request(method: method, path: path, query: nil, body: body, idem: .random(16), decision: decision)
    }

    /// How a signed decision names this call.
    public var route: String { "\(method.rawValue) \(path)" }
}

public struct Response: Sendable, Equatable {
    public let status: Int
    public let contentType: String
    public let body: Bytes

    init(_ message: ResponseMessage) throws {
        status = Int(message.status)
        contentType = message.contentType
        body = message.encoding == .utf8 ? Bytes(message.body.utf8) : try Bytes(base64: message.body)
    }

    public init(status: Int, contentType: String, body: Bytes) {
        self.status = status
        self.contentType = contentType
        self.body = body
    }

    public func json() throws -> JSONValue { try JSONValue(content: String(decoding: body, as: UTF8.self)) }

    /// Throws what the Mac refused with.
    public func successful() throws -> Response {
        guard (200..<300).contains(status) else { throw APIError(status: status, body: try? json()) }
        return self
    }
}
