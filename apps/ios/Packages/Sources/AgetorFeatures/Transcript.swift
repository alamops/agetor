import AgetorCrypto
import AgetorModels
import Foundation

/// A task's history as rows to draw. The Mac says what a row means (`src/bun/remote/projection.ts`); here a tool's result joins its call,
/// and what the Mac sends twice is shown once.
public struct Transcript: Sendable, Equatable {
    public struct Row: Sendable, Equatable, Identifiable {
        public struct ID: Sendable, Hashable {
            public let event: Int64
            /// An agent's message with a handoff in it is more than one row.
            public let part: Int

            public init(event: Int64, part: Int) {
                self.event = event
                self.part = part
            }
        }

        public let id: ID
        public let at: Date
        public var content: Content
    }

    public enum Content: Sendable, Equatable {
        case user([Line])
        /// Markdown.
        case agent(String)
        case handoff(Handoff)
        case thinking(String)
        case tool(Tool)
        /// What an orchestrator was told of its tasks.
        case news([String])
        /// A line of the app's own, and the task that it is about.
        case notice(String, task: String?)
        /// The conversation got too long and the agent goes on from a summary.
        case summary(String, text: String)
        case output(String)
        case error(String)
    }

    public struct Line: Sendable, Equatable {
        public enum Tone: String, Sendable { case user, machine, error, tag }
        /// Whose or what the text is, such as "you›" or "refs›".
        public var label: String
        public var text: String
        public var tone: Tone
    }

    public struct Tool: Sendable, Equatable {
        public var name: String
        /// Its main input, on one line.
        public var summary: String
        public var input: JSONValue
        public var result: Result?
        /// The files that this call gives the user.
        public var files: [String]?
    }

    public struct Result: Sendable, Equatable {
        public var text: String
        public var isError: Bool
        /// Set when the text is cut.
        public var truncated: Truncation?
    }

    public struct Todo: Sendable, Equatable {
        public enum Status: String, Sendable { case pending, inProgress = "in_progress", completed }
        public var items: [(text: String, status: Status)]

        public static func == (a: Todo, b: Todo) -> Bool {
            a.items.elementsEqual(b.items) { $0.text == $1.text && $0.status == $1.status }
        }

        fileprivate init?(_ progress: JSONValue?) {
            guard let todos = progress?["todos"]?.arrayValue else { return nil }
            items = todos.compactMap { todo in
                guard let text = todo["content"]?.stringValue else { return nil }
                return (text, todo["status"]?.stringValue.flatMap(Status.init) ?? .pending)
            }
        }
    }

    public private(set) var rows: [Row] = []
    /// The newest list of what the agent is working through.
    public private(set) var todo: Todo?
    public private(set) var firstId: Int64?
    public private(set) var lastId: Int64?

    private var said: Set<String> = []
    /// Where the row of a tool's call is, by its run and its id.
    private var tools: [String: Int] = [:]

    public init(_ events: some Sequence<TaskEvent> = []) {
        for event in events { add(event) }
    }

