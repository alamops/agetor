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
        /// Anything else, field by field.
        case facts(String)
    }

    /// What one step hands to the review.
    public struct Work: Sendable, Equatable {
        public let step: String
        public let handoff: Handoff?
        public let comment: String?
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
