import AgetorCrypto
import AgetorModels
import AgetorSession
import AgetorStore
import Foundation
import Testing

@testable import AgetorFeatures

@MainActor @Suite struct MacTests {
    @Test func readsTheListsAndKeepsThemForTheNextTime() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        let desk = try await Desk(folder: folder)
        desk.stub.answer("GET /tasks", board(row()))
        await desk.mac.open()
        desk.stub.arrive()
        try await eventually("the lists") { desk.mac.isCurrent }
        #expect(desk.mac.inbox.running.map(\.id) == ["t1"])
        #expect(desk.mac.record.name == "Studio")

        desk.stub.answer("GET /tasks", ["cursor": "c2", "snapshot": false, "tasks": [row("t2")], "removedIds": ["t1"], "decorations": [:]])
        desk.stub.say(.change(["kind": "tasks-changed", "cursor": "c2"]))
        try await eventually("the change") { desk.mac.tasks.keys.sorted() == ["t2"] }
        #expect(desk.stub.calls(of: "GET /tasks").last?.query == "delta=1&archived=exclude&since=c1")
        await desk.mac.close()

        // The next start shows it before the Mac answers, and asks only for what changed since.
        let next = MacModel(record: desk.mac.record, client: StubMac(), store: desk.store) { _ in MemoryKey() }
        await next.open()
        #expect(next.tasks.keys.sorted() == ["t2"])
        #expect(!next.isCurrent)
        await next.refresh()
        #expect((next.client as? StubMac)?.calls(of: "GET /tasks").first?.query?.hasSuffix("since=c2") == true)
    }

    @Test func saysWhenTheHistoryOfTheMacIsAnother() async throws {
        let desk = try await Desk()
        await desk.mac.open()
        desk.stub.arrive(head: AuditHead(seq: 5, hash: [5]))
        try await eventually("the first head") { desk.mac.record.auditHead?.seq == 5 }
        desk.stub.arrive(head: AuditHead(seq: 9, hash: [9]))
        try await eventually("a later head") { desk.mac.record.auditHead?.seq == 9 }
        #expect(!desk.mac.historyChanged)
        desk.stub.arrive(head: AuditHead(seq: 4, hash: [4]))
        try await eventually("a warning") { desk.mac.historyChanged }
    }

    @Test func theBadgeSaysWhereThingsStand() async throws {
        let desk = try await Desk()
        await desk.mac.open()
        #expect(desk.mac.badge == "Not connected")
        for (status, badge) in [
            (LinkStatus.connecting, "Reconnecting"), (.connected, "Relayed"), (.updateMac, "Update Agetor on your computer"), (.updateApp, "Update the app"),
        ] {
            desk.stub.say(.status(status))
            try await eventually(badge) { desk.mac.badge == badge }
        }
        desk.stub.say(.status(.connected))
        desk.stub.say(.latency(.milliseconds(180)))
        try await eventually("the time") { desk.mac.badge == "Relayed · 180 ms" }
        desk.stub.say(.status(.macOffline(since: .now)))
        try await eventually("offline") { desk.mac.badge.hasPrefix("Offline since ") }
    }

    @Test func contentForATaskThatRunsWithoutAskingUnlocksOnce() async throws {
        let desk = try await Desk()
        desk.stub.answer("GET /tasks", board(row()))
        await desk.mac.open()
        desk.stub.arrive()
        try await eventually("the lists") { desk.mac.isCurrent }
        let card = try QuestionCard(json: [
            "id": "q", "taskId": "t1", "runId": "r1", "createdAt": 1, "questions": [["question": "Which?", "options": [["label": "Red"], ["label": "Green"]]]],
        ])
        var form = QuestionForm(card)
        #expect(!form.isComplete)
        form.pick(0, of: 0)
        form.pick(1, of: 0)
        form.answers[0].words = " dark "
        #expect(form.isComplete)
        #expect(!form.canSkip)
        try await desk.mac.answer(form)
        #expect(desk.stub.calls(of: "POST /ask-questions/q/answer").first?.body == ["answers": [["selected": ["Green"], "custom": "dark"]]])
        #expect(desk.stub.state.withLock { $0.unlocks } == 1)
        try await eventually("the window") { desk.mac.isUnlocked }
        try await desk.mac.answer(form)
        #expect(desk.stub.state.withLock { $0.unlocks } == 1)

        // The Mac knows better, and the call is the same one again.
        desk.stub.refuse("POST /ask-questions/q/answer", "unlock")
        try await desk.mac.answer(form)
        #expect(desk.stub.state.withLock { $0.unlocks } == 2)
        #expect(Set(desk.stub.calls(of: "POST /ask-questions/q/answer").suffix(2).map(\.idem)).count == 1)

        // Somebody was faster.
        desk.stub.answer("POST /ask-questions/q/answer", ["ok": false])
        await #expect(throws: Problem.changed) { try await desk.mac.answer(form) }
    }

    @Test func theUnlockWindowGoesByThisPhonesClock() async throws {
        let desk = try await Desk()
        desk.stub.state.withLock { $0.ahead = -3600 }
        await desk.mac.open()
        desk.stub.arrive()
        try await eventually("the lists") { desk.mac.isCurrent }
        try await desk.mac.unlock()
        #expect(desk.mac.isUnlocked)
        // The Mac's own time comes a moment later.
        try await eventually("the window") { (590..<610).contains(desk.mac.unlockedUntil?.timeIntervalSinceNow ?? 0) }
    }

    @Test func whatIsKeptCountsWhatWaits() async throws {
        let desk = try await Desk()
        desk.stub.answer("GET /tasks", board(row()))
        await desk.mac.open()
        desk.stub.arrive()
        try await eventually("the lists") { desk.mac.isCurrent }
        desk.stub.answer(
            "GET /tasks", ["cursor": "c2", "snapshot": false, "tasks": [], "removedIds": [], "decorations": ["t1": ["pendingInteractions": 1, "stalledSince": nil]]])
        await desk.mac.refresh()
        #expect(desk.mac.tasks["t1"]?.pendingInteractionCount == 1)
        await desk.mac.close()
        let again = MacModel(record: desk.mac.record, client: StubMac(), store: desk.store) { _ in MemoryKey() }
        await again.open()
        #expect(again.tasks["t1"]?.pendingInteractionCount == 1)
    }

    @Test func aFormSendsTheIdsOfItsOptions() throws {
        let card = try QuestionCard(json: [
            "id": "q", "taskId": "t1", "runId": "r1", "createdAt": 1, "source": "opencode",
            "questions": [
                ["question": "Which?", "multiSelect": true, "options": [["id": "a", "label": "Red"], ["id": "b", "label": "Green"]]],
                ["question": "Why?", "allowCustom": true, "options": []],
            ],
        ])
        var form = QuestionForm(card)
        form.pick(1, of: 0)
        form.pick(0, of: 0)
        #expect(!form.takesWords(0))
        #expect(!form.isComplete)
        form.answers[1].words = "Because"
        #expect(form.isComplete)
        #expect(form.canSkip)
        #expect(form.body == ["answers": [["selected": [], "selectedOptionIds": ["a", "b"]], ["selected": [], "custom": "Because"]]])
    }
}

