import AgetorCrypto
import AgetorModels

/// One row of a task's history as the Mac sends it to a phone: what was saved, the ready form of it, and what of it is missing.
public struct TaskEvent: Sendable, Equatable {
    public var event: RunEvent
    public var parsed: JSONValue?
    public var truncated: Truncation?

    public init(event: RunEvent, parsed: JSONValue? = nil, truncated: Truncation? = nil) {
        self.event = event
        self.parsed = parsed
        self.truncated = truncated
    }

    public init(_ message: TaskEventMessage) { self.init(event: message.event, parsed: message.parsed, truncated: message.truncated) }

    /// A row of a page (`GET /tasks/:id/events/page`), or of the phone's own cache.
    public init(json: JSONValue) throws {
        guard var row = json.objectValue else { throw ParseError("event: expected an object") }
        parsed = row["parsed"]
        truncated = try row["truncated"].map { try Truncation(strict: $0, at: "event.truncated") }
        row["parsed"] = nil
        row["truncated"] = nil
        event = try RunEvent(strict: .object(row), at: "event")
    }

    public init(stored: Bytes) throws { try self.init(json: try JSONValue(content: String(decoding: stored, as: UTF8.self))) }

    public func stored() throws -> Bytes {
        var row = event.json.objectValue ?? JSONObject()
        if let parsed { row["parsed"] = parsed }
        if let truncated { row["truncated"] = truncated.json }
        return try JSONValue.object(row).canonicalBytes()
    }
}

/// `GET /tasks/:id/events/page`: rows from before one that the app has.
public struct EventPage: Sendable, Equatable {
    public var events: [TaskEvent]
    public var hasMore: Bool

    public init(json: JSONValue) throws {
        guard let rows = json["events"]?.arrayValue, let more = json["hasMore"]?.boolValue else { throw ParseError("EventPage: missing field") }
        events = rows.compactMap { try? TaskEvent(json: $0) }
        hasMore = more
    }
}
