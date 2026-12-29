import AgetorCrypto
import Testing

@testable import AgetorModels

@Suite struct ResponseTests {
    private func task(_ id: String, _ extra: String = "") throws -> JSONValue {
        try JSONValue(
            content: #"{"id":"\#(id)","title":"Fix the login","prompt":"p","column":"running","agent":"claude-code","workdir":"/w","taskType":"bug","speed":"off","backlog":[],"plans":[],"hasOpenableRun":true,"pendingInteractionCount":0,"createdAt":1,"updatedAt":2\#(extra)}"#)
    }

    private func delta(snapshot: Bool, tasks: [JSONValue], removed: [String] = [], decorations: JSONValue = [:]) throws -> TaskDelta {
        try TaskDelta(json: [
            "format": "delta", "cursor": "c", "snapshot": .bool(snapshot), "tasks": .array(tasks), "removedIds": .array(removed.map { .string($0) }),
            "decorations": decorations,
        ])
    }

    @Test func aTaskReadsAndWhatIsNewIsIgnored() throws {
        let read = try BoardTask(json: task("t1", #","somethingNew":{"a":1},"branch":null,"todoProgress":{"completed":2,"total":5}"#))
        #expect(read.column == .running)
        #expect(read.taskType == .bug)
        #expect(read.branch == nil)
        #expect(read.todoProgress == TodoCount(completed: 2, total: 5))
    }

    @Test func aWordTheAppDoesNotKnowIsKept() throws {
        var json = try #require(try task("t1").objectValue)
        json["column"] = "paused"
        let read = try BoardTask(json: .object(json))
        #expect(read.column == .unknown("paused"))
        #expect(read.column.rawValue == "paused")
    }

    @Test func aFieldOfAnotherTypeIsNamedInTheError() throws {
        var json = try #require(try task("t1").objectValue)
        json["title"] = 3
        #expect(throws: ParseError("BoardTask.title: expected a string")) { try BoardTask(json: .object(json)) }
        json["title"] = nil
        #expect(throws: ParseError("BoardTask: missing field title")) { try BoardTask(json: .object(json)) }
    }

    @Test func oneUnreadableTaskDoesNotEmptyTheBoard() throws {
        let read = try delta(snapshot: true, tasks: [try task("a"), ["id": "broken"], try task("b")])
        #expect(read.tasks.map(\.id) == ["a", "b"])
        #expect(read.unreadable == 1)
    }

    @Test func aBadItemOfAListThatIsOnlyShownIsLeftOut() throws {
        let read = try BoardTask(json: task("t", #","queuedInputs":[{"id":"q"},{"id":"r","state":"queued","text":"hi","hidden":false}]"#))
        #expect(read.queuedInputs?.map(\.id) == ["r"])
        // A choice that is missing would mislead, so the whole card is refused.
        let card = try JSONValue(content: #"{"kind":"tmux_prompt","id":"p","taskId":"t","runId":"r","paneText":"?","choices":[{"key":"1","label":"Yes"},{"key":"2"}],"createdAt":1}"#)
        #expect(throws: ParseError.self) { try InteractionCard(json: card) }
    }

    @Test func deltasApplyInOrder() throws {
        let first = try delta(snapshot: true, tasks: [try task("a"), try task("b")]).applied(to: [:])
        #expect(first.keys.sorted() == ["a", "b"])

        let second = try delta(
            snapshot: false, tasks: [try task("c")], removed: ["a"],
            decorations: ["b": ["pendingInteractions": 2, "stalledSince": 9], "gone": ["pendingInteractions": 1]]
        ).applied(to: first)
        #expect(second.keys.sorted() == ["b", "c"])
        #expect(second["b"]?.pendingInteractionCount == 2)
        #expect(second["b"]?.stalledSince == 9)

        let third = try delta(snapshot: false, tasks: [], decorations: ["b": ["stalledSince": nil]]).applied(to: second)
        #expect(third["b"]?.stalledSince == nil)
        #expect(third["b"]?.pendingInteractionCount == 2)

        // What a decoration does not name stays, and a removal wins.
        #expect(try delta(snapshot: false, tasks: [], decorations: ["b": ["pendingInteractions": 1]]).applied(to: second)["b"]?.stalledSince == 9)
        #expect(try delta(snapshot: false, tasks: [try task("b")], removed: ["b"]).applied(to: second)["b"] == nil)

        #expect(try delta(snapshot: true, tasks: [try task("z")]).applied(to: third).keys.sorted() == ["z"])
    }

    @Test func theInboxReadsEveryKindOfCard() throws {
        let inbox = try PendingInbox(
            json: JSONValue(
                content: #"""
                    {"cards":[
                      {"kind":"tmux_prompt","id":"p","taskId":"step","runId":"r","paneText":"Run ls?","choices":[{"key":"1","label":"Yes"}],"createdAt":1,"parentTaskId":"pipeline"},
                      {"kind":"fx_permission","id":"f","taskId":"t","runId":"r","createdAt":2,"toolCall":{"title":"ls"},"options":[{"optionId":"a","name":"Allow","kind":"allow_once"}],"mode":"ask","parentTaskId":"t"},
                      {"kind":"ask_questions","id":"q","taskId":"t","runId":"r","questions":[{"question":"Which?","options":[{"label":"Red"}]}],"createdAt":3,"parentTaskId":"t"},
                      {"kind":"from-the-future","id":"x","taskId":"t","parentTaskId":"t"}
                    ],"gates":[{"taskId":"g","taskTitle":"Ship","stepId":"s","seq":4,"startedAt":5,"arrivals":[]}]}
                    """#))
        #expect(inbox.cards.map(\.id) == ["p", "f", "q"])
        #expect(inbox.cards.map(\.parentTaskId) == ["pipeline", "t", "t"])
        #expect(inbox.cards.first?.card.taskId == "step")
        #expect(inbox.unreadable == 1)
        #expect(inbox.gates.first?.seq == 4)
    }

    @Test func globalEvents() throws {
        func event(_ text: String) throws -> GlobalEvent { try GlobalEvent(json: JSONValue(content: text)) }
        #expect(try event(#"{"kind":"tasks-changed","cursor":"c","ts":1}"#) == .tasksChanged(cursor: "c"))
        #expect(try event(#"{"kind":"crew","crewId":"p","ts":1}"#) == .project(id: "p"))
        #expect(
            try event(#"{"kind":"interaction","taskId":"s","runId":"r","state":"pending","interactionId":"i","ts":1,"pipelineParentId":"p"}"#)
                == .interaction(taskId: "s", parentId: "p", id: "i", pending: true))
        #expect(try event(#"{"kind":"column","taskId":"t","column":"review","ts":1}"#) == .task(id: "t", parentId: nil, kind: "column"))
        #expect(try event(#"{"kind":"new","ts":1}"#) == .other("new"))
        #expect(throws: ParseError.self) { try event(#"{"ts":1}"#) }
    }

    @Test func refusals() {
        #expect(APIError(status: 403, body: ["error": "unlock this session first", "code": "unlock"]).code == "unlock")
        #expect(APIError(status: 500, body: nil) == APIError(status: 500, code: "", message: ""))
    }
}
