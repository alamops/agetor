import AgetorCrypto
import Foundation
import Synchronization
import Testing

@testable import AgetorModels
@testable import AgetorSession

private func withLink(
    _ mac: FakeMac, relays: [String] = ["wss://relay.example.test"], timing: Timing = .quick,
    _ body: (MacLink, Mutex<[LinkUpdate]>.Box) async throws -> Void
) async throws {
    let link = MacLink(mac: mac.paired, relays: { relays }, dialer: mac.dialer(), timing: timing)
    let seen = Mutex<[LinkUpdate]>.Box()
    let listener = Task { for await update in link.updates { seen.add(update) } }
    defer { listener.cancel() }
    await link.start()
    do { try await body(link, seen) } catch {
        await link.stop()
        throw error
    }
    await link.stop()
}

extension Mutex<[LinkUpdate]> {
    final class Box: Sendable {
        private let value = Mutex<[LinkUpdate]>([])
        func add(_ update: LinkUpdate) { value.withLock { $0.append(update) } }
        var all: [LinkUpdate] { value.withLock { $0 } }
        var hellos: Int { all.count { if case .hello = $0 { true } else { false } } }
        func has(_ status: LinkStatus) -> Bool { all.contains(.status(status)) }
    }
}

@Suite struct LinkTests {
    @Test func opensASessionAndCalls() async throws {
        let mac = FakeMac()
        try await withLink(mac) { link, seen in
            let response = try await link.call(.get("/tasks", query: "delta=1"))
            #expect(response.status == 200)
            #expect(await link.status == .connected)
            #expect(await mac.bindings == 1)
            let url = try #require(await mac.urls.first)
            let id = Derive.mailboxId(key: Derive.mailboxKeys(linkSecret: mac.linkSecret, now: .now)[0]).hex
            #expect(url.absoluteString == "wss://relay.example.test/v1/\(id)")
            try await eventually("a latency") { seen.all.contains { if case .latency = $0 { true } else { false } } }
            try await eventually("acknowledgements") { await mac.acknowledged >= 3 }
        }
    }

    @Test func answersInAnyOrderReachTheirCallers() async throws {
        let mac = FakeMac()
        await mac.answer { _ in nil }
        try await withLink(mac) { link, _ in
            async let first = link.call(.get("/a"))
            async let second = link.call(.get("/b"))
            async let third = link.call(.get("/c"))
            try await eventually("three calls") { await mac.requests.count == 3 }
            for request in await mac.requests.reversed() { try await mac.respond(request.id, 200, "\"\(request.path)\"") }
            #expect(try await first.json() == "/a")
            #expect(try await second.json() == "/b")
            #expect(try await third.json() == "/c")
        }
    }

