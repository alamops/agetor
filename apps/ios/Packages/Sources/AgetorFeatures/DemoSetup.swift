import AgetorCrypto
import AgetorModels
import AgetorSession
import Foundation

/// What is set up on the demo's Mac: projects, pipelines, Agents and accounts. What the user changes there is kept until they leave it.
struct DemoSetup {
    var projects: [JSONObject]
    private var pipelines: [JSONObject]
    private var agents: [JSONObject]
    var harnesses: [JSONObject]
    private var defaultHarness: JSONValue = "claude-code"
    private var startsWithLead = true
    private var folders = ["/Users/demo/shop", "/Users/demo/blog"]
    private var count: Int64 = 1

    static let routes: [RemoteRoute] = [
        "POST /tasks", "PATCH /tasks/:id", "PATCH /tasks/:id/plans/:planId", "DELETE /tasks/:id", "POST /tasks/:id/start", "POST /tasks/:id/archive", "POST /tasks/:id/unarchive", "PUT /tasks/:id/project",
        "POST /tasks/:id/unqueue", "POST /tasks/:id/pipeline/retry", "POST /tasks/:id/pipeline/advance", "POST /tasks/:id/pipeline/restart", "POST /crews", "PATCH /crews/:id",
        "DELETE /crews/:id", "GET /crews/:id", "POST /crews/:id/lead", "POST /crews/:id/trust", "POST /projects", "GET /projects/browse", "GET /projects/branches",
        "GET /launch-options", "POST /pipelines", "PATCH /pipelines/:id", "DELETE /pipelines/:id", "POST /agent-profiles", "PATCH /agent-profiles/:id",
        "DELETE /agent-profiles/:id", "PATCH /harnesses/:id", "PUT /preferences/:key",
    ].map { route in
        let parts = route.split(separator: " ")
        return RemoteRoute(method: HTTPMethod(rawValue: String(parts[0])) ?? .get, route: String(parts[1]), level: .configure, stepUp: .none, rate: .normal)
    }

    // MARK: Reading

    /// The answer to a question about it, or nil when the question is about something else.
    func read(_ request: Request, _ parts: [String]) throws -> JSONValue? {
        switch parts.first {
        case "crews" where parts.count == 1:
            return .array(
                projects.map { project in
                    [
                        "id": project["id"]!, "name": project["name"]!, "folders": .array((project["folders"]?.arrayValue ?? []).compactMap { $0["path"] }),
                        "leadOff": project["leadOff"]!, "pausedAt": nil, "autonomy": project["autonomy"]!, "updatedAt": project["updatedAt"]!,
                        "archivedAt": project["archivedAt"] ?? .null, "actions": project["actions"] ?? [],
                        "outside": JSONValue(Int64(project["outside"]?.arrayValue?.count ?? 0)),
                    ]
                })
        case "crews": return .object(try item(parts[1], of: projects))
        case "pipelines": return parts.count == 1 ? .array(pipelines.map { .object($0) }) : .object(try item(parts[1], of: pipelines))
        case "agent-profiles": return parts.count == 1 ? .array(agents.map { .object($0) }) : .object(try item(parts[1], of: agents))
        case "launch-options":
            return ["harnesses": .array(harnesses.map { .object($0) }), "defaultHarness": defaultHarness, "newProjectsHaveLead": .bool(startsWithLead)]
        case "projects" where parts.count == 1:
            return .array(folders.map { ["id": .string($0), "path": .string($0), "name": .string(String($0.split(separator: "/").last ?? "")), "lastUsedAt": 1] })
        case "projects" where parts[1] == "branches": return ["main", "develop"]
        case "projects":
            let path = request.query?.split(separator: "=").last.flatMap { String($0).removingPercentEncoding } ?? "/Users/demo"
            let inside: [String: [String]] = ["/Users/demo": ["Documents", "blog", "newsletter", "shop"], "/Users": ["demo"], "/": ["Users"]]
            let parent = path.split(separator: "/").dropLast().joined(separator: "/")
            return [
                "path": .string(path), "parent": path == "/" ? .null : .string("/\(parent)"), "isRepository": .bool(["shop", "blog", "newsletter"].contains { path.hasSuffix("/\($0)") }),
                "folders": .array((inside[path] ?? []).map { .string($0) }), "more": false,
            ]
        default: return nil
        }
    }

