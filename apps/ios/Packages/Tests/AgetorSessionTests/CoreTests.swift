import AgetorCrypto
import Foundation
import Synchronization
import Testing

@testable import AgetorModels
@testable import AgetorSession

/// The app's session code against a real Agetor core, over a relay. They run when `src/bun/remote/it/companion-host.ts` starts them; it
/// says in `AGETOR_TEST_CORE` where it is.
private let host = ProcessInfo.processInfo.environment["AGETOR_TEST_CORE"].flatMap(URL.init(string:))

@Suite(.enabled(if: host != nil), .serialized, .timeLimit(.minutes(1))) struct CoreTests {
    private struct Device {
        let mac: PairedMac
        let approve: MemoryKey
        let level: String
    }

    private struct Core {
        let relay: String
        let api: URL
        let token: String
        let workdir: String
        let devices: [Device]

        init() async throws {
            let info = try await CoreTests.ask("GET", host!)
            func text(_ json: JSONValue, _ key: String) throws -> String { try #require(json[key]?.stringValue) }
            relay = try text(info, "relay")
            api = try #require(URL(string: try text(info, "api")))
            token = try text(info, "token")
            workdir = try text(info, "workdir")
            let core = try Bytes(hex: try text(info, "corePub"))
            devices = try #require(info["devices"]?.arrayValue).map { json in
                Device(
                    mac: PairedMac(
                        deviceId: try Bytes(hex: try text(json, "id")), corePublicKey: core, linkSecret: try Bytes(hex: try text(json, "linkSecret")),
                        sessionKey: try MemoryKey(rawValue: try Bytes(hex: try text(json, "sessionSecret")))),
                    approve: try MemoryKey(rawValue: try Bytes(hex: try text(json, "approveSecret"))), level: try text(json, "level"))
            }
        }

        /// As the CLI on the Mac would.
        func api(_ method: String, _ path: String, _ body: JSONValue? = nil) async throws -> JSONValue {
            try await CoreTests.ask(method, api.appending(path: path), body, token: token)
        }

        func task(_ prompt: String, agent: String = "claude-code", mode: String? = nil) async throws -> String {
            var body: JSONObject = ["title": "Fix the login", "prompt": .string(prompt), "agent": .string(agent), "workdir": .string(workdir), "isolation": "none"]
            if let mode { body["mode"] = .string(mode) }
            let task = try #require(try await api("POST", "/tasks", .object(body))["id"]?.stringValue)
            _ = try await api("POST", "/tasks/\(task)/start")
            return task
        }
    }

    private static func ask(_ method: String, _ url: URL, _ body: JSONValue? = nil, token: String? = nil) async throws -> JSONValue {
        var request = URLRequest(url: url)
        request.httpMethod = method
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = Data(try body.canonicalBytes())
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        let text = String(decoding: data, as: UTF8.self)
        #expect((response as? HTTPURLResponse)?.statusCode == 200, "\(method) \(url.path()): \(text)")
        return try JSONValue(content: text)
    }

    private func withDevice(_ index: Int, _ body: (Core, MacLink, Device) async throws -> Void) async throws {
        let core = try await Core()
        let device = core.devices[index]
        let link = MacLink(mac: device.mac, relays: { [core.relay] }, dialer: WebSocketDialer())
        await link.start()
        do { try await body(core, link, device) } catch {
            await link.stop()
            throw error
        }
        await link.stop()
    }

    private func card(_ link: MacLink, of task: String) async throws -> InteractionCard {
        var found: InteractionCard?
        try await eventually("a card") {
            found = try PendingInbox(json: try await link.call(.get("/interactions/pending")).json()).cards.first { $0.card.taskId == task }?.card
            return found != nil
        }
        return try #require(found)
    }

    private func waitForEvent(_ link: MacLink, _ task: String, _ isIt: @escaping @Sendable (RunEvent) -> Bool) async throws {
        let seen = Mutex<[RunEvent]>([])
        let updates = await link.follow(task: task)
        let reader = Task {
            for await update in updates { if case .event(let message) = update { seen.withLock { $0.append(message.event) } } }
        }
        defer { reader.cancel() }
        do {
            try await eventually("the event") { seen.withLock { $0.contains(where: isIt) } }
        } catch {
            Issue.record("only \(seen.withLock { $0.map { "\($0.stream): \($0.data.prefix(80))" } })")
        }
    }

    @Test func readsTheBoardAndFollowsATask() async throws {
        try await withDevice(1) { core, link, _ in
            let id = try await core.task("say hello")
            let delta = try TaskDelta(json: try await link.call(.get("/tasks", query: "delta=1")).json())
            #expect(delta.snapshot && delta.unreadable == 0)
            #expect(delta.tasks.contains { $0.id == id && $0.title == "Fix the login" })
            try await waitForEvent(link, id) { $0.stream == "user" && $0.data.contains("say hello") }
            let runs = try TaskRun.list(json: try await link.call(.get("/tasks/\(id)/runs")).json())
            #expect(runs.count == 1)
            await #expect(throws: APIError.self) { try await link.call(.get("/preferences")) }
        }
    }

    @Test func aLiveViewOpensOnceUnlocked() async throws {
        try await withDevice(0) { core, link, device in
            let id = try await core.task("say hello")
            _ = try await link.call(.get("/tasks", query: "delta=1"))
            await #expect(throws: APIError(status: 0, code: "unlock", message: "")) { try await link.openLive(task: id) }
            try await link.unlock(with: device.approve)
            await #expect(throws: APIError(status: 0, code: "gone", message: "")) { try await link.openLive(task: "nothing") }
            let line = try await link.openLive(task: id)
            line.send(.show(n: 1, tab: nil, width: 390, height: 700, scale: 3, wide: false))
            line.send(.act(.open(address: "ftp://example.com")))
            // The runner may have no Chrome, and this needs none.
            var note: String?
            for await update in line.updates {
                if case .note(let text) = update {
                    note = text
                    break
                }
            }
            #expect(note == "Only http and https addresses open here.")
            line.close()
        }
    }

    @Test func aTerminalRunsWhatIsTyped() async throws {
        try await withDevice(2) { core, link, device in
            let id = try await core.task("say hello")
            _ = try await link.call(.get("/tasks", query: "delta=1"))
            await #expect(throws: APIError(status: 0, code: "unlock", message: "")) { try await link.openTerminal(of: .task(id: id)) }
            try await link.unlock(with: device.approve)
            await #expect(throws: APIError(status: 0, code: "gone", message: "")) { try await link.openTerminal(of: .task(id: "nothing")) }
            let line = try await link.openTerminal(of: .task(id: id))
            line.send(.show(tab: nil, cols: 60, rows: 20))
            var isShown = false
            var tab: String?
            for await update in line.updates {
                if tab == nil, case .state(let state) = update, let shown = state.shown {
                    tab = shown
                    line.send(.act(.text(tab: shown, text: "echo $((40 + 2))-shown")))
                    line.send(.act(.key(tab: shown, key: .enter, ctrl: false, alt: false, shift: false)))
                }
                guard case .screen(let screen) = update else { continue }
                line.send(.drawn(screen.n))
                #expect(screen.cols == 60 && screen.rows == 20)
                isShown = screen.lines.contains { $0.runs.contains { $0.text.contains("42-shown") } }
                if isShown { break }
            }
            #expect(isShown)
            line.close()
        }
    }

    @Test func answersAQuestionOnceUnlocked() async throws {
        try await withDevice(1) { core, link, device in
            let id = try await core.task("__agetor_fake_claude_ask__")
            guard case .question(let question) = try await card(link, of: id) else { return #expect(Bool(false), "another card") }
            #expect(question.questions.first?.options.map(\.label) == ["Red", "Green", "Blue"])
            let answer: JSONValue = ["answers": [["selected": ["Green"]]]]
            func send() async throws -> Response {
                try await link.call(.change(.post, "/ask-questions/\(question.id)/answer", body: answer))
            }
            // A Claude task runs without asking unless told otherwise.
            do {
                _ = try await send()
                Issue.record("answered without the unlock")
            } catch let error as APIError {
                #expect(error.code == "unlock")
            }
            try await link.unlock(with: device.approve)
            #expect(try await send().json()["ok"] == true)
            try await waitForEvent(link, id) { $0.data.contains("ask answer") && $0.data.contains("Green") }
            await link.lock()
            let run = try #require(try TaskRun.list(json: try await link.call(.get("/tasks/\(id)/runs")).json()).first)
            await #expect(throws: APIError.self) { try await link.call(.change(.post, "/runs/\(run.id)/input", body: ["line": "go on"])) }
        }
    }

    @Test func allowsACommandOnceWithASignature() async throws {
        try await withDevice(1) { core, link, device in
            _ = try await core.api("PATCH", "/harnesses/fx", ["enabled": true])
            let id = try await core.task("__agetor_fake_fx_permission__", agent: "fx", mode: "auto")
            guard case .permission(let permission) = try await card(link, of: id) else { return #expect(Bool(false), "another card") }
            let once = try #require(permission.options.first { $0.kind == "allow_once" })
            let request = Request.change(.post, "/fx-permissions/\(permission.id)/answer", body: ["optionId": .string(once.optionId)])
            // Never without a signature.
            await #expect(throws: APIError.self) { try await link.call(request) }
            let target = DecisionTarget.fxPermission(taskId: id, permissionId: permission.id)
            let challenge = try await link.challenge(target)
            let shown = try JSONValue(strict: challenge.content)
            #expect(shown["kind"] == "fx-permission")
            let again = Request.change(.post, request.path, body: request.body)
            let signed = try await link.decide(.allowOnce, on: challenge, shown: challenge.content, for: again, with: device.approve)
            _ = try await link.call(signed)
            // The same call again gets the first answer, though its challenge is used up.
            _ = try await link.call(signed)
            // Another signer than the approve key gets nowhere.
            let forged = try await link.decide(.allowOnce, on: challenge, shown: challenge.content, for: .change(.post, request.path, body: request.body), with: MemoryKey())
            await #expect(throws: APIError.self) { try await link.call(forged) }
        }
    }

    @Test func stopsARunWithoutAsking() async throws {
        try await withDevice(1) { core, link, _ in
            let id = try await core.task("__agetor_fake_claude_ask__")
            _ = try await card(link, of: id)
            let run = try #require(try TaskRun.list(json: try await link.call(.get("/tasks/\(id)/runs")).json()).first)
            _ = try await link.call(.change(.post, "/runs/\(run.id)/cancel"))
            try await eventually("the end of the run") {
                try TaskRun.list(json: try await link.call(.get("/tasks/\(id)/runs")).json()).first?.endedAt != nil
            }
        }
    }

    @Test func comesBackAfterTheRelayAndAfterTheMac() async throws {
        try await withDevice(0) { _, link, _ in
            _ = try await link.call(.get("/tasks"))
            for step in ["drop", "restart"] {
                _ = try await Self.ask("POST", host!.appending(path: step))
                var answered = false
                for _ in 0..<100 where !answered {
                    do {
                        _ = try await link.call(.get("/tasks"))
                        answered = true
                    } catch LinkError.macOffline {
                        try await Task.sleep(for: .milliseconds(100))
                    }
                }
                #expect(answered, "after \(step)")
            }
        }
    }

    @Test func pairs() async throws {
        let base = host!
        let qr = try #require(try await Self.ask("POST", base.appending(path: "pair"))["qr"]?.stringValue)
        let invitation = try PairingInvitation(scanned: qr)
        let session = MemoryKey()
        let keys = PairingKeys(session: session, approve: MemoryKey(), pushPublicKey: .random(32))
        let pairing = Pairing(
            invitation: invitation, name: "iPhone", appVersion: "1.0", keys: keys, addresses: Addresses(relay: invitation.relayURL, push: nil),
            dialer: WebSocketDialer())
        let result = try await pairing.run { code in
            _ = try? await Self.ask("POST", base.appending(path: "type"), ["code": .string(code), "level": "respond"])
        }
        #expect(result.level == .respond)
        let mac = PairedMac(deviceId: result.deviceId, corePublicKey: invitation.corePublicKey, linkSecret: result.linkSecret, sessionKey: session)
        let link = MacLink(mac: mac, relays: { [invitation.relayURL] }, dialer: WebSocketDialer())
        await link.start()
        var opened = false
        for await update in link.updates {
            if case .hello(let hello) = update {
                #expect(hello.level == .respond && !hello.routes.isEmpty)
                opened = true
                break
            }
        }
        #expect(opened)
        await link.stop()
    }

    @Test func aWrongCodeThreeTimesEndsThePairing() async throws {
        let base = host!
        let qr = try #require(try await Self.ask("POST", base.appending(path: "pair"))["qr"]?.stringValue)
        let keys = PairingKeys(session: MemoryKey(), approve: MemoryKey(), pushPublicKey: .random(32))
        let invitation = try PairingInvitation(scanned: qr)
        let pairing = Pairing(
            invitation: invitation, name: "iPhone", appVersion: "1.0", keys: keys, addresses: Addresses(relay: invitation.relayURL, push: nil),
            dialer: WebSocketDialer())
        await #expect(throws: PairingError.refused) {
            try await pairing.run { code in
                let wrong = code == "000000" ? "111111" : "000000"
                for _ in 0..<3 { _ = try? await Self.ask("POST", base.appending(path: "type"), ["code": .string(wrong), "level": "respond"]) }
            }
        }
    }

    /// Last, because the phone is gone after it.
    @Test func zHearsThatItWasRemoved() async throws {
        try await withDevice(1) { core, link, device in
            _ = try await link.call(.get("/tasks"))
            _ = try await core.api("DELETE", "/remote-access/devices/\(device.mac.deviceId.hex)")
            try await eventually("being told") { await link.status == .removed }
        }
    }
}