@MainActor @Suite struct DecisionTests {
    private func desk(_ content: JSONValue, level: RemoteLevel = .operate) async throws -> Desk {
        let desk = try await Desk()
        desk.stub.answer("GET /tasks", board(row()))
        desk.stub.state.withLock { $0.content = content }
        await desk.mac.open()
        desk.stub.arrive(level: level)
        try await eventually("the lists") { desk.mac.isCurrent }
        return desk
    }

    private let plan: JSONValue = ["kind": "claude-plan", "taskId": "t1", "promptId": "c", "row": "manual", "mode": "plan", "plan": "# Do it"]
    private let choice = try! PromptChoice(json: ["key": "2", "label": "Yes, manually approve edits", "phoneAnswer": "plan-manual"])

    @Test func aPlanIsApprovedAfterItsEndAndOverWhatWasShown() async throws {
        let desk = try await desk(plan, level: .respond)
        let sheet = DecisionModel(.approval(Approval(.claudePlan(card: "c", choice: choice, auto: false), of: "t1")), on: desk.mac)
        await sheet.load()
        #expect(sheet.content?.body == .plan(name: nil, text: "# Do it"))
        #expect(!sheet.mayApprove)
        sheet.hasSeenEnd = true
        #expect(sheet.mayApprove)
        await sheet.approve()
        #expect(sheet.phase == .done)
        #expect(desk.stub.changes == ["POST /tmux-prompts/c/answer"])
        #expect(try desk.stub.state.withLock { $0.signed.map(\.shown) } == [plan.canonicalBytes()])
        #expect(desk.stub.state.withLock { $0.unlocks } == 0)

        // The row that lets the task go on without asking takes more.
        let auto = DecisionModel(.approval(Approval(.claudePlan(card: "c", choice: choice, auto: true), of: "t1")), on: desk.mac)
        await auto.load()
        auto.hasSeenEnd = true
        #expect(auto.obstacle != nil)
        #expect(!auto.mayApprove)
    }