    private func item(_ id: String, of items: [JSONObject]) throws -> JSONObject {
        guard let item = items.first(where: { $0["id"] == .string(id) }) else { throw APIError(status: 404, code: "", message: "not found") }
        return item
    }

    // MARK: Changing

    /// The answer to a change of it, or nil when the change is of something else.
    mutating func change(_ request: Request, _ parts: [String]) -> JSONValue? {
        let body = request.body?.objectValue ?? [:]
        count += 1
        switch parts.first {
        case "crews" where parts.count == 1:
            var project = Self.project("project-\(count)", "", folders: [])
            Self.merge(body, into: &project)
            projects.append(project)
            return .object(project)
        case "crews" where parts.count == 2: return change(&projects, parts[1], request, body)
        case "crews" where parts.dropFirst(2).first == "notes":
            guard let index = projects.firstIndex(where: { $0["id"] == .string(parts[1]) }) else { return ["ok": false] }
            var notes = (projects[index]["notes"]?.arrayValue ?? []).filter { $0["id"] != .string(parts[3]) }
            if let text = body["text"] { notes.append(["id": .string(parts[3]), "text": text, "byLead": false, "updatedAt": JSONValue(count)]) }
            projects[index]["notes"] = .array(notes)
            return ["ok": true]
        case "pipelines", "agent-profiles":
            let isPipeline = parts[0] == "pipelines"
            guard parts.count == 1 else { return isPipeline ? change(&pipelines, parts[1], request, body) : change(&agents, parts[1], request, body) }
            var new: JSONObject = ["id": .string("made-\(count)"), "createdAt": 1, "updatedAt": JSONValue(count)]
            Self.merge(body, into: &new)
            if isPipeline { pipelines.append(new) } else { agents.append(new) }
            return .object(new)
        case "harnesses": return change(&harnesses, parts[1], request, body)
        case "preferences":
            if parts[1] == "defaultHarness" { defaultHarness = body["value"] ?? .null } else { startsWithLead = body["value"] == "on" }
            return ["ok": true]
        case "projects":
            if let path = body["path"]?.stringValue, !folders.contains(path) { folders.append(path) }
            return ["ok": true]
        default: return nil
        }
    }

    private func change(_ items: inout [JSONObject], _ id: String, _ request: Request, _ body: JSONObject) -> JSONValue {
        guard let index = items.firstIndex(where: { $0["id"] == .string(id) }) else { return ["ok": false] }
        if request.method == .delete {
            items.remove(at: index)
            return ["ok": true]
        }
        Self.merge(body, into: &items[index])
        items[index]["updatedAt"] = JSONValue(count)
        return .object(items[index])
    }

    private static func merge(_ body: JSONObject, into item: inout JSONObject) {
        for field in body.entries {
            switch field.key {
            case "archived": item["archivedAt"] = field.value == true ? 1 : nil
            // A change names the level of each, and the settings show each with its words.
            case "git":
                item["git"] = .array(
                    (item["git"]?.arrayValue ?? []).map { value in
                        guard var grant = value.objectValue, let id = grant["id"]?.stringValue else { return value }
                        grant["level"] = field.value[id] ?? grant["level"]
                        return .object(grant)
                    })
            default: item[field.key] = field.value
            }
        }
    }

