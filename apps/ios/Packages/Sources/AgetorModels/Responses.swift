import AgetorCrypto

extension Lenient {
    /// The items of a list that this app can read. One that it cannot (a newer Mac may have changed it) is left out, so that a single
    /// task never empties the board.
    static func readable<T>(_ value: JSONValue, _ read: (JSONValue) throws -> T) throws -> [T] {
        guard let items = value.arrayValue else { throw ParseError("expected an array") }
        return items.compactMap { try? read($0) }
    }
}

/// The body of a refusal: `{error, code, …}`.
public struct APIError: Error, Sendable, Equatable {
    public var status: Int
    /// What the app acts on ("unlock", "level", "gone"); empty when the handler gave none.
    public var code: String
    public var message: String

    public init(status: Int, code: String, message: String) {
        self.status = status
        self.code = code
        self.message = message
    }

    public init(status: Int, body: JSONValue?) {
        self.status = status
        code = body?["code"]?.stringValue ?? ""
        message = body?["error"]?.stringValue ?? ""
    }
}

/// `GET /tasks?delta=1`: the tasks that changed since a cursor, or all of them.
public struct TaskDelta: Sendable, Equatable {
    public var cursor: String
    /// Whether `tasks` is the whole list. What the app holds is replaced then.
    public var snapshot: Bool
    public var tasks: [BoardTask]
    public var removedIds: [String]
    /// Counts that change without the task itself changing.
    public var decorations: [String: Decoration]
    /// How many changed tasks this version of the app could not read. What it holds of them is old, so it asks for all of them again.
    public var unreadable: Int

    /// A field that is nil is left as it is.
    public struct Decoration: Sendable, Equatable {
        public var pendingInteractions: Int64?
        public var runningSubagents: Int64?
        /// `.some(nil)` when the task is not stalled any more.
        public var stalledSince: Int64??

        public init(pendingInteractions: Int64? = nil, runningSubagents: Int64? = nil, stalledSince: Int64?? = nil) {
            self.pendingInteractions = pendingInteractions
            self.runningSubagents = runningSubagents
            self.stalledSince = stalledSince
        }

        init(json: JSONValue) throws {
            let values = try TaskDecorations(json: json)
            pendingInteractions = values.pendingInteractions
            runningSubagents = values.runningSubagents
            stalledSince = json["stalledSince"].map { _ in values.stalledSince }
        }
    }

    public init(cursor: String, snapshot: Bool, tasks: [BoardTask], removedIds: [String] = [], decorations: [String: Decoration] = [:], unreadable: Int = 0) {
        self.cursor = cursor
        self.snapshot = snapshot
        self.tasks = tasks
        self.removedIds = removedIds
        self.decorations = decorations
        self.unreadable = unreadable
    }

    public init(json: JSONValue) throws {
        let object = try LenientObject(json, "TaskDelta")
        cursor = try object.required("cursor") { try Lenient.string($0) }
        snapshot = try object.required("snapshot") { try Lenient.bool($0) }
        var total = 0
        tasks = try object.required("tasks") {
            total = $0.arrayValue?.count ?? 0
            return try Lenient.readable($0) { try BoardTask(json: $0) }
        }
        unreadable = total - tasks.count
        removedIds = try object.required("removedIds") { try Lenient.array($0) { try Lenient.string($0) } }
        decorations = try object.required("decorations") { try Lenient.map($0) { try Decoration(json: $0) } }
    }

    /// The task list after this delta, by the rules of `src/shared/task-delta.ts`.
    public func applied(to tasks: [String: BoardTask]) -> [String: BoardTask] {
        var out = snapshot ? [:] : tasks
        for task in self.tasks { out[task.id] = task }
        for id in removedIds { out[id] = nil }
        for (id, decoration) in decorations {
            guard var task = out[id] else { continue }
            if let count = decoration.pendingInteractions { task.pendingInteractionCount = count }
            if let count = decoration.runningSubagents { task.runningSubagents = count }
            if let since = decoration.stalledSince { task.stalledSince = since }
            out[id] = task
        }
        return out
    }
}

/// `GET /tasks/:id/pipeline`: the pipeline's own task and its hidden ones, which are its steps and their helpers.
public struct PipelineTasks: Sendable, Equatable {
    public var task: BoardTask
    public var steps: [BoardTask]

    public init(task: BoardTask, steps: [BoardTask]) {
        self.task = task
        self.steps = steps
    }

    public init(json: JSONValue) throws {
        let object = try LenientObject(json, "PipelineTasks")
        task = try object.required("task") { try BoardTask(json: $0) }
        steps = try object.required("steps") { try Lenient.readable($0) { try BoardTask(json: $0) } }
    }
}

/// Something an agent waits for the user on.
public enum InteractionCard: Sendable, Equatable, Identifiable {
    case prompt(PromptCard)
    case permission(PermissionCard)
    case question(QuestionCard)