    @Test func aChangeOnTheMacShowsTheNewContent() async throws {
        let desk = try await desk(plan)
        let sheet = DecisionModel(.approval(Approval(.claudePlan(card: "c", choice: choice, auto: false), of: "t1")), on: desk.mac)
        await sheet.load()
        sheet.hasSeenEnd = true
        desk.stub.refuse("POST /tmux-prompts/c/answer", "content-changed")
        var changed = plan.objectValue!
        changed["plan"] = "# Do something else"
        desk.stub.state.withLock { $0.content = .object(changed) }
        await sheet.approve()
        #expect(sheet.problem == .changed)
        #expect(sheet.phase == .ready)
        #expect(sheet.content?.body == .plan(name: nil, text: "# Do something else"))
        // Seen was the other one.
        #expect(!sheet.mayApprove)
    }

    @Test func aReviewSignsItsComment() async throws {
        let handoff: JSONValue = ["schemaVersion": 1, "purpose": "Build", "summary": "Done", "reason": "", "next": nil, "artifacts": [], "openQuestions": []]
        let desk = try await desk([
            "kind": "gate", "taskId": "t1", "stepId": "s", "seq": 2, "mode": nil, "nextStepIds": ["ship"],
            "handoffs": [["fromStepId": "build", "seq": 1, "handoff": handoff, "comment": nil]],
        ])
        let gate = PipelineGate(taskId: "t1", taskTitle: "Ship", stepId: "s", seq: 2, startedAt: 1, arrivals: [])
        let sheet = DecisionModel(.gate(gate), on: desk.mac)
        await sheet.load()
        guard case .gate(let work, let next, _) = sheet.content?.body else {
            Issue.record("no gate")
            return
        }
        #expect(work.map(\.handoff?.summary) == ["Done"])
        #expect(next.map(\.name) == ["ship"] && sheet.content?.pick == nil, "a Mac that says no more than the ids")
        // To accept takes having seen all of it; to send it back doesn't.
        #expect(!sheet.mayApprove)
        await sheet.review(accept: true)
        #expect(desk.stub.changes.isEmpty)
        sheet.comment = " Add tests "
        await sheet.review(accept: false)
        #expect(sheet.phase == .done)
        #expect(desk.stub.state.withLock { $0.signed.map(\.comment) } == ["Add tests"])
        #expect(
            desk.stub.calls(of: "POST /tasks/t1/pipeline/review").first?.body == ["stepId": "s", "seq": 2, "decision": "return", "comment": "Add tests"])
    }

    @Test func aReviewPicksWhatComesNext() async throws {
        func content(_ starts: JSONValue) -> JSONValue {
            [
                "kind": "gate", "taskId": "t1", "stepId": "s", "seq": 2, "mode": nil, "nextStepIds": ["a", "b", "c"], "starts": starts,
                "next": [["id": "c", "name": "Ship", "label": ""], ["id": "a", "name": "Docs", "label": "when it is new"], ["id": "b", "name": "Test", "label": ""]],
                "handoffs": [["fromStepId": "7f", "from": "Build", "seq": 1, "handoff": nil, "comment": nil]],
            ]
        }
        let gate = PipelineGate(taskId: "t1", taskTitle: "Ship", stepId: "s", seq: 2, startedAt: 1, arrivals: [])
        let desk = try await desk(content("choose-some"))
        let some = DecisionModel(.gate(gate), on: desk.mac)
        await some.load()
        guard case .gate(let work, let next, _) = some.content?.body else { Issue.record("no gate"); return }
        #expect(work.map(\.step) == ["Build"] && next.map(\.name) == ["Ship", "Docs", "Test"] && some.content?.pick?.several == true)
        some.hasSeenEnd = true
        #expect(some.lacksPick && !some.mayApprove)
        for step in ["b", "c", "a", "b", "none"] { some.pick(step) }
        #expect(some.picked == ["a", "c"] && some.mayApprove)
        await some.review(accept: true)
        let review = "POST /tasks/t1/pipeline/review"
        #expect(desk.stub.calls(of: review).last?.body == ["stepId": "s", "seq": 2, "decision": "accept", "nextStepIds": ["c", "a"]])
        #expect(desk.stub.state.withLock { $0.picked } == [["c", "a"]], "what is sent is what is signed")

        desk.stub.state.withLock { $0.content = content("choose") }
        let one = DecisionModel(.gate(gate), on: desk.mac)
        await one.load()
        one.hasSeenEnd = true
        for step in ["a", "b"] { one.pick(step) }
        #expect(one.picked == ["b"] && one.content?.pick?.several == false)
        // Sent back, it goes to the step before, whatever was picked.
        await one.review(accept: false)
        #expect(desk.stub.calls(of: review).count == 1, "what to change is missing")
        one.comment = "Shorter"
        await one.review(accept: false)
        #expect(desk.stub.calls(of: review).last?.body == ["stepId": "s", "seq": 2, "decision": "return", "comment": "Shorter"])

        desk.stub.state.withLock { $0.content = content("all") }
        let all = DecisionModel(.gate(gate), on: desk.mac)
        await all.load()
        all.hasSeenEnd = true
        #expect(all.content?.pick == nil && all.mayApprove)
    }

    @Test func whatIsApprovedReadsAsWhatItIs() throws {
        let content = try DecisionContent(
            JSONValue(content: #"{"kind":"fx-permission","mode":"ask","toolCall":{"title":"rm ‮txt.exe","rawInput":{"command":"a\nb","n":2}},"options":[{"optionId":"x","name":"Yes"}]}"#)
                .canonicalBytes())
        #expect(
            content.body
                == .permission(title: "rm \\u{202E}txt.exe", details: "rawInput:\n  command:\n    a\n    b\n  n: 2", options: ["Yes"]))
        #expect("👩‍💻 ok\tmore\n".visible == "👩‍💻 ok\tmore\n")
        #expect("a\u{200B}b\r".visible == "a\\u{200B}b\\u{D}")
    }
}

