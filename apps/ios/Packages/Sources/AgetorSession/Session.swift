import AgetorCrypto
import AgetorModels
import Foundation

/// What a session needs to know of a paired Mac, and the key that proves which phone this is.
public struct PairedMac: Sendable {
    public let deviceId: Bytes
    public let corePublicKey: Bytes
    public let linkSecret: Bytes
    public let sessionKey: any SigningKey

    public init(deviceId: Bytes, corePublicKey: Bytes, linkSecret: Bytes, sessionKey: any SigningKey) {
        self.deviceId = deviceId
        self.corePublicKey = corePublicKey
        self.linkSecret = linkSecret
        self.sessionKey = sessionKey
    }
}

public enum SessionError: Error, Equatable {
    /// The Mac is there and doesn't answer: it no longer trusts this phone, or it has another key.
    case unanswered
    /// A frame did not decrypt, or a message was not what its type says.
    case broken
    case updateMac
    case updateApp
    /// The Mac removed this phone.
    case removed
    /// Over for a harmless reason: it was old or idle, the connection went, or the app left the screen.
    case closed
    /// Silence. The Mac may have ended this session without being able to say so.
    case timedOut
    /// The session is fine and one answer took too long.
    case tookTooLong
    /// The Mac refused one message.
    case refused(code: String)
}

public enum SessionEvent: Sendable, Equatable {
    case taskMeta(TaskMetaMessage)
    case taskEvent(TaskEventMessage)
    case global(GlobalEventMessage)
    case snapshotRequired(SnapshotRequiredMessage)
    /// Something from the live view of this name.
    case live(String, LiveUpdate)
    /// Something from the terminal of this name.
    case terminal(String, TerminalUpdate)
    /// Something that was done in the live view or the terminal of this name was refused.
    case refused(String, code: String)
    /// The Mac could not read something this app sent, which is a bug of the app.
    case complaint(code: String)
}

