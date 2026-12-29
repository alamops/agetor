import AgetorCrypto
import AgetorModels
import Foundation
import Testing

@testable import AgetorFeatures

@Suite struct InboxTests {
    private func tasks(_ rows: JSONValue...) throws -> [String: BoardTask] {
        Dictionary(uniqueKeysWithValues: try rows.map { try BoardTask(json: $0) }.map { ($0.id, $0) })
    }

    private func card(_ id: String, _ task: String, at time: Int64, _ more: JSONObject) -> JSONValue {
        var card: JSONObject = ["id": .string(id), "taskId": .string(task), "parentTaskId": .string(task), "runId": "r", "createdAt": JSONValue(time)]
        for entry in more.entries { card[entry.key] = entry.value }
        return .object(card)
    }

    @Test func whatIsMostUrgentComesFirst() throws {
        let pending = try PendingInbox(json: [
            "cards": [
                card("p", "t1", at: 1, ["kind": "tmux_prompt", "paneText": "Do you want to proceed?", "choices": [["key": "1", "label": "Yes", "phoneAnswer": "once"]]]),
                card("plan", "t2", at: 5, ["kind": "tmux_prompt", "paneText": "Ready?", "choices": [["key": "1", "label": "Yes", "phoneAnswer": "plan-auto"]]]),
                card("q", "t3", at: 9, ["kind": "ask_questions", "questions": [["question": "Which?", "options": [["label": "Red"]]]]]),
                card("new", "t3", at: 9, ["kind": "something-newer"]),
            ],
            "gates": [["taskId": "t4", "taskTitle": "Ship", "stepId": "s", "seq": 2, "startedAt": 3, "arrivals": []]],
        ])
        let inbox = Inbox(
            tasks: try tasks(
                row("t1"), row("t2"), row("t3"), row("t5"), row("t6", ["column": "review", "updatedAt": 5]), row("t7", ["column": "review", "updatedAt": 7]),
                row("t8", ["pipelineParentId": "t4"]), row("t9", ["archivedAt": 3])), pending: pending, projects: [])
        #expect(inbox.needsYou.map(\.id) == ["q", "plan", "p", "gate-t4-s-2"])
        #expect(inbox.needsYou.last?.title == "Ship")
        // A task that waits for the user is not listed again among the running ones, and hidden and archived tasks never.
        #expect(inbox.running.map(\.id) == ["t5"])
        #expect(inbox.review.map(\.id) == ["t7", "t6"])
        #expect(inbox.unreadable == 1)
    }

    @Test func aPlanOfAnAgentThatEndsItsTurnNeedsTheUserToo() throws {
        let plan: JSONValue = ["id": "p1", "content": "# Do it", "status": "pending", "runId": "r1", "createdAt": 4]
        let facts: JSONValue = ["kind": "cursor", "harness": "Cursor", "model": "Auto", "runsWithoutAsking": false, "runsCommandLines": false, "planApproval": "operate"]
        let inbox = Inbox(
            tasks: try tasks(
                row("t1", ["column": "review", "plans": [plan], "phone": facts]),
                // Claude's plan is a card, so its row says nothing.
                row("t2", ["column": "review", "plans": [plan]])), pending: PendingInbox(cards: [], gates: []), projects: [])
        #expect(inbox.needsYou.map(\.id) == ["plan-p1"])
        #expect(inbox.review.map(\.id) == ["t2"])

        // The user wrote on instead, or the task is done. A pipeline's hidden step asks under the name of its pipeline.
        let others = Inbox(
            tasks: try tasks(
                row("t1", ["column": "review", "runId": "r2", "plans": [plan], "phone": facts]), row("t2", ["column": "done", "plans": [plan], "phone": facts]),
                row("s", ["column": "review", "plans": [plan], "phone": facts, "pipelineParentId": "t3"]), row("t3", ["title": "Ship"])),
            pending: PendingInbox(cards: [], gates: []), projects: [])
        #expect(others.needsYou.map(\.taskId) == ["t3"])
        #expect(others.needsYou.first?.title == "Ship")
        guard case .plan(_, of: "s") = others.needsYou.first?.need else {
            Issue.record("the step has the plan")
            return
        }
    }

    @Test func aPauseIsOverWhenTheTaskGoesOn() throws {
        let paused: JSONValue = ["cause": "network", "message": "lost", "pausedAt": 3]
        let inbox = Inbox(
            tasks: try tasks(row("t1", ["fxRecovery": paused]), row("t2", ["column": "ready", "fxRecovery": paused])),
            pending: PendingInbox(cards: [], gates: []), projects: [])
        #expect(inbox.needsYou.map(\.id) == ["paused-t2"])
        #expect(inbox.running.map(\.id) == ["t1"])
    }

    @Test func theBoardIsFilteredByTitleAndProject() throws {
        let rows = try tasks(row("a", ["title": "Café login"]), row("b", ["title": "Docs", "column": "done", "crewId": "p2"]), row("c", ["column": "later"]))
        #expect(Board(rows.values, of: "p2").columns.flatMap(\.tasks).map(\.id) == ["b"] && Board(rows.values, of: "p2", filter: "cafe").columns.flatMap(\.tasks).isEmpty)
        #expect(Board(rows.values, filter: " cafe ").columns.flatMap(\.tasks).map(\.id) == ["a"])
        #expect(Board(rows.values).columns.map(\.title) == ["Backlog", "Ready", "Running", "Blocked", "Review", "Done", "Later"])
    }

    @Test func oneStatusForATask() throws {
        func status(_ more: JSONObject, _ run: RunStatus? = nil) throws -> TaskStatus {
            TaskStatus(try BoardTask(json: row("t", more)), last: run.map { TaskRun(id: "r", status: $0, startedAt: 2000) })
        }
        #expect(try status(["archivedAt": 1, "pendingInteractionCount": 1]) == .archived)
        #expect(try status(["pendingInteractionCount": 1], .running) == .waiting)
        #expect(try status([:], .running) == .running(since: Date(milliseconds: 2000)))
        #expect(try status(["column": "ready"], .failed) == .failed)
        #expect(try status(["column": "review"], .failed) == .review)
        #expect(try status(["column": "ready", "crewQueuedAt": 4]) == .queued)
        #expect(try status(["column": "backlog", "runId": nil]) == .notStarted)
    }

    @Test func whatAnOrchestratorPreparedWaitsForTheUser() throws {
        let project = try Project(json: [
            "id": "p1", "name": "Shop", "folders": [], "leadOff": false, "pausedAt": nil, "autonomy": "propose", "updatedAt": 4, "archivedAt": nil, "actions": [], "outside": 2,
        ])
        let inbox = Inbox(
            tasks: try tasks(
                row("t1", ["column": "backlog", "crewReason": "asked", "updatedAt": 3, "runId": nil, "hasOpenableRun": false]), row("t2", ["column": "backlog"]),
                // It is in line already.
                row("t3", ["column": "backlog", "crewReason": "asked", "crewQueuedAt": 1, "runId": nil, "hasOpenableRun": false]), row("t4", ["column": "review", "crewReason": "asked"])), pending: PendingInbox(cards: [], gates: []), projects: [project])
        #expect(inbox.needsYou.map(\.id) == ["prepared-t1", "outside-p1"])
        #expect(inbox.needsYou.last?.need.ask == "Read 2 texts from outside that you may trust")
    }
}
