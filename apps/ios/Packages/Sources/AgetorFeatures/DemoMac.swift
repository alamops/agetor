import AgetorCrypto
import AgetorModels
import AgetorSession
import AgetorStore
import Foundation
import Synchronization

/// A Mac that isn't there, for whoever wants to see the app before pairing one. It runs on the phone, answers with what is written
/// here, and nothing done in it reaches anybody.
final class DemoMac: MacClient {
    struct State {
        var cards: [JSONObject]
        var gates: [JSONValue]
        var tasks: [String: JSONObject]
        var events: [String: [RunEvent]]
        var streams: [String: AsyncStream<TaskUpdate>.Continuation] = [:]
        var lastEvent: Int64 = 1000
        var drafts = 0
        var setup = DemoSetup()
    }

    let updates: AsyncStream<LinkUpdate>
    private let output: AsyncStream<LinkUpdate>.Continuation
    private let state: Mutex<State>
    private static let project = "demo"

    static let record = MacRecord(
        deviceId: Bytes(repeating: 0, count: 16), name: "Demo Mac", corePublicKey: Bytes(repeating: 0, count: 32), level: .configure, enrollment: nil)

    /// `isFull`: also with what the screens show rarely, for the pictures of all of them (`DemoFull.swift`).
    init(now: Date = .now, isFull: Bool = false) {
        (updates, output) = AsyncStream.makeStream(of: LinkUpdate.self)
        var start = Self.start(now: Int64(now.timeIntervalSince1970 * 1000))
        #if DEBUG
            if isFull { Self.fill(&start, now: Int64(now.timeIntervalSince1970 * 1000)) }
        #endif
        switch UserDefaults.standard.string(forKey: "chatVariant") {
        case "n": (start.tasks["lead-demo"], start.events["lead-demo"]) = (nil, nil)
        case "r", "s", "t":
            start.events["typo", default: []] += (1...200).map {
                let text = $0 % 2 == 0 ? "Message \($0 / 2)" : Array(repeating: "It says a little more here.", count: 1 + $0 % 13).joined(separator: " ")
                return RunEvent(id: 500 + Int64($0), runId: "typo", taskId: "typo", stream: "assistant", data: text, ts: Int64(now.timeIntervalSince1970 * 1000))
            }
        case "o", "p":
            let lines = (1...60).map { "line \($0)" }.joined(separator: "\\n")
            let more = [
                ("user", "What can you do?"), ("assistant", Self.greeting), ("tool_use", #"{"id":"t9","name":"Bash","input":{"command":"bun test"}}"#),
                ("tool_result", "{\"toolUseId\":\"t9\",\"content\":\"\(lines)\",\"isError\":false}"), ("assistant", "All of it passes."),
            ]
            start.events["typo", default: []] += more.enumerated().map {
                RunEvent(id: 500 + Int64($0.offset), runId: "typo", taskId: "typo", stream: $0.element.0, data: $0.element.1, ts: Int64(now.timeIntervalSince1970 * 1000))
            }
        default: break
        }
        for id in start.tasks.keys { start.setup.choose(in: &start.tasks[id]!) }
        state = Mutex(start)
    }

    // MARK: The connection

    func start() {
        output.yield(.status(.connected))
        output.yield(.latency(.milliseconds(38)))
        output.yield(
            .hello(
                HelloMessage(
                    protocolVersion: 1, minProtocolVersion: 1, deviceId: Bytes(repeating: 0, count: 16), level: .configure, routes: DemoSetup.routes, auditHead: nil,
                    clock: Int64(Date.now.timeIntervalSince1970 * 1000), macName: Self.record.name)))
    }

    func stop(finishing limit: Duration) { output.yield(.status(.stopped)) }

    func unlock(with key: any SigningKey) { output.yield(.unlocked(until: Int64((Date.now.timeIntervalSince1970 + 600) * 1000))) }
    func lock() { output.yield(.unlocked(until: nil)) }
    func registerPush(reference: String, sendKey: Bytes) {}
    func revokeSelf() {}

    // MARK: Calls

    func call(_ request: Request) throws -> Response {
        let parts = request.path.split(separator: "/").map(String.init)
        #if DEBUG
            if parts.contains("files") { return Response(status: 200, contentType: "text/markdown", body: Bytes(Self.plan.utf8)) }
        #endif
        let body: JSONValue
        switch (request.method, parts.first ?? "", parts.count) {
        case (.get, _, _): body = try read(request, parts)
        case (_, "ask-questions", _): body = answer(parts[1], says: Self.words(request.body))
        case (_, "tmux-prompts", _), (_, "fx-permissions", _): body = answer(parts[1], says: nil)
        case (_, "runs", 3) where parts[2] == "input":
            write(task: parts[1], request.body?["line"]?.stringValue ?? "")
            body = ["delivered": true]
        case (_, "runs", _):
            change(task: parts[1]) { $0["column"] = "ready" }
            body = ["ok": true]
        case (_, "crews", 3) where parts[2] == "lead": body = lead(of: parts[1], request.body?.objectValue)
        case (_, "crews", 3) where parts[2] == "messages":
            tell(lead: "lead-\(parts[1])", request.body?["text"]?.stringValue ?? "")
            body = ["ok": true]
        case (_, "tasks", 1): body = make(request.body?.objectValue ?? [:])
        case (.delete, "tasks", 2):
            state.withLock { $0.tasks[parts[1]] = nil }
            output.yield(.changesMissed)
            body = ["ok": true]
        case (.patch, "tasks", 2):
            choose(request.body?.objectValue, for: parts[1])
            body = ["ok": true]
        case (_, "tasks", 3) where parts[2] != "seen" && parts[2] != "backlog": body = act(parts[1], parts[2], request.body)
        case (_, "tasks", 4) where parts[2] == "pipeline" && parts[3] != "review":
            change(task: parts[1]) { $0["column"] = "running" }
            body = ["ok": true]
        case (_, "tasks", 4) where parts[3] == "review": body = review(parts[1])
        case (_, "tasks", _) where parts.contains("backlog"): body = draft(parts[1], request)
        case (_, "tasks", 3):
            change(task: parts[1]) { $0["unread"] = false }
            body = ["ok": true]
        default:
            body = state.withLock { $0.setup.change(request, parts) } ?? ["ok": true]
            output.yield(.changesMissed)
        }
        return Response(status: 200, contentType: "application/json", body: try body.canonicalBytes())
    }

    private func read(_ request: Request, _ parts: [String]) throws -> JSONValue {
        try state.withLock { state in
            switch parts {
            case ["tasks"] where request.query == "archived=only": return .array(state.tasks.values.filter { ($0["archivedAt"] ?? .null) != .null }.map { .object($0) })
            case ["tasks"]:
                return ["cursor": "demo", "snapshot": true, "tasks": .array(state.tasks.values.map { .object($0) }), "removedIds": [], "decorations": [:]]
            case ["interactions", "pending"]: return ["cards": .array(state.cards.map { .object($0) }), "gates": .array(state.gates)]
            default: if let answer = try state.setup.read(request, parts) { return answer }
            }
            guard parts.count > 1, parts[0] == "tasks", let task = state.tasks[parts[1]] else { throw APIError(status: 404, code: "", message: "not found") }
            switch parts.dropFirst(2).first {
            case nil: return .object(task)
            case "runs":
                guard let run = task["runId"], !run.isNull else { return [] }
                let isRunning = task["column"] == "running"
                return [["id": .string(parts[1]), "status": isRunning ? "running" : "succeeded", "startedAt": task["updatedAt"] ?? 1, "endedAt": nil]]
            case "git-status": return ["hasChanges": true, "ahead": 2, "hasUpstream": false, "branch": task["branch"] ?? .null]
            case "events": return ["events": [], "hasMore": false]
            case "pipeline":
                return ["task": .object(task), "steps": .array(state.tasks.values.filter { $0["pipelineParentId"] == .string(parts[1]) }.map { .object($0) })]
            case "subagents": return task["subagents"] ?? []
            default: return []
            }
        }
    }

    func follow(task: String, after event: Int64?, maxBytes: Int64) -> AsyncStream<TaskUpdate> {
        let (stream, output) = AsyncStream.makeStream(of: TaskUpdate.self)
        let events = state.withLock { state in
            state.streams[task] = output
            return (state.events[task] ?? []).filter { ($0.id ?? 0) > event ?? 0 }
        }
        output.yield(.meta(ReplayMeta(earliestId: events.first?.id, hasMore: false, resumedAfter: event)))
        for event in events { output.yield(Self.update(event)) }
        return stream
    }

    func openLive(task: String) -> LiveLine { DemoBrowser.open() }
    func openTerminal(of owner: TerminalOwner) -> OpenTerminal { DemoTerminal.open() }

    // MARK: Decisions

    func challenge(_ target: DecisionTarget) throws -> Challenge {
        let content: JSONValue = try state.withLock { state in
            switch target {
            case .claudePlan(let task, _, let row):
                return ["kind": "claude-plan", "taskId": .string(task), "row": .string(row.rawValue), "mode": "Plan only", "plan": .string(Self.plan)]
            case .tmuxCard(let task, let id):
                guard let card = state.cards.first(where: { $0["id"] == .string(id) }) else { throw APIError(status: 404, code: "gone", message: "") }
                return ["kind": "tmux-card", "taskId": .string(task), "mode": "Ask", "question": card["paneText"] ?? "", "choices": card["choices"] ?? []]
            case .gate(let task, _, _):
                guard let gate = state.gates.first else { throw APIError(status: 404, code: "gone", message: "") }
                return ["kind": "gate", "taskId": .string(task), "mode": nil, "handoffs": gate["arrivals"] ?? [], "nextStepIds": ["Announce", "Release"],
                    "next": [["id": "Release", "name": "Release", "label": ""], ["id": "Announce", "name": "Announce", "label": "when customers will notice"]], "starts": "choose-some"]
            case .taskStart(let id):
                guard let task = state.tasks[id] else { throw APIError(status: 404, code: "gone", message: "") }
                return [
                    "kind": "task-start", "taskId": .string(id), "project": "Shop", "title": task["title"] ?? "", "prompt": task["prompt"] ?? "",
                    "why": "Customers asked for it in three of the last ten messages.", "held": task["phoneHeld"] ?? "", "references": [], "issue": nil, "agent": 0,
                    "agents": [
                        [
                            "name": nil, "harness": "Claude Code", "model": "Opus 5.6", "effort": "High", "speed": "off", "maxMode": false, "mode": "Ask", "runsWithoutAsking": false,
                            "instructions": "", "skills": [],
                        ]
                    ], "folders": [["path": "/Users/demo/shop", "from": "main"]], "ownCopy": true, "steps": [], "maxSteps": nil,
                ]
            case .plan(let id, _):
                guard let plan = state.tasks[id]?["plans"]?.arrayValue?.last else { throw APIError(status: 404, code: "gone", message: "") }
                return ["kind": "plan", "taskId": .string(id), "mode": "Plan", "name": plan["name"] ?? .null, "markdown": plan["editedContent"] ?? plan["content"] ?? ""]
            case .planEdit(let task, _, let body): return ["kind": "plan-edit", "taskId": .string(task), "mode": "Ask", "body": .string(body)]
            default:
                #if DEBUG
                    if let content = Self.fullContent(of: target) { return content }
                #endif
                throw APIError(status: 404, code: "gone", message: "")
            }
        }
        return Challenge(target: target, content: try content.canonicalBytes())
    }

    func decide(
        _ decision: Decision, comment: String?, nextSteps: [String]?, on challenge: Challenge, shown: Bytes, for request: Request, with key: any SigningKey
    ) throws -> Request { request }

    // MARK: What the user's doing changes

    private func answer(_ card: String, says words: String?) -> JSONValue {
        let task = state.withLock { state -> String? in
            guard let index = state.cards.firstIndex(where: { $0["id"] == .string(card) }) else { return nil }
            return state.cards.remove(at: index)["taskId"]?.stringValue
        }
        guard let task else { return ["ok": false] }
        change(task: task) {
            $0["pendingInteractionCount"] = 0
            $0["column"] = "running"
        }
        if let words { say(task, "user", words) }
        say(task, "assistant", "Thanks. I'm going on with that.")
        return ["ok": true]
    }

    private func review(_ task: String) -> JSONValue {
        state.withLock { $0.gates = [] }
        change(task: task) { $0["column"] = "running" }
        return ["ok": true]
    }

    private func write(task: String, _ line: String) {
        say(task, "user", line)
        change(task: task) { $0["column"] = "running" }
        say(task, "assistant", "This is a demo, so no agent reads it. On your own computer this message would reach the agent now.")
    }

    /// The first message makes the orchestrator's session. What it says takes a moment, as it does on a real computer.
    private func tell(lead: String, _ text: String) {
        guard state.withLock({ $0.events[lead] }) == nil else { return write(task: lead, text) }
        say(lead, "user", "\(Self.briefTag)\n\(Self.brief)\n</project_brief>\n\n\(text)")
        change(task: lead) { ($0["column"], $0["runId"], $0["hasOpenableRun"]) = ("running", .string(lead), true) }
        Task {
            for (stream, text) in [("thinking", "The user writes for the first time."), ("assistant", Self.greeting), ("assistant", "What should come first?")] {
                try? await Task.sleep(for: .milliseconds(700))
                say(lead, stream, text)
            }
            change(task: lead) { $0["column"] = "review" }
        }
    }

    private func choose(_ fields: JSONObject?, for task: String) {
        change(task: task) { for field in fields?.entries ?? [] { $0[field.key] = field.value } }
        state.withLock { if $0.tasks[task] != nil { $0.setup.choose(in: &$0.tasks[task]!) } }
    }

    private func make(_ body: JSONObject) -> JSONValue {
        let new = state.withLock { state in
            state.drafts += 1
            var (id, row) = Self.task(
                "new-\(state.drafts)", body["title"]?.stringValue ?? "", "backlog", harness: "Claude Code", kind: "claude-code", model: "Opus 5.6", mode: "Auto",
                now: Int64(Date.now.timeIntervalSince1970 * 1000), minutes: 0, ["runId": nil, "hasOpenableRun": false])
            for name in ["prompt", "crewId", "taskType", "agent", "model", "effort", "mode", "speed"] { row[name] = body[name] ?? row[name] }
            state.setup.choose(in: &row)
            state.tasks[id] = row
            return row
        }
        output.yield(.changesMissed)
        return .object(new)
    }

    /// The chat of a project's orchestrator, which is made when it is opened the first time.
    private func lead(of project: String, _ choice: JSONObject?) -> JSONValue {
        let id = "lead-\(project)"
        choose(choice, for: id)
        let row = state.withLock { state in
            if let row = state.tasks[id] { return row }
            let name = state.setup.projects.first { $0["id"]?.stringValue == project }?["name"]?.stringValue ?? "Project"
            var row = Self.task(
                id, name, "backlog", harness: "Claude Code", kind: "claude-code", model: "Opus 5.6", mode: "Ask",
                now: Int64(Date.now.timeIntervalSince1970 * 1000), minutes: 0, ["runId": nil, "hasOpenableRun": false, "crewLeadOf": .string(project)]
            ).1
            state.setup.choose(in: &row)
            state.tasks[id] = row
            return row
        }
        output.yield(.changesMissed)
        return .object(row)
    }

    private func act(_ task: String, _ what: String, _ body: JSONValue?) -> JSONValue {
        switch what {
        case "start":
            change(task: task) {
                $0["column"] = "running"
                $0["runId"] = .string(task)
                $0["hasOpenableRun"] = true
                $0["phoneHeld"] = nil
            }
            let prompt = state.withLock { $0.tasks[task]?["prompt"]?.stringValue ?? "" }
            say(task, "user", prompt)
            say(task, "assistant", "This is a demo, so no agent works on it. On your own computer one would start now.")
        case "archive": change(task: task) { $0["archivedAt"] = $0["updatedAt"] }
        case "unarchive": change(task: task) { $0["archivedAt"] = nil }
        case "project": change(task: task) { $0["crewId"] = body?["crewId"] ?? $0["crewId"] }
        default: break
        }
        return ["ok": true]
    }

    private func draft(_ task: String, _ request: Request) -> JSONValue {
        let id = state.withLock { state in
            state.drafts += 1
            return "draft-\(state.drafts)"
        }
        change(task: task) { row in
            var drafts = row["backlog"]?.arrayValue ?? []
            if request.method == .delete {
                drafts.removeAll { request.path.hasSuffix("/\($0["id"]?.stringValue ?? "?")") }
            } else {
                drafts.append(["id": .string(id), "text": request.body?["text"] ?? "", "createdAt": 1])
            }
            row["backlog"] = .array(drafts)
        }
        return ["ok": true]
    }

    private func change(task: String, _ change: (inout JSONObject) -> Void) {
        state.withLock { state in
            guard var row = state.tasks[task] else { return }
            change(&row)
            row["updatedAt"] = JSONValue(Int64(Date.now.timeIntervalSince1970 * 1000))
            state.tasks[task] = row
        }
        output.yield(.changesMissed)
    }

    private func say(_ task: String, _ stream: String, _ text: String) {
        state.withLock { state in
            state.lastEvent += 1
            let event = RunEvent(
                id: state.lastEvent, runId: task, taskId: task, stream: stream, data: text, ts: Int64(Date.now.timeIntervalSince1970 * 1000))
            state.events[task, default: []].append(event)
            state.streams[task]?.yield(Self.update(event))
        }
    }

    private static func words(_ answer: JSONValue?) -> String? {
        guard let answers = answer?["answers"]?.arrayValue else { return nil }
        return answers.flatMap { ($0["selected"]?.arrayValue ?? []) + [$0["custom"]].compactMap(\.self) }.compactMap(\.stringValue).joined(separator: ", ")
    }

    // MARK: What is there at the start

    private static func update(_ event: RunEvent) -> TaskUpdate {
        let parsed: JSONValue? =
            switch event.stream {
            case "user": briefed(event.data)
            case "assistant": handoff(event.data)
            case "tool_use": todo(event.data)
            case "status": try? JSONValue(content: event.data)
            default: nil
            }
        return .event(TaskEventMessage(sub: "demo", event: event, parsed: parsed))
    }

    private static let briefTag = "<project_brief>"
    private static let brief = """
        You coordinate this project for the user, who talks to you in this chat. The work itself is done by tasks: agents that each work in a checkout of their own.

        How you work:
        - You can read the project's folders. You can't change files: that is what tasks are for.
        - When something has to be done, prepare a task for it. The user decides whether tasks start by themselves.
        - When something is the user's to decide, ask. What you can find out yourself, don't ask.
        - You are told when a task has finished, is blocked or waits.
        - Answer briefly and in plain words. Name a task by its title.
        """
    private static let greeting = """
        This is a demo, so no agent reads it. On your own computer the orchestrator would answer you here.

        ## What it does

        It reads the folders of the project and plans the work with you. Then it prepares a task for each part, and says why.

        - Tasks start when you allow it, or by themselves if you chose that in the project's settings.
        - It hears when a task has finished, and looks at what it did.
        - It asks you only what it can't find out itself.

        ## What stays yours

        Merging, and everything else that you marked in the project's settings, waits for you. You see it on top of the inbox.

        You can close the app at any time. The work goes on on your computer, and a notification tells you when you are needed.
        """

    /// The brief and the user's own words, as the Mac takes them apart.
    private static func briefed(_ text: String) -> JSONValue? {
        guard text.hasPrefix(briefTag), let end = text.range(of: "</project_brief>") else { return nil }
        func line(_ label: String, _ text: Substring, _ tone: String) -> JSONValue {
            ["label": .string(label), "text": .string(text.trimmingCharacters(in: .whitespacesAndNewlines)), "tone": .string(tone)]
        }
        return ["kind": "user", "lines": [line("brief›", text[..<end.lowerBound].dropFirst(briefTag.count), "tag"), line("you›", text[end.upperBound...], "user")]]
    }

    private static func todo(_ text: String) -> JSONValue? {
        guard let call = try? JSONValue(content: text), call["name"] == "TodoWrite", let input = call["input"] else { return nil }
        return ["kind": "todo", "progress": input]
    }

    private static func handoff(_ text: String) -> JSONValue? {
        text == reviewed ? ["kind": "handoff", "parts": [["text": "The new checkout is ready to look at."], ["handoff": work]]] : nil
    }

    static let reviewed = "handoff"
    static let work: JSONValue = [
        "purpose": "Check the new checkout before it is released",
        "summary": "The checkout has one page instead of three. All 214 tests pass, and an order with a test card went through on a phone and on a computer.",
        "reason": "The change touches how people pay, so a person should look at it.", "next": "Release it to everyone.",
        "artifacts": ["docs/checkout.md", "screenshots/checkout.png"], "openQuestions": ["Should guests see the newsletter box?"], "status": "done",
    ]

    static let plan = """
        # Move the login to passkeys

        People can sign in with Face ID or Touch ID. Passwords keep working for those who have no passkey.

        ## Steps

        1. Add the table `passkeys` and its migration
        2. Add two routes to `src/server/auth.ts`:
           - `POST /passkeys` to save a new one
           - `POST /passkeys/sign-in` to use it
        3. Show **Sign in with a passkey** above the password form
        4. Test it in Safari, Chrome and Firefox

        ## What changes

        | File | Change |
        | --- | --- |
        | `src/server/auth.ts` | two routes |
        | `src/pages/login.tsx` | one button |
        | `migrations/014_passkeys.sql` | new |

        ## What stays

        Nothing about existing accounts changes, and no password is deleted.
        """

    static func task(
        _ id: String, _ title: String, _ column: String, harness: String, kind: String, model: String, mode: String, asks: Bool = true, now: Int64, minutes: Int64,
        _ more: JSONObject = [:]
    ) -> (String, JSONObject) {
        let minute: Int64 = 60_000
        var row: JSONObject = [
            "id": .string(id), "title": .string(title), "prompt": .string(title), "column": .string(column), "agent": .string(kind),
            "workdir": "/Users/demo/shop", "taskType": "task", "speed": "off", "branch": .string("agetor/\(id)"), "crewId": .string(project), "backlog": [], "plans": [],
            "runId": .string(id), "hasOpenableRun": true, "pendingInteractionCount": 0, "createdAt": JSONValue(now - 90 * minute),
            "updatedAt": JSONValue(now - minutes * minute),
            "phone": [
                "kind": .string(kind), "harness": .string(harness), "mode": .string(mode), "model": .string(model), "runsWithoutAsking": .bool(!asks),
                "runsCommandLines": .bool(kind == "claude-code"),
            ],
        ]
        for entry in more.entries { row[entry.key] = entry.value }
        // An orchestrator's chat is in no project's list, and works in a folder of Agetor's own.
        if let lead = more["crewLeadOf"]?.stringValue { (row["crewId"], row["branch"], row["workdir"]) = (.null, .null, .string("/Users/demo/.agetor/crews/\(lead)")) }
        return (id, row)
    }

    private static func start(now: Int64) -> State {
        let minute: Int64 = 60_000
        func task(
            _ id: String, _ title: String, _ column: String, harness: String, kind: String, model: String, mode: String, asks: Bool = true, minutes: Int64,
            _ more: JSONObject = [:]
        ) -> (String, JSONObject) {
            Self.task(id, title, column, harness: harness, kind: kind, model: model, mode: mode, asks: asks, now: now, minutes: minutes, more)
        }
        func card(_ id: String, _ kind: String, of task: String, minutes: Int64, _ more: JSONObject) -> JSONObject {
            var card: JSONObject = [
                "id": .string(id), "kind": .string(kind), "taskId": .string(task), "parentTaskId": .string(task), "runId": .string(task),
                "createdAt": JSONValue(now - minutes * minute),
            ]
            for entry in more.entries { card[entry.key] = entry.value }
            return card
        }
        var id: Int64 = 0
        func events(_ task: String, minutes: Int64, _ lines: [(String, JSONValue)]) -> (String, [RunEvent]) {
            (
                task,
                lines.enumerated().map { index, line in
                    id += 1
                    let data = line.1.stringValue ?? (try? line.1.canonicalBytes()).map { String(decoding: $0, as: UTF8.self) } ?? ""
                    return RunEvent(id: id, runId: task, taskId: task, stream: line.0, data: data, ts: now - minutes * minute + Int64(index) * 5000)
                }
            )
        }
        func tool(_ id: String, _ name: String, _ input: JSONValue) -> (String, JSONValue) { ("tool_use", ["id": .string(id), "name": .string(name), "input": input]) }
        func result(_ id: String, _ text: String) -> (String, JSONValue) { ("tool_result", ["toolUseId": .string(id), "content": .string(text), "isError": false]) }

        return State(
            cards: [
                card(
                    "question", "ask_questions", of: "delivery", minutes: 3,
                    [
                        "questions": [[
                            "question": "Which date format should the delivery page use?", "header": "Format",
                            "options": [
                                ["label": "Relative", "description": "“Tomorrow” or “in 3 days”"], ["label": "Full date", "description": "“Tuesday, 12 January”"],
                            ],
                        ]]
                    ]),
                card(
                    "plan", "tmux_prompt", of: "passkeys", minutes: 12,
                    [
                        "paneText": .string(plan),
                        "choices": [
                            ["key": "1", "label": "Yes, and run without asking", "phoneAnswer": "plan-auto"],
                            ["key": "2", "label": "Yes, and ask before edits", "phoneAnswer": "plan-manual"],
                            ["key": "3", "label": "No, keep planning", "phoneAnswer": "plan-revise"],
                        ],
                    ]),
                card(
                    "permission", "tmux_prompt", of: "images", minutes: 6,
                    [
                        "paneText": "Claude wants to run a command:\n\n  bun run compress --quality 80 public/products\n\nIt changes 312 files in public/products.",
                        "choices": [["key": "1", "label": "Yes", "phoneAnswer": "once"], ["key": "2", "label": "Yes, and don't ask again"], ["key": "3", "label": "No", "phoneAnswer": "reject"]],
                    ]),
            ],
            gates: [[
                "taskId": "checkout", "taskTitle": "One page checkout", "stepId": "review", "seq": 3, "startedAt": JSONValue(now - 20 * minute),
                "arrivals": [["fromStepId": "Test", "seq": 2, "handoff": work, "comment": nil]],
            ]],
            tasks: Dictionary(uniqueKeysWithValues: [
                task(
                    "delivery", "Show when an order arrives", "running", harness: "Claude Code", kind: "claude-code", model: "Opus 5.6", mode: "Ask", minutes: 3,
                    ["pendingInteractionCount": 1]),
                task(
                    "passkeys", "Sign in with passkeys", "running", harness: "Claude Code", kind: "claude-code", model: "Fable 5.2", mode: "Plan only", minutes: 12,
                    ["pendingInteractionCount": 1]),
                task(
                    "images", "Make the product pictures smaller", "running", harness: "Claude Code", kind: "claude-code", model: "Sonnet 5.6", mode: "Ask",
                    minutes: 6, ["pendingInteractionCount": 1]),
                task("search", "Find products by color", "running", harness: "Codex", kind: "codex", model: "GPT-6", mode: "Auto", asks: false, minutes: 1, ["todoProgress": ["completed": 2, "total": 4]]),
                task(
                    "lead-demo", "Shop", "ready", harness: "Claude Code", kind: "claude-code", model: "Opus 5.6", mode: "Ask", minutes: 14, ["crewLeadOf": .string(project)]),
                task(
                    "checkout", "One page checkout", "review", harness: "Pipeline", kind: "claude-code", model: "Opus 5.6", mode: "Ask", minutes: 20,
                    ["pipelineId": "ship", "pipelineRun": pipeline(now - 60 * minute)]),
                task(
                    "typo", "Fix the typo on the start page", "review", harness: "Cursor", kind: "cursor", model: "Auto", mode: "Auto", asks: false, minutes: 25,
                    ["unread": true, "prs": [["url": "https://github.com/demo/shop/pull/57", "number": 57]]]),
                task(
                    "build", "One page checkout: Build", "done", harness: "Claude Code", kind: "claude-code", model: "Opus 5.6", mode: "Auto", asks: false,
                    minutes: 40, ["pipelineParentId": "checkout", "pipelineStepId": "Build"]),
                task(
                    "test", "One page checkout: Test", "done", harness: "Codex", kind: "codex", model: "GPT-6", mode: "Auto", asks: false, minutes: 20,
                    ["pipelineParentId": "checkout", "pipelineStepId": "Test"]),
                task("cart", "Keep the cart for a week", "done", harness: "Claude Code", kind: "claude-code", model: "Opus 5.6", mode: "Auto", asks: false, minutes: 80),
                task("reviews", "Let people review products", "backlog", harness: "Claude Code", kind: "claude-code", model: "Opus 5.6", mode: "Ask", minutes: 85, ["runId": nil, "hasOpenableRun": false]),
                task(
                    "sizes", "Say which sizes run small", "backlog", harness: "Claude Code", kind: "claude-code", model: "Opus 5.6", mode: "Ask", minutes: 15,
                    [
                        "runId": nil, "hasOpenableRun": false, "phoneHeld": "the orchestrator has started as many tasks as this project allows without a message from you",
                        "crewReason": "Customers asked for it in three of the last ten messages.",
                        "prompt": "Add a line to the product page of every shoe that runs small.",
                    ]),
            ]),
            events: Dictionary(uniqueKeysWithValues: [
                events("delivery", minutes: 10, [
                    ("user", "Show on the order page when the parcel arrives."), ("thinking", "The carrier's answer has a field for the day. Let me see how the page reads it."),
                    tool("1", "Read", ["file_path": "src/pages/order.tsx"]), result("1", "export function Order({ id }: { id: string }) {\n  const order = useOrder(id)\n  …\n}"),
                    tool("2", "Bash", ["command": "bun test order"]), result("2", "12 pass\n0 fail"),
                    ("assistant", "The carrier sends the day of delivery, so the page can show it without a new request.\n\nThere are **two ways** to write it, so I have a question for you."),
                ]),
                events("passkeys", minutes: 20, [
                    ("user", "Plan how people can sign in with passkeys."), tool("1", "Grep", ["pattern": "signIn"]), result("1", "src/server/auth.ts:41\nsrc/pages/login.tsx:18"),
                    ("assistant", "I have a plan. Have a look at it before I change anything."),
                ]),
                events("images", minutes: 9, [
                    ("user", "The product pictures are too big. Make them smaller."), ("assistant", "There are 312 pictures of 2.4 MB on average. I'd like to compress them in place."),
                ]),
                events("search", minutes: 7, [
                    ("user", "Let people filter products by color."),
                    tool(
                        "0", "TodoWrite",
                        [
                            "todos": [
                                ["content": "Read how the search works", "status": "completed"], ["content": "Add the filter", "status": "completed"],
                                ["content": "Write its tests", "status": "in_progress"], ["content": "Try it on a phone", "status": "pending"],
                            ]
                        ]), tool("1", "Edit", ["file_path": "src/search/filters.ts"]), result("1", "Edited"),
                    ("assistant", "The filter works. I'm writing its tests now:\n\n```ts\ntest(\"finds red shoes\", async () => {\n  expect(await find({ color: \"red\" })).toHaveLength(4)\n})\n```"),
                ]),
                events("build", minutes: 60, [
                    ("user", "Put the checkout on one page."), tool("1", "Edit", ["file_path": "src/pages/checkout.tsx"]), result("1", "Edited"),
                    ("assistant", "The three pages are one now."),
                ]),
                events("test", minutes: 40, [
                    ("user", "Test the new checkout."), tool("1", "Bash", ["command": "bun test"]), result("1", "214 pass\n0 fail"), ("assistant", .string(reviewed)),
                ]),
                events("typo", minutes: 30, [
                    ("user", "“Recieve” on the start page is wrong."), ("assistant", "Fixed: it says “Receive” now. I opened pull request 57."),
                ]),
                events("lead-demo", minutes: 30, [
                    ("user", "Customers ask which sizes run small. And what is new with the checkout?"),
                    tool("lead-read", "mcp__project_tools__read_task", ["task": "checkout"]), result("lead-read", "Waits for a review. Built and tested."),
                    ("assistant", "The new checkout is built and tested, and **waits for your review**. It has one page instead of three."),
                    ("status", ["text": "Prepared the task “Say which sizes run small”", "taskId": "sizes"]),
                    ("assistant", "For the sizes I prepared a task that adds a line to the product page. It starts when you say so."),
                ]),
                events("cart", minutes: 90, [("user", "Keep the cart for a week."), ("assistant", "Done. The cart stays for seven days on the same device.")]),
            ]))
    }

    static func pipeline(_ start: Int64) -> JSONValue {
        func step(_ id: String, _ profile: JSONValue, _ type: JSONValue = "agent") -> JSONValue {
            ["id": .string(id), "name": .string(id), "type": type, "agentProfileId": profile]
        }
        return [
            "pipelineName": "Build, test, release", "status": "review", "active": [], "blocked": [], "startedAt": JSONValue(start),
            "snapshot": [
                "graph": ["startStepId": "Build", "edges": [], "steps": [step("Build", "a"), step("Test", "b"), step("Review", nil, "human"), step("Release", "a"), step("Announce", "b")]],
                "profiles": [
                    "a": ["name": "Builder", "harnessKind": "claude-code", "harnessLabel": "Claude Code", "model": "Opus 5.6"],
                    "b": ["name": "Tester", "harnessKind": "codex", "harnessLabel": "Codex", "model": "GPT-6"],
                ],
            ],
            "history": [
                ["seq": 1, "stepId": "Build", "taskId": "build", "startedAt": JSONValue(start), "endedAt": JSONValue(start + 1_200_000), "outcome": "succeeded"],
                ["seq": 2, "stepId": "Test", "taskId": "test", "startedAt": JSONValue(start + 1_200_000), "endedAt": JSONValue(start + 2_400_000), "outcome": "succeeded"],
            ],
            "humanSteps": [["stepId": "Review", "seq": 3, "startedAt": JSONValue(start + 2_400_000), "arrivals": []]],
        ]
    }
}

/// The demo has no secrets, and none of the phone's.
struct NoSecrets: SecretStore {
    func read(_ secret: Secret, of mac: String) -> Bytes? { nil }
    func write(_ value: Bytes, as secret: Secret, of mac: String) {}
    func delete(_ secret: Secret, of mac: String) {}
    func deleteEverything() {}
}