@MainActor @Suite struct TaskTests {
    private func open(_ more: JSONObject = [:], level: RemoteLevel = .operate) async throws -> (Desk, TaskModel) {
        let desk = try await Desk()
        desk.stub.answer("GET /tasks", board(row("t1", more)))
        desk.stub.answer("GET /tasks/t1", row("t1", more))
        desk.stub.answer("GET /tasks/t1/runs", [["id": "r1", "status": "running", "startedAt": 1]])
        await desk.mac.open()
        desk.stub.arrive(level: level)
        try await eventually("the lists") { desk.mac.isCurrent }
        let task = TaskModel(id: "t1", on: desk.mac)
        await task.open()
        try await eventually("the runs") { !task.runs.isEmpty }
        return (desk, task)
    }

    @Test func followsTheHistoryAndReadsWhatCameBefore() async throws {
        let (desk, task) = try await open()
        desk.stub.send(.meta(ReplayMeta(earliestId: 5, hasMore: true)))
        desk.stub.send(5, "assistant", "five")
        desk.stub.send(6, "assistant", "six")
        try await eventually("the events") { task.transcript.rows.count == 2 }
        #expect(task.hasOlder)
        desk.stub.answer(
            "GET /tasks/t1/events/page",
            ["events": [["id": 4, "runId": "r1", "taskId": "t1", "stream": "assistant", "data": "four", "ts": 4]], "earliestId": 4, "hasMore": false])
        await task.readOlder()
        #expect(task.transcript.rows.map(\.content) == [.agent("four"), .agent("five"), .agent("six")])
        #expect(!task.hasOlder)
        task.close()

        // The next time it goes on from there, without the Mac at first.
        try await Task.sleep(for: .milliseconds(100))
        let again = TaskModel(id: "t1", on: desk.mac)
        await again.open()
        #expect(again.transcript.rows.count == 3)
        #expect(desk.stub.state.withLock { $0.followed.last?.after } == 6)
        desk.stub.send(.meta(ReplayMeta(earliestId: nil, hasMore: false, resumedAfter: 6)))
        desk.stub.send(7, "assistant", "seven")
        try await eventually("the next event") { again.transcript.rows.count == 4 }

        // Too much happened: what comes is the newest part, and not a continuation.
        desk.stub.send(.meta(ReplayMeta(earliestId: 90, hasMore: true, snapshotRequired: true)))
        desk.stub.send(90, "assistant", "ninety")
        try await eventually("the new part") { again.transcript.rows.map(\.content) == [.agent("ninety")] }
        #expect(again.hasOlder)
    }

