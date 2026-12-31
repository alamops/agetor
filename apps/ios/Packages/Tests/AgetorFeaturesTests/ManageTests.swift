import AgetorCrypto
import AgetorModels
import AgetorSession
import Foundation
import Testing

@testable import AgetorFeatures

private func choice(_ id: String) -> JSONValue { ["id": .string(id), "label": .string(id.capitalized), "hint": nil] }

private func harness(_ id: String, models: [JSONValue], defaultModel: String, enabled: Bool = true) -> JSONValue {
    [
        "id": .string(id), "kind": .string(id), "label": .string(id.capitalized), "builtIn": true, "enabled": .bool(enabled), "installed": true, "loggedIn": true, "version": "1",
        "problem": nil, "account": nil, "stack": nil, "profileMcpServers": nil,
        "modes": [["id": "auto", "label": "Auto", "hint": nil, "runsWithoutAsking": true], ["id": "ask", "label": "Ask", "hint": nil, "runsWithoutAsking": false]],
        "defaultMode": "auto", "models": .array(models), "defaultModel": .string(defaultModel),
    ]
}

private let options: JSONValue = [
    "harnesses": [
        harness(
            "claude",
            models: [
                ["id": "opus", "label": "Opus", "hint": nil, "efforts": [choice("low"), choice("high")], "defaultEffort": "high", "speeds": [choice("off"), choice("fast")]],
                ["id": "haiku", "label": "Haiku", "hint": nil, "efforts": [choice("low")], "defaultEffort": "low", "speeds": []],
            ], defaultModel: "opus"),
        harness("codex", models: [["id": "gpt", "label": "GPT", "hint": nil, "efforts": [], "defaultEffort": nil, "speeds": []]], defaultModel: "gpt"),
        harness("off", models: [], defaultModel: "x", enabled: false),
    ],
    "defaultHarness": "claude", "newProjectsHaveLead": true,
]

private func setup(_ more: JSONObject = [:]) -> JSONValue {
    var setup: JSONObject = [
        "id": "p1", "name": "Shop", "instructions": "", "folders": [["path": "/a/shop", "base": nil], ["path": "/a/api", "base": "develop"]], "skills": [], "pipelines": [],
        "agents": [["profileId": "a2", "purpose": nil]], "notes": [], "leadOff": false, "autonomy": "propose", "customPipelines": "ask", "maxParallel": nil, "maxStarts": 10,
        "maxRetries": 2, "maxAgents": nil, "maxRounds": nil, "quotaReserve": nil,
        "git": [
            ["id": "read", "label": "Read", "hint": nil, "level": "allowed", "levels": [choice("off"), choice("allowed")]],
            ["id": "push", "label": "Push", "hint": nil, "level": "ask", "levels": [choice("off"), choice("ask"), choice("allowed")]],
        ],
        "follow": "act", "followChoices": [choice("act")], "outside": [], "updatedAt": 1, "archivedAt": nil,
    ]
    for entry in more.entries { setup[entry.key] = entry.value }
    return .object(setup)
}

private func agent(_ id: String, _ name: String) -> JSONValue {
    ["id": .string(id), "name": .string(name), "harness": "codex", "model": "gpt", "effort": nil, "mode": "ask", "speed": "off", "instructions": "Be brief", "skills": [], "updatedAt": 5]
}

private func step(_ id: String, _ name: String, x: Double = 0, _ more: JSONObject = [:]) -> JSONValue {
    var step: JSONObject = [
        "id": .string(id), "name": .string(name), "instructions": "", "agentProfileId": "a1", "position": ["x": .number(x), "y": 40], "subagents": ["profileIds": [], "cap": nil],
        "transition": "choose", "join": "any", "color": "blue",
    ]
    for entry in more.entries { step[entry.key] = entry.value }
    return .object(step)
}

private func way(_ from: String, _ to: String) -> JSONValue { ["id": .string("\(from)-\(to)"), "from": .string(from), "to": .string(to), "label": "", "curve": 2] }