    @Test func refusalsAreThrown() async throws {
        let mac = FakeMac()
        await mac.answer { _ in (403, #"{"error":"unlock first","code":"unlock"}"#) }
        try await withLink(mac) { link, _ in
            await #expect(throws: APIError(status: 403, code: "unlock", message: "unlock first")) { try await link.call(.get("/tasks")) }
        }
    }

    @Test func aLongMessageArrivesWhole() async throws {
        let mac = FakeMac()
        let text = String(repeating: "é", count: 25_000)
        await mac.answer { ($0.body?["line"]?.stringValue == text ? 200 : 400, "\"\(text)\"") }
        try await withLink(mac) { link, _ in
            let response = try await link.call(.change(.post, "/runs/r1/input", body: ["line": .string(text)]))
            #expect(try response.json().stringValue == text)
        }
    }

    @Test func aLongAnswerIsNotSilence() async throws {
        let mac = FakeMac()
        await mac.answer { _ in nil }
        var timing = Timing.quick
        timing.answer = .seconds(1)
        try await withLink(mac, timing: timing) { link, seen in
            async let result = link.call(.get("/tasks/t/files/preview"))
            try await eventually("the call") { await mac.requests.count == 1 }
            let id = try #require(await mac.requests.first).id
            let text = String(repeating: "x", count: 300_000)
            let answer = ResponseMessage(id: id, status: 200, contentType: "application/json", encoding: .utf8, body: "\"\(text)\"")
            // All of it takes longer than the Mac may be silent.
            for frame in try await mac.seal(answer, id: id) {
                try await Task.sleep(for: .milliseconds(250))
                await mac.deliver(frame)
            }
            #expect(try await result.json().stringValue == text)
            #expect(await mac.handshakes == 1 && seen.hellos == 1)
        }
    }

    @Test func anAnswerThatTakesTooLongLeavesTheSessionAlone() async throws {
        let mac = FakeMac()
        var timing = Timing.quick
        timing.transfer = .milliseconds(100)
        await mac.answer { $0.path == "/slow" ? nil : (200, "{}") }
        try await withLink(mac, timing: timing) { link, _ in
            await #expect(throws: LinkError.timedOut) { try await link.call(.get("/slow")) }
            _ = try await link.call(.get("/tasks"))
            #expect(await mac.handshakes == 1)
        }
    }

    @Test func aRequestTheMacWouldRefuseLeavesTheSessionAlone() async throws {
        let mac = FakeMac()
        try await withLink(mac) { link, _ in
            await #expect(throws: ParseError.self) { try await link.call(.get("tasks no slash")) }
            _ = try await link.call(.get("/tasks"))
            #expect(await mac.handshakes == 1)
        }
    }

    // MARK: The live view

    @Test func aLiveViewSpeaksInOrderAndHearsItsOwn() async throws {
        let mac = FakeMac()
        try await withLink(mac) { link, _ in
            _ = try await link.call(.get("/tasks"))
            await #expect(throws: APIError(status: 0, code: "unlock", message: "")) { try await link.openLive(task: "t1") }
            try await link.unlock(with: mac.approveKey)
            let line = try await link.openLive(task: "t1")
            let heard = Mutex<[LiveUpdate]>([])
            let listener = Task { for await update in line.updates { heard.withLock { $0.append(update) } } }

            line.send(.show(n: 1, tab: nil, width: 390, height: 700, scale: 3, wide: false))
            for x in 0..<20 { line.send(.act(.touch(tab: "a", phase: .move, x: Int64(x), y: 1))) }
            // The Mac would refuse it, and so it is not sent.
            line.send(.act(.text(tab: "a", text: "")))
            line.send(.drawn(4))
            try await eventually("all of it") { await mac.live.contains { $0.contains(#""n":4"#) } }
            let said = await mac.live
            let last = try #require(said.last)
            let name = try #require(JSONValue(content: last)["live"]?.stringValue)
            #expect(said.filter { $0.hasPrefix("open") } == ["open t1", "open t1"])
            #expect(said.compactMap { try? JSONValue(content: $0)["act"]?["x"]?.intValue } == Array(Int64(0)..<20))
            #expect(!said.contains { $0.contains(#""text""#) })

            let picture = LivePictureMessage(live: name, tab: "a", n: 1, width: 1, height: 1, across: 1, down: 1, x: 0, y: 0, partWidth: 1, partHeight: 1)
            // A line feed among the bytes is one of them.
            try await mac.send(picture, [10, 0, 10])
            try await mac.send(LiveNoteMessage(live: "another", text: "Not for this one"))
            try await mac.send(ErrorMessage(id: name, code: "rate-limited", message: ""))
            try await mac.send(LiveOverMessage(live: name, reason: .failed))
            await listener.value
            #expect(heard.withLock { $0 } == [.picture(picture, [10, 0, 10]), .refused(code: "rate-limited"), .over(.failed)])
            line.close()
            try await eventually("the close") { await mac.live.count > said.count }
        }
    }

    @Test func aTerminalIsOpenBesideALiveView() async throws {
        let mac = FakeMac()
        try await withLink(mac) { link, _ in
            _ = try await link.call(.get("/tasks"))
            await #expect(throws: APIError(status: 0, code: "unlock", message: "")) { try await link.openTerminal(of: .crew(id: "c1")) }
            try await link.unlock(with: mac.approveKey)
            let live = try await link.openLive(task: "t1")
            let line = try await link.openTerminal(of: .crew(id: "c1"))
            let heard = Mutex<[TerminalUpdate]>([])
            let listener = Task { for await update in line.updates { heard.withLock { $0.append(update) } } }

            line.send(.show(tab: nil, cols: 50, rows: 30))
            for letter in "ls -la" { line.send(.act(.text(tab: "t", text: String(letter)))) }
            line.send(.drawn(4))
            try await eventually("all of it") { await mac.live.contains { $0.contains(#""n":4"#) } }
            let said = await mac.live
            #expect(said.compactMap { try? JSONValue(content: $0)["act"]?["text"]?.stringValue }.joined() == "ls -la")
            let last = try #require(said.last)
            let name = try #require(JSONValue(content: last)["view"]?.stringValue)

            let screen = TerminalScreenMessage(
                view: name, tab: "a", n: 1, cols: 50, rows: 30, fresh: true, first: 0, top: 0, cursor: nil, scrolls: false,
                lines: [TerminalLine(at: 0, wrapped: false, runs: [TerminalRun(text: "$", cells: 1)])])
            try await mac.send(screen)
            try await mac.send(ErrorMessage(id: name, code: "unlock", message: ""))
            try await mac.send(TerminalOverMessage(view: name, reason: .taken))
            await listener.value
            #expect(heard.withLock { $0 } == [.screen(screen), .refused(code: "unlock"), .over(.taken)])
            // The live view goes on.
            live.send(.drawn(9))
            try await eventually("the live view") { await mac.live.contains { $0.contains(#""n":9"#) } }
        }
    }

    @Test func aLiveViewEndsWithItsSession() async throws {
        let mac = FakeMac()
        try await withLink(mac) { link, seen in
            _ = try await link.call(.get("/tasks"))
            try await link.unlock(with: mac.approveKey)
            let first = try await link.openLive(task: "t1")
            let second = try await link.openLive(task: "t2")
            var last: LiveUpdate?
            for await update in first.updates { last = update }
            #expect(last == .over(.replaced))
            await link.lock()
            for await _ in second.updates {}
            try await eventually("the next session") { seen.hellos == 2 }
            #expect(await mac.live.filter { $0.hasPrefix("open") } == ["open t1", "open t2"])
        }
    }

    // MARK: Failing closed

    enum Damage: CaseIterable { case flipped, repeated, swapped, garbage, unknownField }

    @Test(arguments: Damage.allCases) func aDamagedStreamEndsTheSession(_ damage: Damage) async throws {
        let mac = FakeMac()
        try await withLink(mac) { link, seen in
            _ = try await link.call(.get("/tasks"))
            let event = GlobalEventMessage(sub: "changes", event: ["kind": "tasks-changed"])
            var frame = try await mac.seal(event)[0]
            switch damage {
            case .flipped:
                frame[40] ^= 1
                await mac.deliver(frame)
            case .repeated:
                await mac.deliver(frame)
                await mac.deliver(frame)
            case .swapped:
                await mac.deliver(try await mac.seal(event)[0])
                await mac.deliver(frame)
            case .garbage: await mac.deliver(.random(500))
            case .unknownField:
                try await mac.sendRaw(type: "ok", body: #"{"extra":1,"id":"x"}"#)
            }
            try await eventually("a new session") { seen.hellos == 2 }
            _ = try await link.call(.get("/tasks"))
            #expect(await mac.dials == 1)
        }
    }

    @Test func aRedeliveredFrameAndOneOfAnOldSessionAreDropped() async throws {
        let mac = FakeMac()
        try await withLink(mac) { link, seen in
            _ = try await link.call(.get("/tasks"))
            try await mac.send(GlobalEventMessage(sub: "changes", event: ["kind": "column"]))
            await mac.deliver(.random(300), again: true)
            await mac.deliver(.random(300), tag: .random(8))
            try await mac.send(GlobalEventMessage(sub: "changes", event: ["kind": "crew"]))
            try await eventually("both events") { seen.all.contains(.change(["kind": "crew"])) }
            #expect(seen.hellos == 1)
        }
    }

    @Test func aMacWithAnotherKeyIsNeverAccepted() async throws {
        var settings = FakeMac.Settings()
        settings.otherKey = true
        let mac = FakeMac(settings: settings)
        try await withLink(mac, timing: .impatient) { link, _ in
            try await eventually("giving up") { await link.status == .unanswered }
            await #expect(throws: LinkError.ended(.unanswered)) { try await link.call(.get("/tasks")) }
            #expect(await mac.bindings == 0)
        }
    }

    @Test func versionsAreCompared() {
        #expect(Session.mismatch(version: 1, minimum: 1, own: 1, oldest: 1) == nil)
        #expect(Session.mismatch(version: 3, minimum: 1, own: 1, oldest: 1) == nil)
        #expect(Session.mismatch(version: 1, minimum: 1, own: 3, oldest: 2) == .updateMac)
        #expect(Session.mismatch(version: 3, minimum: 2, own: 1, oldest: 1) == .updateApp)
    }

    @Test func aMacThatIsTooNewEndsTheTrying() async throws {
        var settings = FakeMac.Settings()
        settings.protocolVersion = 3
        settings.minimumVersion = 2
        let mac = FakeMac(settings: settings)
        try await withLink(mac) { link, _ in
            try await eventually("the verdict") { await link.status == .updateApp }
            try await Task.sleep(for: .milliseconds(100))
            #expect(await mac.dials == 1)
        }
    }

    @Test func aMacThatRemovedThisPhoneSaysSo() async throws {
        let mac = FakeMac()
        try await withLink(mac) { link, _ in
            _ = try await link.call(.get("/tasks"))
            try await mac.send(ErrorMessage(id: nil, code: "revoked", message: ""))
            await mac.appear(false)
            try await eventually("the end") { await link.status == .removed }
            await #expect(throws: LinkError.ended(.removed)) { try await link.call(.get("/tasks")) }
        }
    }

    // MARK: Coming and going

    @Test func nothingIsSentWhileTheMacIsAway() async throws {
        var settings = FakeMac.Settings()
        settings.present = false
        let mac = FakeMac(settings: settings)
        try await withLink(mac) { link, _ in
            try await eventually("offline") { if case .macOffline = await link.status { true } else { false } }
            await #expect(throws: LinkError.macOffline) { try await link.call(.change(.post, "/runs/r/cancel")) }
            #expect(await mac.handshakes == 0)
            await mac.appear(true)
            _ = try await link.call(waitingFor: .get("/tasks"))
            await mac.appear(false)
            try await eventually("offline again") { if case .macOffline = await link.status { true } else { false } }
        }
    }

    @Test func aChangeIsSentAgainWithTheSameKeyAfterTheConnectionWent() async throws {
        let mac = FakeMac()
        let seen = Mutex(0)
        await mac.answer { _ in
            let isFirst = seen.withLock { $0 += 1; return $0 == 1 }
            return isFirst ? nil : (200, "{}")
        }
        try await withLink(mac) { link, _ in
            async let result = link.call(.change(.post, "/tasks/t/pipeline/cancel"))
            try await eventually("the first try") { await mac.requests.count == 1 }
            await mac.hangUp()
            #expect(try await result.status == 200)
            let keys = await mac.requests.map(\.idem)
            #expect(keys.count == 2 && keys[0] != nil && keys[0] == keys[1])
            #expect(await mac.dials == 2)
        }
    }

    @Test func aSilentSessionIsReplaced() async throws {
        let mac = FakeMac()
        let seen = Mutex(0)
        await mac.answer { _ in
            let isFirst = seen.withLock { $0 += 1; return $0 == 1 }
            return isFirst ? nil : (200, "{}")
        }
        try await withLink(mac, timing: .impatient) { link, _ in
            _ = try await link.call(.get("/tasks"))
            #expect(await mac.handshakes >= 2)
        }
    }

    @Test func waitsForAnotherCopyOfAgetorToTakeOver() async throws {
        let mac = FakeMac()
        let seen = Mutex(0)
        await mac.answer { _ in
            let isFirst = seen.withLock { $0 += 1; return $0 == 1 }
            return isFirst ? (503, #"{"code":"launches-frozen"}"#) : (200, "{}")
        }
        try await withLink(mac) { link, _ in
            _ = try await link.call(.change(.post, "/runs/r/input", body: ["line": "go on"]))
            let keys = await mac.requests.map(\.idem)
            #expect(keys.count == 2 && keys[0] == keys[1])
        }
    }

    @Test func aNewerConnectionOfThisPhoneIsLeftAlone() async throws {
        let mac = FakeMac()
        try await withLink(mac) { link, _ in
            _ = try await link.call(.get("/tasks"))
            await mac.replace()
            try await eventually("stopping") { await link.status == .stopped }
            #expect(await mac.dials == 1)
        }
    }

    @Test func aFrameTheRelayDroppedStartsANewSession() async throws {
        let mac = FakeMac()
        try await withLink(mac) { link, seen in
            _ = try await link.call(.get("/tasks"))
            await mac.sayFull()
            try await eventually("a new session") { seen.hellos == 2 }
        }
    }

    @Test func aRelayThatDoesNotWelcomeIsLeft() async throws {
        var settings = FakeMac.Settings()
        settings.welcomes = false
        let mac = FakeMac(settings: settings)
        try await withLink(mac, timing: .impatient) { link, _ in
            try await eventually("a second try") { await mac.dials >= 2 }
            #expect(await link.status == .connecting)
        }
    }

    @Test func stoppingEndsEverything() async throws {
        let mac = FakeMac()
        try await withLink(mac) { link, _ in
            _ = try await link.call(.get("/tasks"))
            await link.stop()
            await #expect(throws: LinkError.stopped) { try await link.call(.get("/tasks")) }
            await link.start()
            _ = try await link.call(.get("/tasks"))
            #expect(await mac.dials == 2)
        }
    }

    @Test func stoppingCanWaitForAnAnswer() async throws {
        let mac = FakeMac()
        await mac.answer { _ in nil }
        try await withLink(mac) { link, _ in
            async let result = link.call(.change(.post, "/runs/r/cancel"))
            try await eventually("the call") { await mac.requests.count == 1 }
            async let stopped: Void = link.stop(finishing: .seconds(2))
            try await mac.respond(try #require(await mac.requests.first).id, 200, "{}")
            #expect(try await result.status == 200)
            await stopped
            #expect(await link.status == .stopped)
        }
    }

    @Test func comingBackDuringTheEndKeepsTheConnection() async throws {
        let mac = FakeMac()
        await mac.answer { _ in nil }
        try await withLink(mac) { link, seen in
            async let result = link.call(.change(.post, "/runs/r/cancel"))
            try await eventually("the call") { await mac.requests.count == 1 }
            async let stopped: Void = link.stop(finishing: .seconds(5))
            try await Task.sleep(for: .milliseconds(80))
            await link.start()
            try await mac.respond(try #require(await mac.requests.first).id, 200, "{}")
            _ = try await result
            await stopped
            #expect(await link.status == .connected && !seen.has(.stopped))
        }
    }

    @Test func aMacThatLeftOneMailboxIsReachedInTheOther() async throws {
        let mac = FakeMac()
        try await withLink(mac) { link, seen in
            _ = try await link.call(.get("/tasks"))
            await mac.leaveTheMailbox()
            try await eventually("a new session") { seen.hellos == 2 }
            #expect(await mac.dials == 1)
        }
    }

    @Test func looksForTheMacAtTheRelayFromBefore() async throws {
        var settings = FakeMac.Settings()
        settings.relay = "wss://old.example.test"
        let mac = FakeMac(settings: settings)
        var timing = Timing.quick
        timing.otherRelay = .milliseconds(50)
        try await withLink(mac, relays: ["wss://new.example.test", "wss://old.example.test"], timing: timing) { link, seen in
            _ = try await link.call(waitingFor: .get("/tasks"))
            #expect(await mac.urls.map { $0.host() } == ["new.example.test", "old.example.test"])
            // Away is said once, however many relays it takes to find the Mac.
            #expect(seen.all.count { if case .status(.macOffline) = $0 { true } else { false } } == 1)
        }
    }

    @Test func aRelayThatIsDeadIsNoReasonToStayAwayFromTheOthers() async throws {
        var settings = FakeMac.Settings()
        settings.deadRelay = "wss://old.example.test"
        settings.relay = "wss://new.example.test"
        let mac = FakeMac(settings: settings)
        try await withLink(mac, relays: ["wss://old.example.test", "wss://new.example.test"], timing: .impatient) { link, _ in
            _ = try await link.call(waitingFor: .get("/tasks"))
            #expect(await mac.urls.last?.host() == "new.example.test")
        }
    }

    @Test func aRelayThatKeepsClosingIsAskedLessAndLessOften() async throws {
        var settings = FakeMac.Settings()
        settings.present = false
        let mac = FakeMac(settings: settings)
        var timing = Timing.quick
        timing.firstRetry = .milliseconds(20)
        timing.lastRetry = .seconds(10)
        try await withLink(mac, timing: timing) { _, _ in
            let start = ContinuousClock.now
            while await mac.dials < 5 {
                await mac.hangUp()
                try await Task.sleep(for: .milliseconds(5))
            }
            // 40, 80, 160 and 320 milliseconds between them.
            #expect(ContinuousClock.now - start >= .milliseconds(600))
        }
    }

    // MARK: Lifetime

    @Test func keysAreReplacedOnBothSides() async throws {
        let mac = FakeMac()
        var timing = Timing.quick
        timing.answer = .seconds(1)
        timing.rekey = .milliseconds(200)
        try await withLink(mac, timing: timing) { link, _ in
            _ = try await link.call(.get("/tasks"))
            try await mac.rekey()
            try await eventually("the phone's rekey") { await mac.rekeys >= 2 }
            try await mac.rekey()
            _ = try await link.call(.get("/tasks"))
            #expect(await mac.handshakes == 1)
        }
    }

    @Test func anIdleSessionIsReplacedBeforeTheMacDropsIt() async throws {
        let mac = FakeMac()
        var timing = Timing.quick
        timing.answer = .milliseconds(500)
        timing.idle = .milliseconds(300)
        try await withLink(mac, timing: timing) { _, seen in
            try await eventually("a second session") { seen.hellos >= 2 }
        }
    }

    // MARK: Subscriptions

    @Test func aSubscriptionGoesOnWhereItStopped() async throws {
        let mac = FakeMac()
        try await withLink(mac) { link, _ in
            _ = try await link.call(.get("/tasks"))
            let updates = await link.follow(task: "t1")
            try await eventually("the subscription") { await mac.subscriptions.count == 1 }
            let first = try #require(await mac.subscriptions.first)
            #expect(first.afterId == nil && first.maxBytes == 262_144)
            let event = RunEvent(id: 41, runId: "r", taskId: "t1", stream: "stdout", data: "x", ts: 1, subagentId: nil)
            try await mac.send(TaskEventMessage(sub: first.sub, event: event, parsed: nil, truncated: nil))
            for await update in updates {
                guard case .event(let message) = update else { continue }
                #expect(message.event.id == 41)
                break
            }
            await mac.hangUp()
        }
        // `break` dropped the stream, so nothing is asked for again.
        #expect(await mac.subscriptions.count == 1)
    }

    @Test func aFollowedTaskIsAskedForAgainFromItsLastEvent() async throws {
        let mac = FakeMac()
        try await withLink(mac) { link, _ in
            _ = try await link.call(.get("/tasks"))
            let updates = await link.follow(task: "t1", after: 7)
            let got = Mutex<[LinkUpdate]>.Box()
            let reader = Task { for await update in updates { if case .event = update { got.add(.changesMissed) } } }
            defer { reader.cancel() }
            try await eventually("the subscription") { await mac.subscriptions.count == 1 }
            let first = try #require(await mac.subscriptions.first)
            #expect(first.afterId == 7)
            let event = RunEvent(id: 41, runId: "r", taskId: "t1", stream: "stdout", data: "x", ts: 1, subagentId: nil)
            try await mac.send(TaskEventMessage(sub: first.sub, event: event, parsed: nil, truncated: nil))
            try await eventually("the event") { got.all.count == 1 }
            await mac.hangUp()
            try await eventually("the second subscription") { await mac.subscriptions.count == 2 }
            #expect(await mac.subscriptions.last?.afterId == 41)
            try await mac.send(SnapshotRequiredMessage(sub: first.sub, reason: .backpressure))
            try await eventually("the third subscription") { await mac.subscriptions.count == 3 }
        }
    }

    // MARK: Decisions

    @Test func signsOnlyWhatWasShown() async throws {
        let mac = FakeMac()
        try await withLink(mac) { link, _ in
            _ = try await link.call(.get("/tasks"))
            let target = DecisionTarget.plan(taskId: "t", planId: "p")
            let challenge = try await link.challenge(target)
            let request = Request.change(.post, "/tasks/t/plans/p/approve")
            await #expect(throws: DecisionError.contentDiffers) {
                try await link.decide(.approve, on: challenge, shown: Bytes("{\"plan\":2}".utf8), for: request, with: mac.approveKey)
            }
            let signed = try await link.decide(.approve, on: challenge, shown: challenge.content, for: request, with: mac.approveKey)
            let decision = try #require(signed.decision)
            #expect(signed.idem == request.idem)
            #expect(decision.payload.route == "POST /tasks/t/plans/p/approve")
            #expect(decision.payload.sessionHash == (await mac.handshakeHash))
            #expect(decision.payload.target == target)
            #expect(abs(decision.payload.ts - Int64(Date().timeIntervalSince1970 * 1000) - 60_000) < 5_000)
            #expect(ES256.verify(publicKey: mac.approveKey.publicKey, message: try decision.payload.json.canonicalBytes(), signature: decision.sig))

            await mac.hangUp()
            _ = try await link.call(waitingFor: .get("/tasks"))
            await #expect(throws: SessionError.closed) {
                try await link.decide(.approve, on: challenge, shown: challenge.content, for: request, with: mac.approveKey)
            }
        }
    }

    @Test func aSignedCallIsNotRepeatedForAnotherCopyOfAgetor() async throws {
        let mac = FakeMac()
        await mac.answer { $0.path.hasSuffix("/approve") ? (503, #"{"code":"launches-frozen"}"#) : (200, "{}") }
        try await withLink(mac) { link, _ in
            let challenge = try await link.challenge(.plan(taskId: "t", planId: "p"))
            let request = Request.change(.post, "/tasks/t/plans/p/approve")
            let signed = try await link.decide(.approve, on: challenge, shown: challenge.content, for: request, with: mac.approveKey)
            await #expect(throws: APIError(status: 503, code: "launches-frozen", message: "")) { try await link.call(signed) }
            #expect(await mac.requests.count { $0.path == request.path } == 1)
        }
    }

    @Test func anOldChallengeIsReplacedBeforeItIsSigned() async throws {
        let mac = FakeMac()
        var timing = Timing.quick
        timing.challenge = .zero
        try await withLink(mac, timing: timing) { link, _ in
            let challenge = try await link.challenge(.plan(taskId: "t", planId: "p"))
            let request = Request.change(.post, "/tasks/t/plans/p/approve")
            _ = try await link.decide(.approve, on: challenge, shown: challenge.content, for: request, with: mac.approveKey)
            #expect(await mac.challenges == 2)
        }
    }

    @Test func contentThatIsNotWhatTheMacSaysItIsIsNeverShown() async throws {
        var settings = FakeMac.Settings()
        settings.wrongHash = true
        try await withLink(FakeMac(settings: settings)) { link, _ in
            await #expect(throws: DecisionError.contentDiffers) { try await link.challenge(.plan(taskId: "t", planId: "p")) }
        }
    }

    @Test func theUnlockWindowEndsWithLock() async throws {
        let mac = FakeMac()
        try await withLink(mac) { link, seen in
            _ = try await link.call(.get("/tasks"))
            try await link.unlock(with: mac.approveKey)
            let unlock = try #require(await mac.unlocks.first)
            let ahead = unlock.payload.expiresAt - Int64(Date().timeIntervalSince1970 * 1000) - 60_000
            #expect(ahead > 500_000 && ahead <= ProtocolConstants.unlockMaxMilliseconds)
            #expect(ES256.verify(publicKey: mac.approveKey.publicKey, message: try unlock.payload.json.canonicalBytes(), signature: unlock.sig))
            await link.lock()
            try await eventually("a new session") { seen.hellos == 2 }
            #expect(seen.all.contains(.unlocked(until: nil)))
        }
    }
}

extension MacLink {
    /// `call` refuses at once while the Mac is away; a test that just brought it back waits.
    fileprivate func call(waitingFor request: Request) async throws -> Response {
        for _ in 0..<200 {
            do { return try await call(request) } catch LinkError.macOffline { try await Task.sleep(for: .milliseconds(10)) }
        }
        return try await call(request)
    }
}

extension FakeMac {
    func sendRaw(type: String, body: String) throws { try sendEnvelope(AppMessage(type: type, id: "raw", body: Bytes(body.utf8))) }
}