    /// Names who does a task as the Mac would. A row that only has the names gets their ids.
    func choose(in row: inout JSONObject) {
        guard (row["pipelineId"] ?? .null).isNull, var facts = row["phone"]?.objectValue, let harness = harnesses.first(where: { $0["id"] == row["agent"] }) else { return }
        func entry(_ list: JSONValue?, _ key: String, _ value: JSONValue?) -> JSONValue? { list?.arrayValue?.first { $0[key] == value } }
        let isNew = facts["kind"] != harness["kind"]
        if isNew { for field in ["model", "effort", "mode"] where entry(harness[field + "s"], "id", row[field]) == nil { row[field] = nil } }
        let model = entry(harness["models"], "id", row["model"]) ?? (isNew ? nil : entry(harness["models"], "label", facts["model"])) ?? harness["models"]?.arrayValue?.first
        let mode = entry(harness["modes"], "id", row["mode"]) ?? (isNew ? nil : entry(harness["modes"], "label", facts["mode"])) ?? harness["modes"]?.arrayValue?.first
        let effort = entry(model?["efforts"], "id", row["effort"]) ?? entry(model?["efforts"], "id", model?["defaultEffort"])
        (row["model"], row["mode"], row["effort"]) = (model?["id"] ?? .null, mode?["id"] ?? .null, effort?["id"] ?? .null)
        (facts["kind"], facts["harness"]) = (harness["kind"] ?? .null, harness["label"] ?? .null)
        (facts["model"], facts["mode"], facts["effort"]) = (model?["label"] ?? .null, mode?["label"] ?? .null, effort?["label"] ?? .null)
        facts["runsWithoutAsking"] = mode?["runsWithoutAsking"] ?? false
        row["phone"] = .object(facts)
    }

    // MARK: What is there at the start

    init() {
        func choice(_ id: String, _ label: String, _ hint: JSONValue = nil) -> JSONValue { ["id": .string(id), "label": .string(label), "hint": hint] }
        let efforts: JSONValue = [choice("low", "Low"), choice("medium", "Medium"), choice("high", "High")]
        func model(_ id: String, _ label: String, efforts: JSONValue = efforts, fast: Bool = false) -> JSONValue {
            [
                "id": .string(id), "label": .string(label), "hint": nil, "efforts": efforts, "defaultEffort": efforts == [] ? nil : "high",
                "speeds": fast ? [choice("off", "Standard"), choice("fast", "Fast")] : [],
            ]
        }
        func harness(_ kind: String, _ label: String, account: JSONValue, installed: Bool = true, enabled: Bool = true, _ models: [JSONValue]) -> JSONObject {
            [
                "id": .string(kind), "kind": .string(kind), "label": .string(label), "builtIn": true, "enabled": .bool(enabled), "installed": .bool(installed),
                "loggedIn": installed ? true : nil, "version": installed ? "2.1" : nil, "problem": nil, "account": account, "stack": nil, "profileMcpServers": nil,
                "modes": [
                    ["id": "auto", "label": "Auto", "hint": "Works without asking first.", "runsWithoutAsking": true],
                    ["id": "ask", "label": "Ask", "hint": "Asks before it changes something.", "runsWithoutAsking": false],
                    ["id": "plan", "label": "Plan only", "hint": "Reads, and writes a plan.", "runsWithoutAsking": false],
                ],
                "defaultMode": "auto", "models": .array(models), "defaultModel": models.first?["id"] ?? "",
            ]
        }
        harnesses = [
            harness("claude-code", "Claude Code", account: "demo@example.com", [model("opus", "Opus 5.6", fast: true), model("fable", "Fable 5.2"), model("sonnet", "Sonnet 5.6"), model("haiku", "Haiku 5.5", efforts: [])]),
            harness("codex", "Codex", account: nil, [model("gpt-6", "GPT-6", fast: true)]), harness("cursor", "Cursor", account: nil, [model("auto", "Auto", efforts: [])]),
            harness("gemini", "Gemini", account: nil, installed: false, enabled: false, [model("gemini", "Gemini")]),
        ]
        func agent(_ id: String, _ name: String, _ harness: String, _ model: String, purpose: JSONValue, _ instructions: String) -> JSONObject {
            [
                "id": .string(id), "name": .string(name), "harness": .string(harness), "model": .string(model), "effort": "high", "mode": "auto", "speed": "off",
                "instructions": .string(instructions), "purpose": purpose, "browserOff": false, "skills": [], "taskCount": 3, "updatedAt": 1,
            ]
        }
        agents = [
            agent("a", "Builder", "claude-code", "opus", purpose: "Writes the code", "Make small changes, and run the tests before you finish."),
            agent("b", "Tester", "codex", "gpt-6", purpose: "Tests what others built", "Try to break it. Write a test for what you find."),
        ]
        func step(_ id: String, _ profile: JSONValue, at x: Double, _ y: Double = 0, _ instructions: String = "", starts: JSONValue = "choose") -> JSONValue {
            [
                "id": .string(id), "name": .string(id), "type": profile == .null ? "human" : "agent", "agentProfileId": profile, "instructions": .string(instructions),
                "position": ["x": .number(x), "y": .number(y)], "subagents": ["profileIds": [], "cap": nil], "transition": starts, "join": "any",
            ]
        }
        func way(_ from: String, _ to: String, _ label: String = "") -> JSONValue {
            ["id": .string("\(from)-\(to)"), "from": .string(from), "to": .string(to), "label": .string(label)]
        }
        pipelines = [
            [
                "id": "ship", "name": "Build, test, release", "description": "", "purpose": "For features and larger fixes", "maxSteps": 25, "taskCount": 1, "updatedAt": 1,
                "graph": [
                    "startStepId": "Build",
                    "steps": [
                        step("Build", "a", at: 0, 0, "Build what the task asks for."), step("Test", "b", at: 320, 0, "Test it on a phone and on a computer."), step("Review", nil, at: 640, starts: "choose-some"),
                        step("Release", "a", at: 960, 0, "Release it."), step("Announce", "b", at: 960, 200, "Write what is new, for customers."),
                    ],
                    "edges": [way("Build", "Test"), way("Test", "Build", "when a test fails"), way("Test", "Review", "when all is well"), way("Review", "Release"),
                        way("Review", "Announce", "when customers will notice"),
                    ],
                ],
            ]
        ]
        var shop = Self.project("demo", "Shop", folders: ["/Users/demo/shop"])
        shop["instructions"] = "The shop sells shoes. Prices are in cents."
        shop["pipelines"] = [["pipelineId": "ship", "purpose": nil, "leadReviews": false]]
        shop["agents"] = [["profileId": "a", "purpose": nil], ["profileId": "b", "purpose": nil]]
        shop["notes"] = [["id": "note", "text": "The tests need a running database.", "byLead": true, "updatedAt": 1]]
        projects = [shop]
    }

