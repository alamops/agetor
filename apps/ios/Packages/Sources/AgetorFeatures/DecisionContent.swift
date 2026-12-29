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
        /// A text from outside: what it is, where it is, who wrote it, and the tasks that start with it.
        case outside(label: String, url: String?, authors: [String], project: String, starts: [String])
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
            /// Who does it, whether it is one of the first, whom it may give work to, and what comes after it.
            public let facts: [Fact]
            public let instructions: String
        }

        /// One who works on it, as it would be launched.
        public struct Agent: Sendable, Equatable {
            /// Nil when it is only an account with a model.
            public let name: String?
            public let facts: [Fact]
            public let runsWithoutAsking: Bool
            public let instructions: String
        }

        public let title: String
        public let prompt: String
        public let why: String?
        public let held: String
        /// The project, the folders and the like, by name.
        public let facts: [Fact]
        public let steps: [Step]
        public let agents: [Agent]

        fileprivate init(_ json: JSONValue) throws {
            func text(_ value: JSONValue, _ field: String) throws -> String {
                guard let text = value[field]?.stringValue else { throw ParseError("DecisionContent.\(field): expected a string") }
                return text.visible
            }
            func list(_ value: JSONValue, _ field: String) throws -> [JSONValue] {
                guard let list = value[field]?.arrayValue else { throw ParseError("DecisionContent.\(field): expected an array") }
                return list
            }
            func fact(_ name: String, _ value: String?) -> [Fact] { value.map { $0.isEmpty ? [] : [Fact(name: name, value: $0)] } ?? [] }

            (title, prompt, why, held) = (try text(json, "title"), try text(json, "prompt"), json["why"]?.stringValue?.visible, try text(json, "held"))
            agents = try list(json, "agents").map { agent in
                Agent(
                    name: agent["name"]?.stringValue?.visible,
                    facts: fact("Account", try text(agent, "harness")) + fact("Model", agent["model"]?.stringValue?.visible) + fact("Effort", agent["effort"]?.stringValue?.visible)
                        + (agent["speed"] == "off" ? [] : fact("Speed", agent["speed"]?.stringValue?.visible)) + (agent["maxMode"] == true ? fact("Max mode", "on") : [])
                        + fact("Mode", agent["mode"]?.stringValue?.visible) + fact("Skills", try list(agent, "skills").compactMap(\.stringValue?.visible).joined(separator: ", "))
                        + (agent["browser"] == false ? fact("Browser", "off") : []),
                    // What isn't said counts as one that doesn't ask.
                    runsWithoutAsking: agent["runsWithoutAsking"] != false, instructions: try text(agent, "instructions"))
            }
            let names = agents.map { $0.name ?? "An account" }
            func who(_ place: JSONValue?) -> String { place?.intValue.flatMap { names.indices.contains(Int($0)) ? names[Int($0)] : nil } ?? "An Agent that is gone" }
            steps = try list(json, "steps").map { step in
                let next = try list(step, "next").map { way in
                    let label = way["label"]?.stringValue?.visible ?? ""
                    return try text(way, "step") + (label.isEmpty ? "" : " (\(label))")
                }
                return Step(
                    name: try text(step, "name"),
                    facts: fact("Done by", step["review"] == true ? "You, as a review" : who(step["agent"])) + (step["first"] == true ? fact("Starts", "first") : [])
                        + (step["waitsForAll"] == true ? fact("Waits", "for all the steps before it") : [])
                        + fact("Helpers", try list(step, "helpers").map { who($0) }.joined(separator: ", "))
                        + fact("Helpers at once", step["helperCap"]?.intValue.map { "\($0) at most" })
                        + (step["browser"] == false ? fact("Browser", "off") : [])
                        + fact("Then", next.isEmpty ? "it ends" : next.joined(separator: step["startsAll"] == true ? " and " : " or ")), instructions: try text(step, "instructions"))
            }
            facts =
                fact("Project", json["project"]?.stringValue?.visible) + fact("Issue", json["issue"]?.stringValue?.visible)
                + (try list(json, "folders").flatMap { fact("Folder", try text($0, "path") + ($0["from"]?.stringValue.map { ", from \($0.visible)" } ?? "")) })
                + fact("Works", json["ownCopy"] == true ? "on a branch and a copy of its own" : "in the folder itself")
                + (try list(json, "references").flatMap { fact("With", $0.stringValue?.visible ?? "?") })
                + fact("Steps", json["maxSteps"]?.intValue.map { "\($0) at most" })
        }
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
                .start(try Start(json))
            case "crew-outside":
                .outside(
                    label: (try field("outside")["label"]?.stringValue ?? "?").visible, url: try field("outside")["url"]?.stringValue?.visible,
                    authors: (try field("outside")["authors"]?.arrayValue ?? []).map { ($0["name"]?.stringValue ?? "?").visible }, project: try text("project").visible,
                    starts: try list("starts").map { ($0.stringValue ?? "?").visible })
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