    /// What came before can be only the work of subagents, which has its own list.
    @Test func readsOnUntilThereIsSomethingToSee() async throws {
        let (desk, task) = try await open()
        desk.stub.send(.meta(ReplayMeta(earliestId: 5, hasMore: true)))
        desk.stub.send(5, "assistant", "five")
        try await eventually("the event") { task.transcript.rows.count == 1 }
        desk.stub.answer(
            "GET /tasks/t1/events/page",
            [
                "events": [["id": 4, "runId": "r1", "taskId": "t1", "stream": "assistant", "data": "four", "ts": 4, "subagentId": "s1"]], "earliestId": 4,
                "hasMore": true,
            ], times: 1)
        let page = "GET /tasks/t1/events/page"
        await task.readOlder()
        #expect(desk.stub.calls(of: page).count == 2)
        #expect(task.transcript.rows.count == 1)
        desk.stub.answer(
            page, ["events": [["id": 3, "runId": "r1", "taskId": "t1", "stream": "assistant", "data": "three", "ts": 3]], "earliestId": 3, "hasMore": true])
        await task.readOlder()
        #expect(task.transcript.rows.map(\.content) == [.agent("three"), .agent("five")])
        #expect(task.hasOlder)
    }

    @Test func anOrchestratorsChatLeavesOutItsToolCalls() async throws {
        let (desk, task) = try await open(["crewLeadOf": "p1"])
        desk.stub.send(.meta(ReplayMeta(earliestId: 5, hasMore: true)))
        desk.stub.send(5, "assistant", "five")
        desk.stub.send(6, "tool_use", #"{"id":"a","name":"read_task","input":{}}"#)
        try await eventually("the events") { task.transcript.rows.count == 2 }
        #expect(task.rows.map(\.content) == [.agent("five")])

        // A page of nothing but calls is not enough: the next one is asked for at once.
        let page = "GET /tasks/t1/events/page"
        func rows(_ id: Int64, _ stream: String, _ data: String) -> JSONValue {
            [
                "events": [["id": JSONValue(id), "runId": "r1", "taskId": "t1", "stream": .string(stream), "data": .string(data), "ts": 1]], "earliestId": JSONValue(id),
                "hasMore": true,
            ]
        }
        desk.stub.answer(page, rows(4, "tool_use", #"{"id":"b","name":"read_task","input":{}}"#), times: 1)
        await task.readOlder()
        #expect(desk.stub.calls(of: page).count == 2)
        #expect(task.rows.map(\.content) == [.agent("five")])
        desk.stub.answer(page, rows(3, "assistant", "three"))
        await task.readOlder()
        #expect(task.rows.map(\.content) == [.agent("three"), .agent("five")])

        desk.mac.showsToolCalls = true
        #expect(task.rows.map(\.id.event) == [3, 4, 5, 6])
    }

    @Test func staysOpenUntilItsLastScreenIsGone() async throws {
        let (desk, task) = try await open()
        await task.open()
        task.close()
        #expect(desk.mac.watchers.count == 1)
        task.close()
        #expect(desk.mac.watchers.isEmpty)
        // The end of a screen can come before its start.
        task.close()
        await task.open()
        #expect(desk.mac.watchers.isEmpty)
    }

    @Test func aFollowUpStaysUntilTheMacHasIt() async throws {
        let (desk, task) = try await open()
        task.text = "go on"
        desk.stub.answer("POST /runs/r1/input", ["delivered": false, "reason": "the run ended"])
        await task.send()
        #expect(task.text == "go on")
        #expect(task.problem?.text == "Your computer refused that: the run ended")
        desk.stub.answer("POST /runs/r1/input", ["delivered": true])
        await task.send()
        #expect(task.text == "")
        #expect(task.problem == nil)
        #expect(desk.stub.calls(of: "POST /runs/r1/input").last?.body == ["line": "go on", "typed": true])
    }

    @Test func aFollowUpWithoutAnAnswerIsTheSameOneAgain() async throws {
        let (desk, task) = try await open()
        let route = "POST /runs/r1/input"
        task.text = "go on"
        desk.stub.fail(route, LinkError.timedOut)
        await task.send()
        #expect(task.problem == .timedOut)
        desk.stub.fail(route, LinkError.timedOut)
        await task.send()
        #expect(Set(desk.stub.calls(of: route).map(\.idem)).count == 1)
        task.text = "go on, please"
        await task.send()
        task.text = "go on, please"
        await task.send()
        #expect(Set(desk.stub.calls(of: route).map(\.idem)).count == 3)
    }

    @Test func aTaskThatIsLeftWhileItOpensIsNotFollowed() async throws {
        let (desk, task) = try await open()
        task.close()
        try await eventually("the end") { desk.stub.state.withLock { $0.ended } == 1 }
        #expect(desk.mac.watchers.isEmpty)
        async let opening: Void = task.open()
        await Task.yield()
        task.close()
        await opening
        #expect(desk.mac.watchers.isEmpty)
        try await eventually("no stream is left") { desk.stub.state.withLock { $0.ended == $0.followed.count } }

        // One model of a task that is closed late takes nothing from the next one.
        let next = TaskModel(id: "t1", on: desk.mac)
        await task.open()
        await next.open()
        task.close()
        #expect(desk.mac.watchers.count == 1)
    }

    @Test func whatArrivesWhileTheUserLooksIsRead() async throws {
        let (desk, task) = try await open()
        desk.stub.answer("GET /tasks/t1", row("t1", ["unread": true, "updatedAt": 11]))
        desk.stub.answer("GET /tasks", board(row("t1", ["unread": true, "updatedAt": 11]), cursor: "c2"))
        await desk.mac.refresh()
        try await eventually("it is read") { desk.stub.changes.contains("POST /tasks/t1/seen") }
        #expect(task.task?.unread == true)
    }

    @Test func whatWasTypedIsKept() async throws {
        let (desk, task) = try await open()
        for text in ["h", "ha", "hal", "half"] { task.text = text }
        var kept: String?
        while kept != "half" { kept = try await desk.store.draft(for: "t1", of: desk.mac.id) }
        let again = TaskModel(id: "t1", on: desk.mac)
        await again.open()
        #expect(again.text == "half")
    }

    @Test func aCommandLineTakesAPhoneThatOperates() async throws {
        let (desk, task) = try await open(level: .respond)
        task.text = "go on"
        #expect(task.canSend)
        task.text = " !rm -rf build"
        #expect(!task.canSend)
        #expect(task.obstacle?.contains("command") == true)
        await task.send()
        #expect(desk.stub.changes.isEmpty)
        desk.stub.say(.status(.macOffline(since: .now)))
        task.text = "go on"
        try await eventually("nothing to do") { !task.canSend && !task.canStop }
    }

    @Test func stopsWithoutAsking() async throws {
        let (desk, task) = try await open(level: .respond)
        #expect(task.canStop)
        await task.stop()
        #expect(desk.stub.changes == ["POST /runs/r1/cancel"])
        #expect(desk.stub.state.withLock { $0.unlocks } == 0)
    }

    @Test func aPipelineShowsItsSteps() throws {
        let task = try BoardTask(json: row("p", [
            "pipelineId": "x",
            "pipelineRun": [
                "pipelineName": "Ship", "status": "blocked", "active": [], "startedAt": 1,
                "snapshot": [
                    "graph": [
                        "startStepId": "a", "edges": [],
                        "steps": [["id": "a", "name": "Build", "agentProfileId": "p1"], ["id": "b", "name": "Check", "type": "human"], ["id": "c", "name": "Ship", "agentProfileId": "p1"]],
                    ], "profiles": ["p1": ["name": "Builder", "harnessKind": "codex", "harnessLabel": "Codex", "model": "gpt-6"]],
                ],
                "history": [["seq": 1, "stepId": "a", "taskId": "s1", "startedAt": 1, "endedAt": 2, "outcome": "succeeded"], ["seq": 2, "stepId": "c", "taskId": "s2", "startedAt": 3]],
                "blocked": [["stepId": "c", "taskId": "s2", "kind": "handoff-missing", "message": "No handoff"]],
                "humanSteps": [["stepId": "b", "seq": 2, "startedAt": 3, "arrivals": []]],
            ],
        ]))
        let overview = try #require(PipelineOverview(task))
        #expect(overview.steps.map(\.state) == [.done, .review, .blocked("No handoff")])
        #expect(overview.steps.map(\.harness) == ["Codex, gpt-6", nil, "Codex, gpt-6"])
        #expect(overview.steps.map(\.taskId) == ["s1", nil, "s2"])
    }
}