    /// Adds the next event. One that was there already changes nothing but a call that the agent has rewritten.
    public mutating func add(_ item: TaskEvent) {
        let event = item.event
        // What a subagent did has its own list, and an event without an id is not part of the history.
        guard let id = event.id, event.subagentId == nil else { return }
        let isNew = id > lastId ?? -1
        guard isNew || event.stream == "tool_use" else { return }
        if isNew {
            firstId = firstId ?? id
            lastId = id
        }
        let kind = item.parsed?["kind"]?.stringValue
        guard kind != "hidden" else { return }

        func show(_ content: Content, part: Int = 0) {
            rows.append(Row(id: Row.ID(event: id, part: part), at: Date(timeIntervalSince1970: Double(event.ts) / 1000), content: content))
        }

        switch event.stream {
        case "user":
            if kind == "news" { return show(.news(item.parsed?["headlines"]?.arrayValue?.compactMap(\.stringValue) ?? [])) }
            if let same = item.parsed?["same"]?.stringValue, !said.insert("\(event.runId)|\(same)").inserted { return }
            show(.user(Self.lines(item) ?? [Line(label: "you›", text: event.data, tone: .user)]))
        case "assistant":
            guard kind == "handoff", let parts = item.parsed?["parts"]?.arrayValue else { return show(.agent(Self.words(event.data))) }
            for (index, part) in parts.enumerated() {
                if let handoff = part["handoff"].flatMap({ try? Handoff(json: $0) }) {
                    show(.handoff(handoff), part: index)
                } else if let text = part["text"]?.stringValue {
                    show(.agent(text), part: index)
                }
            }
        case "thinking": show(.thinking(event.data))
        case "tool_use":
            if kind == "todo" {
                todo = Todo(item.parsed?["progress"]) ?? todo
                return
            }
            guard let call = try? JSONValue(content: event.data), let name = call["name"]?.stringValue else {
                if isNew { show(.output(event.data)) }
                return
            }
            var tool = Tool(name: name, summary: Self.summary(of: call["input"] ?? .null), input: call["input"] ?? .null)
            if kind == "sent-files-request" { tool.files = item.parsed?["request"]?["files"]?.arrayValue?.compactMap(\.stringValue) }
            let key = call["id"]?.stringValue.map { "\(event.runId)|\($0)" }
            if let key, let index = tools[key], case .tool(let old) = rows[index].content {
                tool.result = old.result
                rows[index].content = .tool(tool)
            } else if isNew {
                if let key { tools[key] = rows.count }
                show(.tool(tool))
            }
        case "tool_result":
            guard let json = try? JSONValue(content: event.data) else { return }
            let result = Result(text: Self.text(of: json["content"]), isError: json["isError"]?.boolValue ?? false, truncated: item.truncated)
            if let call = json["toolUseId"]?.stringValue, let index = tools["\(event.runId)|\(call)"], case .tool(var tool) = rows[index].content {
                tool.result = result
                rows[index].content = .tool(tool)
            } else if !result.text.isEmpty {
                // Its call is on an older page, or was one that is not shown.
                show(result.isError ? .error(result.text) : .output(result.text))
            }
        case "status":
            show(.notice(item.parsed?["text"]?.stringValue ?? event.data, task: item.parsed?["taskId"]?.stringValue))
        case "compaction_summary":
            show(.summary(item.parsed?["line"]?.stringValue ?? "The conversation was summarized", text: event.data))
        case "stderr": show(.error(event.data))
        case "stdout": show(.output(event.data))
        default: break
        }
    }

    private static func lines(_ item: TaskEvent) -> [Line]? {
        item.parsed?["lines"]?.arrayValue?.compactMap { line in
            guard let label = line["label"]?.stringValue, let text = line["text"]?.stringValue else { return nil }
            return Line(label: label, text: text, tone: line["tone"]?.stringValue.flatMap(Line.Tone.init) ?? .tag)
        }
    }

    /// An agent's message is plain text, or `{text}`.
    private static func words(_ data: String) -> String {
        guard data.utf8.first == UInt8(ascii: "{"), let text = (try? JSONValue(content: data))?["text"]?.stringValue else { return data }
        return text
    }

    /// The text of a tool's result as it is saved.
    static func output(of data: String) -> String { (try? JSONValue(content: data)).map { text(of: $0["content"]) } ?? data }

    private static func text(of content: JSONValue?) -> String {
        if let text = content?.stringValue { return text }
        return content?.arrayValue?.compactMap { $0["text"]?.stringValue }.joined(separator: "\n") ?? ""
    }

    private static let mainInputs = ["command", "file_path", "path", "notebook_path", "pattern", "query", "url", "skill", "description", "prompt"]

    private static func summary(of input: JSONValue) -> String {
        let main = mainInputs.lazy.compactMap { input[$0]?.stringValue }.first ?? input.stringValue
        let text: String =
            if let main { main } else if let entries = input.objectValue?.entries, entries.isEmpty { "" } else {
                (try? input.canonicalBytes()).map { String(decoding: $0.prefix(400), as: UTF8.self) } ?? ""
            }
        let line = text.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
        return line.count > 120 ? line.prefix(120) + "…" : line
    }
}