    public init(json: JSONValue) throws {
        switch json["kind"]?.stringValue {
        case "tmux_prompt": self = .prompt(try PromptCard(json: json))
        case "fx_permission": self = .permission(try PermissionCard(json: json))
        case "ask_questions": self = .question(try QuestionCard(json: json))
        default: throw ParseError("InteractionCard: unknown kind")
        }
    }

    public var id: String {
        switch self {
        case .prompt(let card): card.id
        case .permission(let card): card.id
        case .question(let card): card.id
        }
    }

    public var taskId: String {
        switch self {
        case .prompt(let card): card.taskId
        case .permission(let card): card.taskId
        case .question(let card): card.taskId
        }
    }

    public var createdAt: Int64 {
        switch self {
        case .prompt(let card): card.createdAt
        case .permission(let card): card.createdAt
        case .question(let card): card.createdAt
        }
    }

    /// `GET /tasks/:id/interactions/pending`
    public static func list(json: JSONValue) throws -> [InteractionCard] { try Lenient.readable(json) { try InteractionCard(json: $0) } }
}

/// `GET /interactions/pending`: every card and every pipeline review that waits for the user.
public struct PendingInbox: Sendable, Equatable {
    public struct Card: Sendable, Equatable, Identifiable {
        public var card: InteractionCard
        /// The task on the board: the pipeline, when the card is from one of its hidden steps.
        public var parentTaskId: String
        public var id: String { card.id }

        public init(card: InteractionCard, parentTaskId: String) {
            self.card = card
            self.parentTaskId = parentTaskId
        }
    }

    public var cards: [Card]
    public var gates: [PipelineGate]
    /// How many cards this version of the app could not read: they are answered on the Mac.
    public var unreadable: Int

    public init(cards: [Card], gates: [PipelineGate], unreadable: Int = 0) {
        self.cards = cards
        self.gates = gates
        self.unreadable = unreadable
    }

    public init(json: JSONValue) throws {
        let object = try LenientObject(json, "PendingInbox")
        var total = 0
        cards = try object.required("cards") { value in
            total = value.arrayValue?.count ?? 0
            return try Lenient.readable(value) { json in
                let card = try InteractionCard(json: json)
                return Card(card: card, parentTaskId: json["parentTaskId"]?.stringValue ?? card.taskId)
            }
        }
        unreadable = total - cards.count
        gates = try object.required("gates") { try Lenient.readable($0) { try PipelineGate(json: $0) } }
    }
}

extension TaskRun {
    /// `GET /tasks/:id/runs`, newest first.
    public static func list(json: JSONValue) throws -> [TaskRun] { try Lenient.readable(json) { try TaskRun(json: $0) } }
}

extension Subagent {
    /// `GET /tasks/:id/subagents`
    public static func list(json: JSONValue) throws -> [Subagent] { try Lenient.readable(json) { try Subagent(json: $0) } }
}

extension Project {
    /// `GET /crews`
    public static func list(json: JSONValue) throws -> [Project] { try Lenient.readable(json) { try Project(json: $0) } }
}

/// What the Mac says as it happens. The app only learns from it what to read again.
public enum GlobalEvent: Sendable, Equatable {
    case tasksChanged(cursor: String?)
    /// The parent is the pipeline, when the task is one of its hidden steps.
    case task(id: String, parentId: String?, kind: String)
    case interaction(taskId: String, parentId: String?, id: String, pending: Bool)
    case project(id: String)
    /// A kind this version of the app does not know.
    case other(String)

    public init(json: JSONValue) throws {
        let object = try LenientObject(json, "GlobalEvent")
        let kind = try object.required("kind") { try Lenient.string($0) }
        func text(_ key: String) throws -> String { try object.required(key) { try Lenient.string($0) } }
        let parent = try object.optional("pipelineParentId") { try Lenient.string($0) }
        switch kind {
        case "tasks-changed": self = .tasksChanged(cursor: try object.optional("cursor") { try Lenient.string($0) })
        case "crew": self = .project(id: try text("crewId"))
        case "interaction":
            self = .interaction(taskId: try text("taskId"), parentId: parent, id: try text("interactionId"), pending: try text("state") == "pending")
        case "column", "run-status", "pipeline", "files-sent", "send-failed", "harness-swap", "fx-auto-resume":
            self = .task(id: try text("taskId"), parentId: parent, kind: kind)
        default: self = .other(kind)
        }
    }
}

/// Lists of what a Mac has set up. One item that can't be read is left out of them.
extension KnownFolder {
    /// `GET /projects`
    public static func list(json: JSONValue) throws -> [KnownFolder] { try Lenient.readable(json) { try KnownFolder(json: $0) } }
}

extension SavedPipeline {
    /// `GET /pipelines`
    public static func list(json: JSONValue) throws -> [SavedPipeline] { try Lenient.readable(json) { try SavedPipeline(json: $0) } }
}

extension SavedAgent {
    /// `GET /agent-profiles`
    public static func list(json: JSONValue) throws -> [SavedAgent] { try Lenient.readable(json) { try SavedAgent(json: $0) } }
}
