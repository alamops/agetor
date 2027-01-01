import AgetorCrypto
import AgetorModels
import Testing

@testable import AgetorFeatures

private func event(_ id: Int64, _ stream: String, _ data: String, _ parsed: JSONValue? = nil, run: String = "r1", subagent: String? = nil) -> TaskEvent {
    TaskEvent(event: RunEvent(id: id, runId: run, taskId: "t1", stream: stream, data: data, ts: 1000 * id, subagentId: subagent), parsed: parsed)
}

private func said(_ text: String) -> JSONValue {
    ["kind": "user", "same": .string(text), "lines": [["label": "you›", "text": .string(text), "tone": "user"]]]
}

@Suite struct TranscriptTests {
    @Test func aMessageThatComesTwiceIsShownOnce() {
        let transcript = Transcript([
            event(1, "user", "go on", said("go on")),
            event(2, "assistant", "On it."),
            event(3, "user", "go on\n", said("go on")),
            event(4, "user", "go on", said("go on"), run: "r2"),
        ])
        #expect(transcript.rows.map(\.id.event) == [1, 2, 4])
        #expect(transcript.rows[0].content == .user([.init(label: "you›", text: "go on", tone: .user)]))
        #expect(transcript.rows[1].content == .agent("On it."))
        #expect(transcript.lastId == 4)
    }

    @Test func aResultJoinsItsCall() throws {
        var transcript = Transcript([
            event(1, "tool_use", #"{"id":"a","name":"Bash","input":{"command":"npm test\nnpm run lint"}}"#),
            event(2, "assistant", "Meanwhile."),
            event(3, "tool_result", #"{"toolUseId":"a","content":[{"type":"text","text":"1 failed"}],"isError":true}"#),
            event(4, "tool_result", #"{"toolUseId":"b","content":"of an older call","isError":false}"#),
        ])
        let tool = Transcript.Tool(
            name: "Bash", summary: "npm test", input: ["command": "npm test\nnpm run lint"], result: .init(text: "1 failed", isError: true))
        #expect(transcript.rows.map(\.content) == [.tool(tool), .agent("Meanwhile."), .output("of an older call")])

        // Cursor completes a call where it is.
        transcript.add(event(1, "tool_use", #"{"id":"a","name":"Bash","input":{"command":"bun test"}}"#))
        guard case .tool(let rewritten) = transcript.rows[0].content else {
            Issue.record("no tool")
            return
        }
        #expect(rewritten.summary == "bun test")
        #expect(rewritten.result?.text == "1 failed")
        #expect(transcript.rows.count == 3)
    }

    @Test func theTalkLeavesOutToolsThatAreNotForTheUser() {
        var transcript = Transcript([
            event(1, "tool_result", #"{"toolUseId":"z","content":"of an older call","isError":true}"#),
            event(2, "tool_use", #"{"id":"a","name":"mcp__project_tools__read_task","input":{}}"#),
            event(3, "tool_result", #"{"toolUseId":"a","content":"no such task","isError":true}"#),
            event(4, "tool_use", #"{"id":"b","name":"AskUserQuestion","input":{}}"#),
            event(5, "tool_result", #"{"toolUseId":"b","content":"Red","isError":false}"#),
            event(6, "tool_use", #"{"id":"c","name":"SendUserFile","input":{}}"#, ["kind": "sent-files-request", "request": ["files": ["a.png"]]]),
            event(7, "assistant", "I'll look.\n<project_tools>[…]</project_tools>", ["kind": "tool-block", "text": "I'll look."]),
            event(8, "assistant", "<project_tools>[…]</project_tools>", ["kind": "tool-block", "text": ""]),
            event(9, "user", "…", ["kind": "news", "headlines": ["Answered the orchestrator: read_task"], "answers": true]),
            event(10, "user", "…", ["kind": "news", "headlines": ["Fix the login is done"]]),
            event(11, "stderr", "it broke"),
        ])
        #expect(transcript.rows.map(\.id.event) == [1, 2, 4, 6, 7, 8, 9, 10, 11])
        #expect(transcript.talk.map(\.id.event) == [4, 6, 7, 10, 11])
        #expect(transcript.firstOfTalk == transcript.talk.first?.id)
        guard case .tool(let question) = transcript.talk[0].content else {
            Issue.record("no question")
            return
        }
        #expect(question.result?.text == "Red")
        #expect(transcript.talk[2].content == .agent("I'll look."))
        #expect(transcript.rows[4].content == .agent("I'll look.\n<project_tools>[…]</project_tools>"))

        // A call that is rewritten where it is stays out.
        transcript.add(event(2, "tool_use", #"{"id":"a","name":"mcp__project_tools__read_task","input":{"task":"t2"}}"#))
        #expect(transcript.talk.count == 5)
    }

    @Test func aHandoffStandsBetweenTheWords() {
        let handoff: JSONValue = ["purpose": "", "summary": "All green", "reason": "", "artifacts": ["a.ts"], "openQuestions": []]
        let transcript = Transcript([event(1, "assistant", "raw", ["kind": "handoff", "parts": [["text": "Done."], ["handoff": handoff]]])])
        #expect(
            transcript.rows.map(\.content) == [
                .agent("Done."), .handoff(Handoff(purpose: "", summary: "All green", reason: "", artifacts: ["a.ts"], openQuestions: [])),
            ])
        #expect(Set(transcript.rows.map(\.id)).count == 2)
    }

    @Test func keepsTheNewestListAndShowsNoRowForIt() {
        func list(_ status: JSONValue) -> JSONValue { ["kind": "todo", "progress": ["todos": [["content": "Write it", "status": status]]]] }
        let transcript = Transcript([event(1, "tool_use", "{}", list("in_progress")), event(2, "tool_use", "{}", list("completed"))])
        #expect(transcript.rows.isEmpty)
        #expect(transcript.todo?.items.map(\.status) == [.completed])
    }

    @Test func leavesOutWhatIsNotForTheUser() {
        let transcript = Transcript([
            event(1, "status", "permission-mode: auto", ["kind": "hidden"]),
            event(2, "assistant", "from a subagent", subagent: "s1"),
            event(3, "interaction", "{}"),
            event(4, "status", "crew-task: {}", ["kind": "status", "text": "Write the tests", "taskId": "t2"]),
            event(5, "status", "turn complete"),
            event(6, "user", "news", ["kind": "news", "headlines": ["Fix the login is done"]]),
        ])
        #expect(
            transcript.rows.map(\.content) == [
                .notice("Write the tests", task: "t2"), .notice("turn complete", task: nil), .news(["Fix the login is done"]),
            ])
        #expect(transcript.firstId == 1)
    }

    @Test func anEventIsKeptAsItCame() throws {
        var item = event(7, "tool_result", #"{"toolUseId":"a","content":"cut"}"#, ["kind": "x"])
        item.truncated = Truncation(eventId: 7, fullBytes: 40_000)
        #expect(try TaskEvent(stored: item.stored()) == item)
        let page = try EventPage(json: ["events": [try JSONValue(content: String(decoding: item.stored(), as: UTF8.self)), ["id": 1]], "earliestId": 7, "hasMore": true])
        #expect(page.events == [item])
        #expect(page.hasMore)
    }
}