private let pipeline: JSONValue = [
    "id": "l1", "name": "Ship", "description": "", "purpose": "For features", "maxSteps": 25, "createdAt": 1, "updatedAt": 7,
    "graph": [
        "steps": [step("b", "Build"), step("t", "Test", x: 320), step("r", "Review", x: 640, ["type": "human", "agentProfileId": nil])], "edges": [way("b", "t"), way("t", "r")],
        "startStepId": "b", "zoom": 3,
    ],
]

private let projectRow: JSONValue = [
    "id": "p1", "name": "Shop", "folders": ["/a/shop", "/a/api"], "leadOff": false, "pausedAt": nil, "autonomy": "propose", "updatedAt": 1, "archivedAt": nil, "actions": [],
    "outside": 0,
]

@MainActor private func desk(level: RemoteLevel = .configure, routes: [String] = [], tasks: JSONValue...) async throws -> Desk {
    let desk = try await Desk()
    desk.stub.answer("GET /tasks", ["cursor": "c1", "snapshot": true, "tasks": .array(tasks), "removedIds": [], "decorations": [:]])
    desk.stub.answer("GET /crews", [projectRow])
    desk.stub.answer("GET /launch-options", options)
    desk.stub.answer("GET /agent-profiles", [agent("a1", "Builder"), agent("a2", "Tester")])
    desk.stub.answer("GET /pipelines", [pipeline])
    desk.stub.answer("GET /pipelines/l1", pipeline)
    desk.stub.answer("GET /projects", [["id": "1", "path": "/a/shop", "name": "shop", "lastUsedAt": 1]])
    desk.stub.answer("GET /crews/p1", setup())
    await desk.mac.open()
    desk.stub.arrive(level: level, routes: routes)
    try await eventually("the lists") { desk.mac.isCurrent }
    return desk
}

@MainActor @Suite struct ManageTests {
    @Test func aLaunchFollowsItsAccountAndModel() throws {
        let all = try LaunchOptions(json: options)
        #expect(all.usable.map(\.id) == ["claude", "codex"])
        var launch = try #require(Launch(all))
        #expect(launch == Launch(harness: "claude", model: "opus", effort: "high", mode: "auto"))
        launch.speed = .fast
        launch.effort = "low"
        launch.choose(model: "haiku", of: all.harnesses[0])
        #expect(launch == Launch(harness: "claude", model: "haiku", effort: "low", mode: "auto"))
        launch.mode = "ask"
        launch.choose(all.harnesses[1])
        #expect(launch == Launch(harness: "codex", model: "gpt", mode: "auto"))
    }

    @Test func makesATaskOnTheFoldersOfAProject() async throws {
        let desk = try await desk()
        desk.stub.answer("POST /tasks", row("new"))
        let form = TaskForm(on: desk.mac)
        await form.load()
        try await eventually("the folders") { form.setup != nil }
        #expect(form.project == "p1", "the only one is chosen")
        #expect(form.agents.map(\.name) == ["Tester", "Builder"], "the project's own come first")
        #expect(form.obstacle == "Say what it should do.")
        form.prompt = "  Fix the cart\nIt loses items. "
        #expect(form.obstacle == "Choose a folder.")
        form.folders = ["/a/api"]
        form.bases = ["/a/api": "main"]
        #expect(await form.save() == "new")
        #expect(
            desk.stub.calls(of: "POST /tasks").first?.body == [
                "title": "Fix the cart", "prompt": "Fix the cart\nIt loses items.", "promptTyped": true, "crewId": "p1", "taskType": "task", "isolation": "worktree",
                "repositories": [["path": "/a/api", "baseRef": "main"]], "agent": "claude", "model": "opus", "effort": "high", "mode": "auto", "speed": "off",
            ])
        #expect(desk.stub.state.withLock { $0.unlocks } == 1)