/// One encrypted session with the Mac: the handshake, the proof of the session key, then calls and subscriptions side by side. Anything
/// that does not decrypt or parse ends it.
public actor Session {
    private enum Phase { case new, handshake, binding, open, ended }

    let mailbox: Bytes
    let tag: Bytes
    /// Ends when the session does, with the reason.
    let events: AsyncThrowingStream<SessionEvent, any Error>

    private let relay: RelayConnection
    private let mac: PairedMac
    private let timing: Timing
    private let output: AsyncThrowingStream<SessionEvent, any Error>.Continuation
    private var channel: SecureChannel
    private var phase = Phase.new
    private var opening: CheckedContinuation<HelloMessage, any Error>?
    private var ending: SessionError?
    private var replies: [String: CheckedContinuation<CoreMessage, any Error>] = [:]
    private var counter = 0
    private var clock: Task<Void, Never>?
    private var openedAt = ContinuousClock.now
    private var lastSent = ContinuousClock.now
    private var lastHeard = ContinuousClock.now
    private var lastRekey = ContinuousClock.now
    /// The Mac's clock minus this phone's, in milliseconds.
    private var clockDifference: Int64 = 0
    /// Until when content may be sent to tasks that run without asking, by the Mac's clock.
    public private(set) var unlockedUntil: Int64?

    init(relay: RelayConnection, mailbox: Bytes, mac: PairedMac, timing: Timing) throws {
        self.relay = relay
        self.mailbox = mailbox
        self.mac = mac
        self.timing = timing
        channel = try SecureChannel(.nk, corePublicKey: mac.corePublicKey)
        tag = channel.tag
        (events, output) = AsyncThrowingStream.makeStream(of: SessionEvent.self)
    }

    // MARK: Opening

    /// Shakes hands, proves the session key and returns the Mac's hello.
    func open() async throws -> HelloMessage {
        guard phase == .new else { throw SessionError.closed }
        phase = .handshake
        clock = Task { [weak self, timing] in
            try? await Task.sleep(for: timing.answer)
            guard !Task.isCancelled else { return }
            await self?.checkOpened()
            while !Task.isCancelled {
                try? await Task.sleep(for: min(timing.rekey, timing.idle) / 20)
                await self?.checkAge()
            }
        }
        return try await withCheckedThrowingContinuation { continuation in
            opening = continuation
            do { relay.send(try channel.hello(), tag: tag, to: mailbox) } catch { end(.broken) }
        }
    }

    private func checkOpened() {
        if phase != .open { end(.unanswered) }
    }

    private func checkAge() {
        guard phase == .open else { return }
        let now = ContinuousClock.now
        if now - lastSent > timing.idle || now - openedAt > timing.lifetime { return end(.closed) }
        guard now - lastRekey > timing.rekey || channel.sentSinceRekey >= ProtocolConstants.rekeyMessages else { return }
        lastRekey = now
        do { try channel.rekey().forEach { relay.send($0, tag: tag, to: mailbox) } } catch { end(.broken) }
    }

    /// Takes a frame that carries this session's tag. Returns why the session is over, if it is.
    func receive(_ payload: Bytes) async -> SessionError? {
        do {
            switch phase {
            case .handshake:
                let hash = try channel.finishHandshake(payload)
                phase = .binding
                let signature = try await mac.sessionKey.sign(hash)
                guard phase == .binding else { return ending }
                try transmit(BindingMessage(deviceId: mac.deviceId, sig: signature), id: "binding")
            case .binding, .open:
                let message = try channel.open(payload)
                lastHeard = .now
                if let message { try handle(message) }
            case .new, .ended: break
            }
        } catch {
            end(.broken)
        }
        return ending
    }

    private func handle(_ message: CoreMessage) throws {
        switch (phase, message) {
        case (.binding, .hello(let hello)):
            if let mismatch = Self.mismatch(version: Int(hello.protocolVersion), minimum: Int(hello.minProtocolVersion)) { return end(mismatch) }
            guard hello.deviceId == mac.deviceId else { return end(.broken) }
            phase = .open
            openedAt = .now
            clockDifference = hello.clock - Self.milliseconds()
            opening?.resume(returning: hello)
            opening = nil
        case (_, .error(let error)) where error.id == nil && error.code == "revoked": end(.removed)
        case (.binding, _): end(.broken)
        case (_, .response(let reply)): resolve(reply.id, .success(message))
        case (_, .challengeIssued(let reply)): resolve(reply.id, .success(message))
        case (_, .unlockOk(let reply)): resolve(reply.id, .success(message))
        case (_, .ok(let reply)): resolve(reply.id, .success(message))
        case (_, .error(let error)):
            guard let id = error.id else {
                output.yield(.complaint(code: error.code))
                return
            }
            // No call waits for this one: it is about something that was done in a live view or a terminal.
            if replies[id] == nil { output.yield(.refused(id, code: error.code)) }
            resolve(id, .failure(SessionError.refused(code: error.code)))
        case (_, .taskMeta(let meta)): output.yield(.taskMeta(meta))
        case (_, .taskEvent(let event)): output.yield(.taskEvent(event))
        case (_, .globalEvent(let event)): output.yield(.global(event))
        case (_, .snapshotRequired(let notice)): output.yield(.snapshotRequired(notice))
        case (_, .liveState(let state)): output.yield(.live(state.live, .state(state)))
        case (_, .liveDevices(let devices)): output.yield(.live(devices.live, .devices(devices.systems)))
        case (_, .liveNote(let note)): output.yield(.live(note.live, .note(note.text)))
        case (_, .livePicture(let picture, let bytes)): output.yield(.live(picture.live, .picture(picture, bytes)))
        case (_, .liveOver(let over)): output.yield(.live(over.live, .over(over.reason)))
        case (_, .terminalState(let state)): output.yield(.terminal(state.view, .state(state)))
        case (_, .terminalScreen(let screen)): output.yield(.terminal(screen.view, .screen(screen)))
        case (_, .terminalNote(let note)): output.yield(.terminal(note.view, .note(note.text)))
        case (_, .terminalOver(let over)): output.yield(.terminal(over.view, .over(over.reason)))
        case (_, .hello), (_, .pairingResult), (_, .rekey): end(.broken)
        }
    }

    /// Which side is too old for the other, if one is.
    static func mismatch(
        version: Int, minimum: Int, own: Int = ProtocolConstants.version, oldest: Int = ProtocolConstants.minimumVersion
    ) -> SessionError? {
        if version < oldest { return .updateMac }
        return minimum > own ? .updateApp : nil
    }

    // MARK: Ending

    func end(_ reason: SessionError) {
        guard phase != .ended else { return }
        phase = .ended
        ending = reason
        unlockedUntil = nil
        clock?.cancel()
        opening?.resume(throwing: reason)
        opening = nil
        for reply in replies.values { reply.resume(throwing: reason) }
        replies = [:]
        output.finish(throwing: reason)
    }

    // MARK: Sending

    private func transmit(_ message: some ProtocolMessage, id: String) throws {
        // Checked and sealed before anything is sent: a message that is not allowed leaves the session as it was.
        for frame in try channel.seal(message, id: id) { relay.send(frame, tag: tag, to: mailbox) }
        lastSent = .now
    }

    private func send(_ message: some ProtocolMessage, id: String) throws {
        guard phase == .open else { throw ending ?? .closed }
        try transmit(message, id: id)
    }

    private func nextId() -> String {
        counter += 1
        return "p\(counter)"
    }

    private func resolve(_ id: String, _ result: Result<CoreMessage, any Error>) {
        // An answer that comes after its call gave up has no one waiting.
        replies.removeValue(forKey: id)?.resume(with: result)
    }

    /// Sends a message and waits for the one that answers it. The Mac answers in any order.
    private func exchange(_ message: some ProtocolMessage, id: String) async throws -> CoreMessage {
        let asked = ContinuousClock.now
        let timeout = Task { [timing] in
            while true {
                let silent = max(asked, lastHeard) + timing.request
                let latest = asked + timing.transfer
                if .now >= latest { return resolve(id, .failure(SessionError.tookTooLong)) }
                if .now >= silent { return resolve(id, .failure(SessionError.timedOut)) }
                try await Task.sleep(until: min(silent, latest), clock: .continuous)
            }
        }
        defer { timeout.cancel() }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                replies[id] = continuation
                do { try send(message, id: id) } catch { resolve(id, .failure(error)) }
            }
        } onCancel: {
            Task { await self.resolve(id, .failure(CancellationError())) }
        }
    }

    /// Calls that still wait for their answer.
    var waiting: Int { replies.count }

    func call(_ request: Request) async throws -> Response {
        let id = nextId()
        let answer = try await exchange(
            RequestMessage(
                id: id, method: request.method, path: request.path, query: request.query, body: request.body, idem: request.idem,
                decision: request.decision),
            id: id)
        guard case .response(let response) = answer else { throw wrongAnswer() }
        return try Response(response)
    }

    private func wrongAnswer() -> SessionError {
        end(.broken)
        return .broken
    }

    func registerPush(reference: String, sendKey: Bytes) async throws {
        let id = nextId()
        guard case .ok = try await exchange(PushRegisterMessage(id: id, pushRef: reference, sendKey: sendKey), id: id) else {
            throw wrongAnswer()
        }
    }

    /// Asks the Mac to forget this phone. It ends the session right after its answer.
    func revokeSelf() async throws {
        let id = nextId()
        guard case .ok = try await exchange(RevokeSelfMessage(id: id), id: id) else { throw wrongAnswer() }
    }

    func subscribe(task: String, as name: String, after event: Int64?, maxBytes: Int64) throws {
        try send(SubscribeTaskMessage(sub: name, taskId: task, afterId: event, maxBytes: maxBytes), id: name)
    }

    func subscribeToChanges(as name: String) throws { try send(SubscribeGlobalMessage(sub: name), id: name) }

    func unsubscribe(_ name: String) throws { try send(UnsubscribeMessage(sub: name), id: name) }

    // MARK: The live view

    func openLive(task: String, as name: String) async throws {
        let id = nextId()
        guard case .ok = try await exchange(LiveOpenMessage(id: id, live: name, taskId: task), id: id) else { throw wrongAnswer() }
    }

    func send(_ command: LiveCommand, in name: String) throws {
        switch command {
        case .show(let n, let tab, let width, let height, let scale, let wide):
            try send(LiveShowMessage(live: name, n: n, tab: tab, width: width, height: height, scale: scale, wide: wide), id: name)
        case .drawn(let n): try send(LiveDrawnMessage(live: name, n: n), id: name)
        case .act(let act): try send(LiveActMessage(live: name, act: act), id: name)
        }
    }

    func closeLive(_ name: String) throws { try send(LiveCloseMessage(live: name), id: name) }

    // MARK: The terminal

    func openTerminal(of owner: TerminalOwner, as name: String) async throws {
        let id = nextId()
        guard case .ok = try await exchange(TerminalOpenMessage(id: id, view: name, owner: owner), id: id) else { throw wrongAnswer() }
    }

    func send(_ command: TerminalCommand, in name: String) throws {
        switch command {
        case .show(let tab, let cols, let rows): try send(TerminalShowMessage(view: name, tab: tab, cols: cols, rows: rows), id: name)
        case .drawn(let n): try send(TerminalDrawnMessage(view: name, n: n), id: name)
        case .act(let act): try send(TerminalActMessage(view: name, act: act), id: name)
        }
    }

    func closeTerminal(_ name: String) throws { try send(TerminalCloseMessage(view: name), id: name) }

    // MARK: Decisions

    private static func milliseconds() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

    private var macTime: Int64 { Self.milliseconds() + clockDifference }

    /// The bytes to show and to sign for, fetched from the Mac.
    func challenge(_ target: DecisionTarget) async throws -> Challenge {
        let id = nextId()
        let asked = ContinuousClock.now
        guard case .challengeIssued(let issued) = try await exchange(ChallengeMessage(id: id, target: target), id: id),
            let hash = channel.handshakeHash
        else { throw wrongAnswer() }
        guard Derive.contentHash(issued.contentBytes) == issued.contentHash else { throw DecisionError.contentDiffers }
        return Challenge(target: target, content: issued.contentBytes, macHash: issued.contentHash, value: issued.challenge, session: hash, asked: asked)
    }

    /// Signs what the user saw. `shown` is what the screen drew, and it alone decides which hash goes under the signature.
    func decide(
        _ decision: Decision, comment: String? = nil, nextSteps: [String]? = nil, on challenge: Challenge, shown: Bytes, route: String, with key: any SigningKey
    ) async throws -> SignedDecision {
        var challenge = challenge
        let hash = Derive.contentHash(shown)
        guard hash == challenge.macHash else { throw DecisionError.contentDiffers }
        guard phase == .open, challenge.session == channel.handshakeHash else { throw ending ?? .closed }
        if ContinuousClock.now - challenge.asked > timing.challenge {
            challenge = try await self.challenge(challenge.target)
            guard challenge.macHash == hash else { throw DecisionError.contentDiffers }
        }
        let payload = DecisionPayload(
            deviceId: mac.deviceId, sessionHash: challenge.session, challenge: challenge.value, route: route, target: challenge.target,
            contentHash: hash, decision: decision, comment: comment, nextStepIds: nextSteps, ts: macTime)
        return SignedDecision(payload: payload, sig: try await key.sign(try payload.json.canonicalBytes()))
    }

    /// Lets content through to tasks that run without asking, for ten minutes at most and never longer than this session.
    func unlock(with key: any SigningKey) async throws -> Int64 {
        guard phase == .open, let hash = channel.handshakeHash else { throw ending ?? .closed }
        // Half a minute less than allowed: the two clocks were compared over a network.
        let payload = UnlockPayload(sessionHash: hash, expiresAt: macTime + ProtocolConstants.unlockMaxMilliseconds - 30_000)
        let signature = try await key.sign(try payload.json.canonicalBytes())
        let id = nextId()
        guard case .unlockOk(let answer) = try await exchange(UnlockMessage(id: id, payload: payload, sig: signature), id: id) else {
            throw wrongAnswer()
        }
        unlockedUntil = answer.expiresAt
        return answer.expiresAt
    }
}
