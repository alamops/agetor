import AgetorCrypto
import AgetorModels

/// What the Mac wants shown before a decision, read from the very bytes that the signature covers.
public struct DecisionContent: Sendable, Equatable {
    public enum Body: Sendable, Equatable {
        /// Markdown, to show with `MarkdownText(approving:)`.
        case plan(name: String?, text: String)
        case prompt(question: String, choices: [String])
        case permission(title: String?, details: String, options: [String])
        case gate([Work], next: [String])
        /// A task to run.
        case start(Start)
        /// A text from outside: what it is, where it is, and who wrote it.
        case outside(label: String, url: String?, authors: [String], project: String)
        /// Anything else, field by field.
        case facts(String)
    }

    /// What one step hands to the review.
    public struct Work: Sendable, Equatable {
        public let step: String
        public let handoff: Handoff?
        public let comment: String?
    }

    /// All that decides what runs.
    public struct Start: Sendable, Equatable {
        public struct Step: Sendable, Equatable {
            public let name: String
            /// Nil for a review by the user.
            public let agent: String?
            public let instructions: String
        }

        public let title: String
        public let prompt: String
        public let why: String?
        public let held: String
        /// The project, the account and the like, by name.
        public let facts: [Fact]
        public let steps: [Step]
    }

    public struct Fact: Sendable, Equatable {
        public let name: String
        public let value: String
    }

    /// It names its project, account and mode itself.
    public var isWhole: Bool {
        switch body {
        case .start, .outside: true
        default: false
        }
    }

    public let bytes: Bytes
    /// Whether the task asks before it acts, as the Mac names it.
    public let mode: String?
    public let body: Body

    public init(_ bytes: Bytes) throws {
        self.bytes = bytes
        let json = try JSONValue(content: String(decoding: bytes, as: UTF8.self))
        mode = json["mode"]?.stringValue
        func field(_ name: String) throws -> JSONValue {
            guard let value = json[name] else { throw ParseError("DecisionContent: missing field \(name)") }
            return value
        }
        func text(_ name: String) throws -> String {
            guard let value = try field(name).stringValue else { throw ParseError("DecisionContent.\(name): expected a string") }
            return value
        }
        func list(_ name: String) throws -> [JSONValue] {
            guard let value = try field(name).arrayValue else { throw ParseError("DecisionContent.\(name): expected an array") }
            return value
        }
        body =
            switch json["kind"]?.stringValue {
            case "plan": .plan(name: json["name"]?.stringValue?.oneLine, text: try text("markdown"))
            case "plan-edit": .plan(name: json["name"]?.stringValue?.oneLine, text: try text("body"))
            case "claude-plan": .plan(name: nil, text: try text("plan"))
            case "tmux-card": .prompt(question: try text("question").visible, choices: try list("choices").map { ($0["label"]?.stringValue ?? "?").visible })
            case "fx-permission":
                .permission(
                    title: try field("toolCall")["title"]?.stringValue?.visible, details: try field("toolCall").without("title").readable,
                    options: try list("options").map { ($0["name"]?.stringValue ?? $0["optionId"]?.stringValue ?? "?").visible })
            case "gate":
                .gate(
                    try list("handoffs").map { arrival in
                        // A handoff that can't be read must not look like one that isn't there.
                        let handoff = try arrival["handoff"].flatMap { $0.isNull ? nil : try Handoff(json: $0) }
                        return Work(
                            step: (arrival["fromStepId"]?.stringValue ?? "?").oneLine, handoff: handoff?.visible,
                            comment: arrival["comment"]?.stringValue?.visible)
                    }, next: try list("nextStepIds").compactMap(\.stringValue?.oneLine))
            case "task-start":
                .start(
                    Start(
                        title: try text("title").oneLine, prompt: try text("prompt").visible, why: json["why"]?.stringValue?.visible, held: try text("held").visible,
                        facts: [("Project", "project"), ("Agent", "harness"), ("Model", "model"), ("Effort", "effort")].compactMap { name, field in
                            json[field]?.stringValue.map { Fact(name: name, value: $0.oneLine) }
                        } + (try list("folders").map { Fact(name: "Folder", value: ($0.stringValue ?? "?").visible) })
                            + [Fact(name: "Works", value: json["ownCopy"]?.boolValue == true ? "on a branch and a copy of its own" : "in the folder itself")],
                        steps: try list("steps").map {
                            Start.Step(name: ($0["name"]?.stringValue ?? "?").oneLine, agent: $0["agent"]?.stringValue?.oneLine, instructions: $0["instructions"]?.stringValue?.visible ?? "")
                        }))
            case "crew-outside":
                .outside(
                    label: (try field("outside")["label"]?.stringValue ?? "?").visible, url: try field("outside")["url"]?.stringValue?.visible,
                    authors: (try field("outside")["authors"]?.arrayValue ?? []).map { ($0["name"]?.stringValue ?? "?").oneLine }, project: try text("project").oneLine)
            default: .facts(json.without("kind").without("mode").without("taskId").readable)
            }
    }
}

extension Handoff {
    /// All of its text with nothing hidden in it.
    public var visible: Handoff {
        Handoff(
            purpose: purpose.visible, summary: summary.visible, reason: reason.visible, next: next?.visible, artifacts: artifacts.map(\.visible),
            openQuestions: openQuestions.map(\.visible), status: status)
    }
}

extension JSONValue {
    fileprivate func without(_ field: String) -> JSONValue {
        guard var object = objectValue else { return self }
        object[field] = nil
        return .object(object)
    }
}