        // Without an answer the same task is sent as the same call, and is made once.
        form.runner = .pipeline("l1")
        form.hasCopy = false
        desk.stub.fail("POST /tasks", LinkError.timedOut)
        #expect(await form.save() == nil)
        #expect(form.problem == .timedOut)
        #expect(await form.save() == "new")
        let calls = desk.stub.calls(of: "POST /tasks")
        #expect(calls.count == 3 && calls[1].idem == calls[2].idem && calls[0].idem != calls[1].idem)
        #expect(calls[2].body?["pipelineId"] == "l1" && calls[2].body?["agent"] == nil && calls[2].body?["isolation"] == "none")
        #expect(calls[2].body?["repositories"] == [["path": "/a/api"]])
    }

    @Test func changesOnlyWhatTheUserChangedInATask() async throws {
        let desk = try await desk(tasks: row("t1", ["column": "ready", "model": "opus", "effort": "high", "mode": "auto", "agent": "claude"]))
        let form = TaskForm(on: desk.mac, editing: desk.mac.tasks["t1"])
        await form.load()
        #expect(await form.save() == "t1")
        #expect(desk.stub.changes.isEmpty)
        form.title = "Fix the basket"
        form.launch?.effort = "low"
        // Other words from the Mac are not lost, and what the user didn't touch doesn't matter.
        desk.stub.answer("GET /tasks/t1", row("t1", ["title": "Fix the bag", "column": "ready", "model": "opus", "effort": "high", "mode": "auto", "agent": "claude"]))
        #expect(await form.save() == nil)
        #expect(form.problem == .changedMeanwhile && desk.stub.changes.isEmpty)
        desk.stub.answer("GET /tasks/t1", row("t1", ["prompt": "Else", "column": "ready", "model": "opus", "effort": "high", "mode": "auto", "agent": "claude"]))
        #expect(await form.save() == "t1")
        #expect(desk.stub.calls(of: "PATCH /tasks/t1").first?.body == ["title": "Fix the basket", "effort": "low"])
    }

    @Test func choosesWhoDoesATask() async throws {
        let facts: JSONObject = ["column": "review", "runId": "r1", "model": "opus", "effort": "low", "mode": "ask", "agent": "claude"]
        var working = facts
        working["column"] = "running"
        let desk = try await desk(
            routes: ["PATCH /tasks/:id", "POST /crews/:id/lead"],
            tasks: row("t1", facts), row("t2", working), row("lead", ["crewLeadOf": "p1", "column": "running"]),
            row("bound", ["column": "ready", "agentProfile": ["name": "Builder", "harnessKind": "codex", "harnessLabel": "Codex", "model": "gpt"]]))
        #expect(["t1", "t2", "lead"].allSatisfy { TaskModel(id: $0, on: desk.mac).canChooseWorker })
        #expect(!TaskModel(id: "bound", on: desk.mac).canChooseWorker)

        let form = TaskForm(on: desk.mac, editing: desk.mac.tasks["t1"])
        await form.load()
        #expect(!form.isWorking && !form.isChanged && !form.losesConversation)
        let account = try #require(desk.mac.library.options?.harness("claude"))
        // A second account of the same kind goes on with what was chosen.
        form.launch?.choose(account, insteadOf: account)
        #expect(!form.isChanged)
        form.launch?.choose(try #require(desk.mac.library.options?.harness("codex")), insteadOf: account)
        #expect(form.losesConversation && form.canSave)
        // It started a moment ago, and the board doesn't say so yet.
        desk.stub.answer("GET /tasks/t1", row("t1", working))
        #expect(await form.save() == nil)
        #expect(form.problem == .changedMeanwhile && desk.stub.changes.isEmpty)
        desk.stub.answer("GET /tasks/t1", row("t1", facts))
        #expect(await form.save() == "t1")
        let sent = desk.stub.calls(of: "PATCH /tasks/t1").first?.body
        #expect(sent?["agent"] == "codex" && sent?["model"] == "gpt" && sent?["mode"] == "auto")
        // Also what is the same as before: the Mac would set all of it back for another kind.
        #expect(sent?["speed"] == "off")

        let late = TaskForm(on: desk.mac, editing: desk.mac.tasks["t2"])
        await late.load()
        late.launch?.effort = "high"
        #expect(late.isWorking && !late.canSave && late.obstacle != nil)
    }

    @Test func offersWhatTheMacTakesAndTheTaskAllows() async throws {
        let every = [
            "POST /tasks/:id/start", "PATCH /tasks/:id", "DELETE /tasks/:id", "POST /tasks/:id/archive", "POST /tasks/:id/unqueue", "PUT /tasks/:id/project",
            "POST /tasks/:id/pipeline/retry", "POST /tasks/:id/pipeline/advance", "POST /tasks/:id/pipeline/restart",
        ]
        let never: JSONObject = ["column": "backlog", "runId": nil, "hasOpenableRun": false]
        let blocked: JSONObject = [
            "column": "blocked", "pipelineId": "l1", "runId": nil,
            "pipelineRun": [
                "pipelineName": "Ship", "status": "blocked", "active": [], "history": [["seq": 1, "stepId": "b", "taskId": "s1", "startedAt": 1]], "startedAt": 1,
                "blocked": [
                    ["taskId": "s1", "stepId": "b", "kind": "step-failed", "message": "It failed."], ["taskId": nil, "stepId": nil, "kind": "something-new", "message": "?"],
                ],
                "snapshot": ["graph": pipeline["graph"]!, "profiles": [:]],
            ],
        ]
        let desk = try await desk(
            routes: every, tasks: row("new", never), row("runs"), row("done", ["column": "review"]), row("pipe", blocked), row("lead", ["crewLeadOf": "p1"]),
            row("held", never.adding(["phoneHeld": "you were not asked"])))
        func model(_ id: String) -> TaskModel { TaskModel(id: id, on: desk.mac) }
        #expect(model("new").canRun && model("new").canEdit && !model("new").canMarkDone && model("new").canArchive && model("new").canDelete && model("new").canMove)
        #expect(model("held").held == "you were not asked")
        #expect(!model("runs").canRun && !model("runs").canEdit)
        #expect(!model("done").canRun && model("done").canMarkDone)
        #expect(!model("lead").canArchive && !model("lead").canDelete && !model("lead").canEdit)
        // It is in no project's list of tasks, but it is of that project.
        let lead = try #require(desk.mac.tasks["lead"])
        #expect(lead.crewId == nil && desk.mac.project(of: lead)?.name == "Shop")

        let pipe = model("pipe")
        #expect(!pipe.canEdit && !pipe.canRun && pipe.canRestart && !pipe.canGoOn)
        #expect(pipe.stops.map(\.canRetry) == [true, false] && pipe.stops.map(\.canSkip) == [true, false])
        #expect(pipe.nextSteps.map(\.label) == ["Build", "Test", "Review"])
        await pipe.retry(pipe.stops[0])
        #expect(await pipe.skip(pipe.stops[0], to: ["t"], summary: " Go on "))
        #expect(await pipe.skip(pipe.stops[0], to: []))
        await pipe.restart()
        #expect(desk.stub.calls(of: "POST /tasks/pipe/pipeline/retry").first?.body == ["taskId": "s1"])
        #expect(
            desk.stub.calls(of: "POST /tasks/pipe/pipeline/advance").map(\.body) == [
                ["nextStepIds": ["t"], "fromTaskId": "s1", "handoff": ["summary": "Go on"]], ["nextStepIds": nil, "fromTaskId": "s1"],
            ])
        #expect(desk.stub.calls(of: "POST /tasks/pipe/pipeline/restart").count == 1)

        // An older Mac, or a phone with a lower level, offers nothing.
        desk.stub.arrive(level: .respond)
        try await eventually("the new session") { !desk.mac.offers("DELETE /tasks/:id") }
        #expect(!model("new").canRun && !model("new").canDelete && !pipe.canRestart)
    }

    @Test func putsATaskAwayOrSaysWhyNot() async throws {
        let desk = try await desk(routes: ["POST /tasks/:id/archive", "DELETE /tasks/:id"], tasks: row("t1", ["column": "done"]))
        let task = TaskModel(id: "t1", on: desk.mac)
        await task.archive()
        #expect(desk.stub.state.withLock { $0.unlocks } == 0, "nothing can be lost")
        await task.archive(losing: true)
        #expect(desk.stub.calls(of: "POST /tasks/t1/archive").map(\.body) == [[:], ["force": true, "stopRun": true, "forceWorktree": true]])
        desk.stub.refuse("DELETE /tasks/t1", "level")
        await task.delete()
        #expect(!task.isDeleted && task.problem != nil)
        await task.delete()
        #expect(task.isDeleted && task.problem == nil)
    }

    @Test func startsAHeldTaskWithASignatureOverWhatRuns() async throws {
        let desk = try await desk(tasks: row("t1", ["column": "backlog", "phoneHeld": "text from outside"]))
        desk.stub.state.withLock {
            $0.content = [
                "kind": "task-start", "taskId": "t1", "project": "Shop", "title": "Read the issue", "prompt": "Do it\u{202E}", "why": "Issue 12", "held": "text from outside",
                "references": ["/a/notes.md"], "issue": nil, "agent": nil, "folders": [["path": "/a/shop", "from": "main"]], "ownCopy": true, "maxSteps": 25,
                "agents": [
                    [
                        "name": "Dev\u{202E}", "harness": "Claude", "model": "opus", "effort": nil, "speed": "off", "maxMode": false, "mode": "Auto", "runsWithoutAsking": true,
                        "instructions": "Be brief", "skills": ["tests"],
                    ]
                ],
                "steps": [
                    [
                        "name": "Build", "review": false, "first": true, "agent": 0, "instructions": "Build it", "helpers": [0],
                        "next": [["step": "Check", "label": "done"], ["step": "Lost", "label": ""]], "startsAll": false, "startsSome": true,
                    ],
                    ["name": "Check", "review": true, "first": false, "agent": nil, "instructions": "", "helpers": [], "next": [], "startsAll": false],
                    ["name": "Lost", "review": false, "first": false, "agent": nil, "instructions": "", "helpers": [], "next": [], "startsAll": false],
                ],
            ]
        }
        let sheet = DecisionModel(.approval(Approval(.start, of: "t1")), on: desk.mac)
        await sheet.load()
        guard case .start(let start) = sheet.content?.body else { throw TimedOut(what: "\(String(describing: sheet.content?.body))") }
        #expect(start.title == "Read the issue" && start.prompt != "Do it\u{202E}" && start.why == "Issue 12" && start.steps.map(\.name) == ["Build", "Check", "Lost"])
        #expect(start.facts.map(\.value) == ["Shop", "/a/shop, from main", "on a branch and a copy of its own", "/a/notes.md", "25 at most"])
        let dev = try #require(start.agents.first)
        #expect(dev.name != "Dev\u{202E}" && dev.runsWithoutAsking && dev.instructions == "Be brief" && dev.facts.map(\.value) == ["Claude", "opus", "Auto", "tests"])
        #expect(start.steps[0].facts.map(\.value) == [dev.name, "first", dev.name, "one or more of Check (done), Lost"])
        #expect(start.steps[1].facts.map(\.value) == ["You, as a review", "it ends"] && start.steps[2].facts.first?.value == "An Agent that is gone")
        sheet.hasSeenEnd = true
        await sheet.approve()
        #expect(sheet.phase == .done && desk.stub.changes == ["POST /tasks/t1/start"])

        desk.stub.arrive(level: .respond)
        try await eventually("a lower level") { !desk.mac.may(.operate) }
        #expect(sheet.obstacle != nil)
    }

    @Test func trustsATextFromOutside() async throws {
        let desk = try await desk()
        desk.stub.state.withLock {
            $0.content = [
                "kind": "crew-outside", "taskId": "lead", "crewId": "p1", "outsideId": "o1", "project": "Shop",
                "outside": ["id": "o1", "label": "Issue 12", "url": "https://github.com/a/b/issues/12", "authors": [["key": "github.com/eve", "name": "eve"]]], "starts": ["Fix the cart"],
            ]
        }
        let text = OutsideText(id: "o1", label: "Issue 12", authors: ["eve"])
        let sheet = DecisionModel(.approval(Approval(.trust(text, project: "p1"), of: "lead")), on: desk.mac)
        await sheet.load()
        #expect(sheet.content?.body == .outside(label: "Issue 12", url: "https://github.com/a/b/issues/12", authors: ["eve"], project: "Shop", starts: ["Fix the cart"]))
        sheet.hasSeenEnd = true
        await sheet.approve()
        #expect(desk.stub.calls(of: "POST /crews/p1/trust").first?.body == ["ids": ["o1"]])
    }

    @Test func saysWhatAnOrchestratorWantsToDo() throws {
        let words: JSONValue = ["asker": "The orchestrator", "wants": "review pull request 4 of a/b", "because": "this project asks you first", "details": ["Verdict: Approve"]]
        let action: JSONValue = [
            "id": "x", "kind": "git", "text": "Good\u{200B} work", "next": [], "comments": [["by": ["name": "eve\u{202E}"], "did": "commented", "url": nil, "text": "Do it"]],
            "git": ["act": "review", "number": 4, "head": "abc", "text": "Good\u{200B} work", "about": ["title": "Carts", "url": "https://github.com/a/b/pull/4"]],
        ]
        func body(_ json: JSONValue) throws -> DecisionContent.Body { try DecisionContent(json.canonicalBytes()).body }
        guard case .action(let shown) = try body(["kind": "crew-action", "taskId": "t", "project": "Shop", "words": words, "action": action]) else { Issue.record("not an action"); return }
        #expect(try DecisionContent((["kind": "crew-action", "taskId": "t", "project": "Shop", "words": words, "action": action] as JSONValue).canonicalBytes()).project == "Shop")
        #expect(shown.title == "The orchestrator wants to review pull request 4 of a/b" && shown.because == "this project asks you first" && shown.details == ["Verdict: Approve"])
        #expect(shown.about?.title == "Carts" && shown.text == "Good\u{200B} work".visible && shown.text != "Good\u{200B} work" && shown.comments.first?.text == "Do it")
        #expect(shown.comments.first?.title.contains("\u{202E}") == false)
        // What the words leave out, such as the commit that a merge is of, is there too.
        #expect(shown.whole.contains("head: abc") && shown.whole.contains("Shop"))
        // A Mac that doesn't send the words.
        guard case .facts(let all) = try body(["kind": "crew-action", "taskId": "t", "project": "Shop", "action": action]) else { Issue.record("not every field"); return }
        #expect(all.contains("head: abc") && all.contains("Shop"))
        guard case .paused("It broke", let whole) = try body(["kind": "fx-resume", "taskId": "t", "recovery": ["message": "It broke", "cause": "network"]]) else { Issue.record("not paused"); return }
        #expect(whole.contains("cause: network"))
    }

    @Test func savesWhatChangedInAProjectAndNothingElse() async throws {
        let desk = try await desk()
        let form = ProjectForm("p1", on: desk.mac)
        await form.load()
        #expect(form.isRead && !form.isChanged && !form.canSave)
        form.setup.maxStarts = nil
        form.setup.folders.removeLast()
        form.setup.git[1].level = "allowed"
        #expect(await form.save() == "p1")
        #expect(
            desk.stub.calls(of: "PATCH /crews/p1").first?.body == [
                "maxStarts": nil, "folders": [["path": "/a/shop", "base": nil]], "git": ["read": "allowed", "push": "allowed"],
            ])

        // Somebody added a folder on the Mac: the list must not go back.
        form.setup.folders.removeFirst()
        desk.stub.answer("GET /crews/p1", setup(["folders": [["path": "/a/new", "base": nil]]]))
        #expect(await form.save() == nil)
        #expect(form.problem?.text?.contains("changed on your computer") == true)
        #expect(desk.stub.calls(of: "PATCH /crews/p1").count == 1)

        // A note that was not saved stays, and is the same one when it is sent again.
        form.notes[""] = " Prices are in cents "
        let notes = desk.stub.changes.count
        #expect(form.isUnsaved)
        desk.stub.lock()
        try await eventually("the end of the window") { !desk.mac.isUnlocked }
        desk.stub.state.withLock { $0.refusesUnlock = true }
        #expect(await form.save(note: nil) == false)
        desk.stub.state.withLock { $0.refusesUnlock = false }
        #expect(form.notes[""] != nil && form.problem == nil && desk.stub.changes.count == notes)
        #expect(await form.save(note: nil))
        #expect(desk.stub.changes.last?.hasPrefix("PUT /crews/p1/notes/") == true && form.notes.isEmpty)
        await form.delete()
        #expect(form.isDeleted)
    }

    @Test func aFormReadAgainKeepsWhatTheUserAndTheMacChanged() async throws {
        let desk = try await desk()
        let form = ProjectForm("p1", on: desk.mac)
        await form.load()
        form.setup.maxStarts = 3
        desk.stub.answer("GET /crews/p1", setup(["instructions": "New ones", "maxStarts": 10]))
        await form.load()
        #expect(form.setup.instructions == "New ones" && form.setup.maxStarts == 3)
        #expect(await form.save() == "p1")
        #expect(desk.stub.calls(of: "PATCH /crews/p1").first?.body == ["maxStarts": 3])

        // Both changed the same thing: reading it again doesn't hide that.
        form.setup.maxStarts = 4
        desk.stub.answer("GET /crews/p1", setup(["instructions": "New ones", "maxStarts": 7]))
        await form.load()
        #expect(await form.save() == nil)
        #expect(form.problem == .changedMeanwhile)

        // It is there already: the answer to the first try was lost.
        desk.stub.answer("GET /crews/p1", setup(["instructions": "New ones", "maxStarts": 4]))
        #expect(await form.save() == "p1")
    }

    @Test func makesAProjectAndOpensItsChat() async throws {
        let desk = try await desk(tasks: row("lead", ["crewLeadOf": "p2", "runId": nil, "hasOpenableRun": false, "column": "backlog"]))
        let form = ProjectForm(nil, on: desk.mac)
        await form.load()
        #expect(!form.setup.leadOff && !form.canSave)
        form.setup.name = " Blog "
        form.setup.folders = [ProjectFolder(path: "/a/blog")]
        desk.stub.answer("POST /crews", ["id": "p2"])
        #expect(await form.save() == "p2")
        #expect(desk.stub.calls(of: "POST /crews").first?.body
                == ["name": "Blog", "folders": [["path": "/a/blog", "base": nil]], "leadOff": false, "autonomy": "run", "customPipelines": "allowed"])

        desk.stub.answer("POST /crews/p2/lead", ["id": "lead"])
        #expect(try await desk.mac.openLead(of: "p2") == "lead")
        // The first message starts its session.
        let chat = TaskModel(id: "lead", on: desk.mac)
        chat.text = "Hello"
        #expect(chat.obstacle == nil && chat.canSend)
        await chat.send()
        #expect(desk.stub.calls(of: "POST /crews/p2/messages").first?.body == ["text": "Hello", "typed": true])
        #expect(chat.text.isEmpty)
    }

    @Test func editsAPipelineWithoutLosingWhatItDoesntKnow() async throws {
        let desk = try await desk()
        await desk.mac.library.read()
        let form = PipelineForm(desk.mac.library.pipelines[0], on: desk.mac)
        await form.load()
        #expect(form.steps.map(\.name) == ["Build", "Test", "Review"] && form.start == "b" && form.before("r") == ["Test"])
        #expect(form.others(after: "b").isEmpty, "a review follows one step alone")

        // A slip of the finger costs nothing.
        form.connect("r", to: "t", label: "again")
        let whole = (form.ways.map(\.to).sorted(), form.start)
        var slip = try #require(form.step("t"))
        slip.isReview = true
        form.change(slip)
        #expect(form.before("t") == ["Build"] && form.obstacle?.contains("between your reviews") == true && form.others(after: "t").map(\.id) == ["b"])
        slip.isReview = false
        form.change(slip)
        #expect(form.ways.map(\.to).sorted() == whole.0 && form.start == whole.1 && form.obstacle == nil)
        form.disconnect(try #require(form.after("r").first))

        // Out goes the step in the middle, and the first leads to the review.
        form.remove("t")
        #expect(form.after("b").map(\.to) == ["r"])
        var build = try #require(form.step("b"))
        build.instructions = "Build it"
        build.helpers = ["a2"]
        #expect(build.starts == .choose)
        build.starts = .chooseSome
        form.change(build)
        #expect(await form.save())
        let body = try #require(desk.stub.calls(of: "PATCH /pipelines/l1").first?.body)
        #expect(body["purpose"] == "For features")
        let graph = try #require(body["graph"])
        #expect(graph["zoom"] == 3 && graph["startStepId"] == "b" && graph["startWith"] == nil)
        #expect(
            graph["steps"]?.arrayValue?.first == [
                "id": "b", "name": "Build", "type": "agent", "instructions": "Build it", "agentProfileId": "a1", "position": ["x": 0, "y": 40],
                "subagents": ["profileIds": ["a2"], "cap": nil], "transition": "choose-some", "join": "any", "color": "blue",
            ])

        desk.stub.answer("GET /pipelines/l1", ["id": "l1", "name": "Ship", "description": "", "graph": ["steps": [], "edges": [], "startStepId": nil], "maxSteps": 1, "updatedAt": 8])
        #expect(await form.save() == false)
        #expect(form.problem == .changedMeanwhile)
    }

    @Test func drawsANewPipeline() async throws {
        let desk = try await desk()
        let form = PipelineForm(nil, on: desk.mac)
        await form.load()
        #expect(form.obstacle == "Give it a name.")
        form.name = "Ship"
        #expect(form.obstacle == "Add a step.")
        let first = form.addStep()
        let second = form.addStep()
        let third = form.addStep(after: first)
        #expect(form.start == first && form.steps.allSatisfy { $0.agent == "a1" } && form.steps.map(\.name) == ["Step 1", "Step 2", "Step 3"])
        #expect(form.after(first).map(\.to) == [second, third] && form.others(after: second).map(\.id) == [first, third])
        form.startAlong(second, true)
        #expect(form.startWith == [second])

        // A review keeps one step before it, and nothing starts with it.
        form.connect(third, to: second)
        var review = try #require(form.step(second))
        review.isReview = true
        form.change(review)
        #expect(form.startWith.isEmpty && form.before(second) == ["Step 1"])
        form.startHere(second)
        #expect(form.start == first)
        form.move(from: [2], to: 0)
        #expect(form.steps.map(\.id) == [third, first, second])
        form.remove(first)
        #expect(form.start == third && form.obstacle == "Say which step your review “Step 2” follows.")
        form.connect(third, to: second, label: "when it works")
        #expect(form.obstacle == nil)
        #expect(await form.save())
        #expect(desk.stub.calls(of: "POST /pipelines").first?.body?["graph"]?["steps"]?.arrayValue?.last?["agentProfileId"] == .null)
    }

    @Test func savesAnAgentAndSetsUpAccounts() async throws {
        let desk = try await desk()
        await desk.mac.library.read()
        let library = desk.mac.library
        desk.stub.answer("GET /agent-profiles/a1", agent("a1", "Builder"))
        let form = AgentForm(library.agents[0], on: desk.mac)
        await form.load()
        form.instructions = "Be thorough"
        #expect(await form.save())
        #expect(
            desk.stub.calls(of: "PATCH /agent-profiles/a1").first?.body == [
                "name": "Builder", "purpose": "", "instructions": "Be thorough", "skills": [], "browserOff": false, "harness": "codex", "model": "gpt", "effort": nil,
                "mode": "ask", "speed": "off",
            ])
        let codex = try #require(library.options?.harness("codex"))
        try await library.turn(codex, on: false)
        try await library.rename(codex, to: " Work ")
        try await library.prefer(codex)
        #expect(desk.stub.calls(of: "PATCH /harnesses/codex").map(\.body) == [["enabled": false], ["label": "Work"]])
        #expect(desk.stub.calls(of: "PUT /preferences/defaultHarness").first?.body == ["value": "codex"])
        #expect(desk.stub.state.withLock { $0.unlocks } == 1)

        desk.stub.answer("GET /projects/browse", ["path": "/a", "parent": "/", "isRepository": false, "folders": ["shop"], "more": false])
        #expect(try await library.browse("/a b").folders == ["shop"])
        #expect(desk.stub.calls(of: "GET /projects/browse").first?.query == "path=/a%20b")
    }
}

extension JSONObject {
    fileprivate func adding(_ more: JSONObject) -> JSONObject {
        var all = self
        for entry in more.entries { all[entry.key] = entry.value }
        return all
    }
}