    static func project(_ id: String, _ name: String, folders: [String]) -> JSONObject {
        func grant(_ id: String, _ label: String, _ hint: String, _ level: String, _ choices: [String] = ["off", "ask", "allowed"]) -> JSONValue {
            let names = ["off": "Off", "ask": "Ask me", "public": "Ask if public", "allowed": "Allowed"]
            let levels: [JSONValue] = choices.map { ["id": .string($0), "label": .string(names[$0] ?? $0), "hint": nil] }
            return ["id": .string(id), "label": .string(label), "hint": .string(hint), "level": .string(level), "levels": .array(levels)]
        }
        return [
            "id": .string(id), "name": .string(name), "instructions": "", "folders": .array(folders.map { ["path": .string($0), "base": nil] }), "skills": [], "pipelines": [],
            "agents": [], "notes": [], "leadOff": false, "autonomy": "propose", "customPipelines": "ask", "maxParallel": 3, "maxStarts": 10, "maxRetries": 2, "maxAgents": 10,
            "maxRounds": 3, "quotaReserve": 10,
            "git": [
                grant("read", "Read", "Issues, pull requests, comments, reviews and checks", "allowed", ["off", "allowed"]),
                grant("push", "Push and open pull requests", "Only the branches of this project's tasks", "ask"),
                grant("comment", "Comment and review", "Comment, reply, review, resolve a thread, ask for a review, edit a pull request", "ask", ["off", "ask", "public", "allowed"]),
                grant("issues", "Manage issues", "Create, edit, label, assign and close", "ask", ["off", "ask", "public", "allowed"]),
                grant("merge", "Merge", "Merge or close a pull request", "off"),
                grant("remove", "Releases and deletes", "Publish a release, delete a branch or a comment", "off"),
            ],
            "follow": "act",
            "followChoices": [
                ["id": "off", "label": "Off", "hint": "Nobody looks at the pull requests of this project."],
                ["id": "tell", "label": "Tell me", "hint": "You get a notification, and no task goes to work because of it."],
                ["id": "act", "label": "Tasks act", "hint": "A task gets the comments, reviews, failing checks and conflicts on its pull request and goes on, also when it had finished."],
            ],
            "outside": [], "updatedAt": 1, "archivedAt": nil,
        ]
    }
}
