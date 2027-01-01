#if DEBUG
    import AgetorCrypto
    import AgetorModels
    import AgetorSession
    import Foundation

    /// What the demo leaves out because it would crowd it, and what the pictures of every screen need: a plan that can be edited, a
    /// pipeline that is stuck, a second project with texts from outside, and so on. Only a debug build has it (`-demo-full`).
    extension DemoMac {
        /// Makes one chat what the tests of scrolling need: `-demo-chat messages`, with `older` ones that are asked for, `long`, or `command`.
        static func lengthen(_ state: inout State, by kind: String, now: Int64) {
            func add(_ stream: String, _ text: String) {
                state.lastEvent += 1
                state.events["typo", default: []].append(RunEvent(id: state.lastEvent, runId: "typo", taskId: "typo", stream: stream, data: text, ts: now))
            }
            switch kind {
            case "command":
                let lines = (1...60).map { "line \($0)" }.joined(separator: "\\n")
                add("user", "What can you do?")
                add("assistant", greeting)
                add("tool_use", #"{"id":"long","name":"Bash","input":{"command":"bun test"}}"#)
                add("tool_result", "{\"toolUseId\":\"long\",\"content\":\"\(lines)\",\"isError\":false}")
                add("assistant", "All of it passes.")
            case "long":
                add("assistant", (1...80).map { "Part \($0)" }.joined(separator: "\n\n"))
                add("assistant", "All of it is written.")
            default:
                for number in 1...100 {
                    add("assistant", Array(repeating: "It says a little more here.", count: 1 + number % 13).joined(separator: " "))
                    add("assistant", "Message \(number)")
                }
                if kind == "older", let all = state.events["typo"] { (state.older["typo"], state.events["typo"]) = (Array(all.dropLast(30)), Array(all.suffix(30))) }
            }
        }

        static func fill(_ state: inout State, now: Int64) {
            let minute: Int64 = 60_000
            func add(
                _ id: String, _ title: String, _ column: String, harness: String, kind: String, model: String, mode: String, asks: Bool = true, minutes: Int64, _ more: JSONObject = [:],
                says: [(String, String)] = []
            ) {
                state.tasks[id] = task(id, title, column, harness: harness, kind: kind, model: model, mode: mode, asks: asks, now: now, minutes: minutes, more).1
                state.events[id] = says.map { stream, text in
                    state.lastEvent += 1
                    return RunEvent(id: state.lastEvent, runId: id, taskId: id, stream: stream, data: text, ts: now - minutes * minute)
                }
            }

            add(
                "speed", "Make the start page faster", "review", harness: "Cursor", kind: "cursor", model: "Auto", mode: "Plan", minutes: 8,
                [
                    "phone": [
                        "kind": "cursor", "harness": "Cursor", "mode": "Plan only", "model": "Auto", "runsWithoutAsking": false, "runsCommandLines": false, "planApproval": "respond",
                    ],
                    "plans": [["id": "plan-speed", "name": "A faster start page", "content": .string(speedPlan), "status": "pending", "runId": "speed", "createdAt": JSONValue(now - 8 * minute)]],
                ], says: [("user", "The start page takes three seconds. Plan how to make it faster."), ("assistant", "Most of the time goes into the pictures. My plan is below.")])

            var blocked = pipeline(now - 50 * minute).objectValue ?? [:]
            blocked["status"] = "blocked"
            blocked["humanSteps"] = []
            blocked["blocked"] = [["taskId": "test", "stepId": "Test", "kind": "step-failed", "message": "The step failed: 3 of 41 tests don't pass."]]
            add(
                "gifts", "Sell gift cards", "blocked", harness: "Pipeline", kind: "claude-code", model: "Opus 5.6", mode: "Ask", minutes: 18,
                ["pipelineId": "ship", "pipelineRun": .object(blocked)])

            add(
                "banner", "Write a banner for the sale", "ready", harness: "fx", kind: "fx", model: "Sonnet 5.6", mode: "Ask", minutes: 22,
                ["fxRecovery": ["cause": "network", "message": "The connection to the model broke after four tries.", "pausedAt": JSONValue(now - 22 * minute)]],
                says: [("user", "Write a banner for the winter sale."), ("assistant", "I have two ideas. Let me look at last year's first.")])

            add(
                "newsletter", "Send the newsletter on Mondays", "backlog", harness: "Codex", kind: "codex", model: "GPT-6", mode: "Auto", asks: false, minutes: 4,
                ["crewQueuedAt": JSONValue(now - 4 * minute), "runId": nil, "hasOpenableRun": false])

            add(
                "stock", "Hide shoes that are sold out", "running", harness: "OpenCode", kind: "opencode", model: "Sonnet 5.6", mode: "Ask", minutes: 5, ["pendingInteractionCount": 1],
                says: [("user", "Hide shoes that are sold out."), ("assistant", "I need the numbers of the warehouse for that.")])
            state.cards.append([
                "id": "stock-permission", "kind": "fx_permission", "taskId": "stock", "parentTaskId": "stock", "runId": "stock", "createdAt": JSONValue(now - 5 * minute),
                "toolCall": ["title": "curl https://warehouse.example.com/stock", "rawInput": ["command": "curl https://warehouse.example.com/stock"]],
                "options": [["optionId": "once", "name": "Allow once", "kind": "allow_once"], ["optionId": "reject", "name": "Reject", "kind": "reject_once"]], "mode": "ask",
                "harness": "opencode", "allowReason": true,
            ])

            state.tasks["cart"]?["sentFiles"] = [["path": "docs/cart.md", "size": 2100, "sentAt": JSONValue(now)]]
            state.tasks["search"]?["subagents"] = [
                ["id": "s1", "parentKind": "subagent", "agentType": "Explore", "description": "Find every page that lists shoes", "status": "completed", "startedAt": JSONValue(now - 6 * minute)],
                ["id": "s2", "parentKind": "subagent", "agentType": "Tester", "description": "Try the filter on a small screen", "status": "running", "startedAt": JSONValue(now - 2 * minute)],
            ]

            add(
                "logo", "Draw a new logo", "done", harness: "Claude Code", kind: "claude-code", model: "Opus 5.6", mode: "Ask", minutes: 9000, ["archivedAt": JSONValue(now - 8000 * minute)],
                says: [("user", "Draw a new logo."), ("assistant", "Here are three.")])

            // The second project, whose orchestrator read what strangers wrote.
            add(
                "lead-blog", "Blog", "ready", harness: "Claude Code", kind: "claude-code", model: "Opus 5.6", mode: "Ask", minutes: 16, ["crewLeadOf": "blog"],
                says: [("user", "Look at the open issues."), ("assistant", "Two of them are about the search. I'd like to open a pull request for the first.")])
            var blog = DemoSetup.project("blog", "Blog", folders: ["/Users/demo/blog"])
            blog["updatedAt"] = JSONValue(now - 16 * minute)
            blog["autonomy"] = "run"
            blog["outside"] = [
                ["id": "issue-12", "label": "Issue 12: The search finds nothing", "url": "https://github.com/demo/blog/issues/12", "authors": ["mika-reads"]],
                ["id": "issue-15", "label": "Issue 15: Dates are in the wrong order", "url": "https://github.com/demo/blog/issues/15", "authors": ["jo", "sam"]],
            ]
            blog["actions"] = [["id": "open", "taskId": "lead-blog", "kind": "git", "title": "Open a pull request: Find posts by tag", "held": "git", "createdAt": JSONValue(now - 15 * minute)]]
            var old = DemoSetup.project("old", "Old shop", folders: [])
            old["archivedAt"] = 1
            state.setup.projects += [blog, old]

            var work = state.setup.harnesses[0]
            work["id"] = "work"
            work["label"] = "Claude Code (work)"
            work["builtIn"] = false
            work["account"] = "team@example.com"
            work["profileMcpServers"] = true
            state.setup.harnesses.insert(work, at: 1)
        }

        static func fullContent(of target: DecisionTarget) -> JSONValue? {
            switch target {
            case .fxPermission(let task, _):
                [
                    "kind": "fx-permission", "taskId": .string(task), "mode": "Ask",
                    "toolCall": ["title": "curl https://warehouse.example.com/stock", "rawInput": ["command": "curl https://warehouse.example.com/stock"]],
                    "options": [["optionId": "once", "name": "Allow once"], ["optionId": "reject", "name": "Reject"]],
                ]
            case .fxResume(let task):
                ["kind": "fx-resume", "taskId": .string(task), "recovery": ["cause": "network", "message": "The connection to the model broke after four tries.", "pausedAt": 1]]
            // As `CrewAction` in src/shared/crew.ts.
            case .crewAction(let task, let project, let action):
                [
                    "kind": "crew-action", "taskId": .string(task), "crewId": .string(project), "actionId": .string(action), "mode": "Ask", "project": "Blog",
                    "words": [
                        "asker": "The orchestrator", "wants": "push and open a pull request in demo/blog", "because": "this project asks you first",
                        "details": ["Title: Find posts by tag", "Branch: agetor/tags", "Into: main"],
                    ],
                    "action": [
                        "id": .string(action), "taskId": .string(task), "kind": "git", "title": "Open a pull request: Find posts by tag", "text": .string(pullText), "step": nil, "decision": nil, "next": [], "seq": nil,
                        "git": ["act": "open_pull", "dir": "/Users/demo/blog", "repo": "demo/blog", "taskId": "tags", "branch": "agetor/tags", "base": "main", "title": "Find posts by tag", "text": .string(pullText)], "byLead": true, "held": "git",
                        "createdAt": 1,
                    ],
                ]
            case .crewOutside(let task, let project, let text):
                [
                    "kind": "crew-outside", "taskId": .string(task), "crewId": .string(project), "outsideId": .string(text), "project": "Blog",
                    "outside": ["label": "Issue 12: The search finds nothing", "url": "https://github.com/demo/blog/issues/12", "authors": [["name": "mika-reads"]]], "starts": ["Find posts by tag"],
                ]
            default: nil
            }
        }

        private static let pullText = "Every tag of a post is a link now, and opens the list of the posts that have it.\n\nCloses issue 12."
        private static let speedPlan = """
            # A faster start page

            1. Load the pictures below the first screen only when they come into view
            2. Serve them as AVIF, with JPEG for old browsers
            3. Move the reviews out of the first request

            It should take less than a second then.
            """
    }
#endif
