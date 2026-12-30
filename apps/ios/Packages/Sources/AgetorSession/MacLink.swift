import AgetorCrypto
import AgetorModels
import Foundation

public enum LinkStatus: Sendable, Equatable {
    /// On its way to the relay, or shaking hands with the Mac.
    case connecting
    case connected
    /// The relay is reached and the Mac isn't there.
    case macOffline(since: Date)
    /// The Mac is there and doesn't answer this phone: it removed it, or it is no longer the same Mac.
    case unanswered
    case updateMac
    case updateApp
    /// The Mac said that it removed this phone.
    case removed
    case stopped
}

public enum LinkUpdate: Sendable, Equatable {
    case status(LinkStatus)
    case latency(Duration)
    /// A new session. Whatever is on screen may be out of date.
    case hello(HelloMessage)
    case change(JSONValue)
    /// Changes were missed: read the lists again.
    case changesMissed
    case unlocked(until: Int64?)
    case complaint(code: String)
}

public enum TaskUpdate: Sendable, Equatable {
    /// What the events that follow are: a continuation, or the newest part of the history from scratch.
    case meta(ReplayMeta)
    case event(TaskEventMessage)
}

public enum LinkError: Error, Equatable {
    /// Nothing is sent while the Mac is away.
    case macOffline
    case timedOut
    case stopped
    case ended(SessionError)
}

/// The connection to one paired Mac while the app is on screen: it reaches the relay, opens a session when the Mac is there, starts a new
/// one when that ends, and carries calls and subscriptions over from one to the next.
public actor MacLink {
    public nonisolated let updates: AsyncStream<LinkUpdate>
    public private(set) var status = LinkStatus.stopped

    private let mac: PairedMac
    private let relayAddresses: @Sendable () async -> [String]
    private let dialer: any RelayDialer
    private let timing: Timing
    private let output: AsyncStream<LinkUpdate>.Continuation

    private var work: Task<Void, Never>?
    /// How often the app came on screen, so that an end that waits for calls can tell that it is no longer wanted.
    private var starts = 0
    private var relay: RelayConnection?
    /// The mailboxes the relay named so far, and whether the Mac is in them.
    private var present: [Bytes: Bool] = [:]
    private var session: Session?
    private var opened: Session?
    /// Sessions in a row that came to nothing.
    private var failures = 0
    /// Frames in a row that the relay dropped because the Mac's queue is full.
    private var drops = 0
    private var hasOpened = false
    /// Which of the relays the app is at, when there are several.
    private var turn = 0
    private var relays = 1
    private var nextRelay: Task<Void, Never>?
    private var nextSession: Task<Void, Never>?
    private var lastSeen: Date
    private var waiters: [UUID: CheckedContinuation<Session, any Error>] = [:]
    private var calls = 0

    private struct Subscription {
        let task: String
        var after: Int64?
        let maxBytes: Int64
        let output: AsyncStream<TaskUpdate>.Continuation
    }

    private var subscriptions: [String: Subscription] = [:]
    /// The Mac has one live view for each session, and one terminal.
    private let live = Slot<LiveUpdate>(replaced: .over(.replaced))
    private let terminal = Slot<TerminalUpdate>(replaced: .over(.replaced))
    private var counter = 0
    private static let changes = "changes"

    /// `relays`: the one to use, then others that Agetor still runs, where a Mac may be that hasn't moved yet. `lastSeen`: when the Mac was
    /// last there, for "Offline since".
    public init(
        mac: PairedMac, relays: @escaping @Sendable () async -> [String], dialer: any RelayDialer = WebSocketDialer(), timing: Timing = Timing(),
        lastSeen: Date = .now
    ) {
        self.mac = mac
        relayAddresses = relays
        self.dialer = dialer
        self.timing = timing
        self.lastSeen = lastSeen
        (updates, output) = AsyncStream.makeStream(of: LinkUpdate.self)
    }

    // MARK: On and off screen

    public func start() {
        starts += 1
        guard work == nil else { return }
        failures = 0
        drops = 0
        turn = 0
        setStatus(.connecting)
        work = Task { await run() }
    }

    /// Ends the session and the connection. `finishing` first gives calls that wait for their answer that long.
    public func stop(finishing limit: Duration = .zero) async {
        let start = starts
        let deadline = ContinuousClock.now + limit
        while calls > 0, ContinuousClock.now < deadline, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(50)) }
        guard work != nil, starts == start else { return }
        halt(.stopped)
    }

    /// Stops trying: nothing but the user can change this.
    private func halt(_ final: LinkStatus) {
        work?.cancel()
        work = nil
        nextSession?.cancel()
        nextRelay?.cancel()
        relay?.close()
        relay = nil
        present = [:]
        dropSession(.closed)
        setStatus(final)
        failWaiters(.stopped)
    }

    private func setStatus(_ new: LinkStatus) {
        guard status != new else { return }
        status = new
        output.yield(.status(new))
    }

    // MARK: The relay

    private func run() async {
        var lost = 0
        while !Task.isCancelled {
            let began = ContinuousClock.now
            hasOpened = false
            do {
                let addresses = await relayAddresses()
                guard !addresses.isEmpty else { throw RelayError.badAddress }
                relays = addresses.count
                let address = addresses[turn % addresses.count]
                let connection = try RelayConnection(
                    relay: address, keys: Derive.mailboxKeys(linkSecret: mac.linkSecret, now: .now), dialer: dialer, timing: timing)
                guard !Task.isCancelled else { return connection.close() }
                relay = connection
                for try await event in connection.events { await handle(event, on: connection) }
            } catch RelayError.replaced {
                guard !Task.isCancelled else { return }
                return halt(.stopped)
            } catch {}
            guard !Task.isCancelled else { return }
            nextRelay?.cancel()
            // A relay that can't be reached is no reason to stay away from the others.
            if present.isEmpty { turn += 1 }
            relay = nil
            present = [:]
            dropSession(.closed)
            // Looking for the Mac at another relay is no news.
            if case .macOffline = status, relays > 1 {} else { setStatus(.connecting) }
            // A relay that lets the app in and out again counts as one that can't be reached.
            lost = hasOpened || ContinuousClock.now - began > .seconds(60) ? 0 : lost + 1
            try? await Task.sleep(for: timing.retry(after: lost))
        }
    }

    private func handle(_ event: RelayEvent, on connection: RelayConnection) async {
        guard relay === connection else { return }
        switch event {
        case .deliver(_, let tag, let payload):
            // A frame of a session that ended is dropped as it is.
            guard let session, session.tag == tag, let reason = await session.receive(payload) else { return }
            // Here and not only in `listen`: a Mac that says why it ends a session leaves right after, and that must not win.
            await ended(session, reason)
        case .peer(let mailbox, let isPresent):
            present[mailbox] = isPresent
            if isPresent {
                nextRelay?.cancel()
                lastSeen = .now
                // A Mac that joins again may have restarted, and would not know the old session.
                if session?.mailbox == mailbox { dropSession(.closed) }
                if session == nil { openSession(after: .zero) }
            } else {
                if opened != nil { lastSeen = .now }
                if session?.mailbox == mailbox { dropSession(.closed) }
                if present.values.contains(true) {
                    // The Mac is still in the other mailbox.
                    if session == nil { openSession(after: .zero) }
                } else if present.count == connection.mailboxes.count {
                    nextSession?.cancel()
                    if case .macOffline = status {} else { setStatus(.macOffline(since: lastSeen)) }
                    failWaiters(.macOffline)
                    lookElsewhere()
                }
            }
        case .full:
            // The dropped frame leaves a gap that the Mac can't decrypt past.
            if session != nil {
                dropSession(.closed)
                openSession(after: timing.retry(after: drops))
                drops += 1
            }
        case .latency(let time): output.yield(.latency(time))
        }
    }

    private func lookElsewhere() {
        guard relays > 1 else { return }
        nextRelay?.cancel()
        nextRelay = Task {
            try? await Task.sleep(for: timing.otherRelay)
            guard !Task.isCancelled else { return }
            turn += 1
            relay?.close()
        }
    }

    // MARK: Sessions

    private func openSession(after delay: Duration) {
        nextSession?.cancel()
        nextSession = Task {
            if delay > .zero { try? await Task.sleep(for: delay) }
            guard !Task.isCancelled else { return }
            await openSession()
        }
    }

    private func openSession() async {
        guard session == nil, let relay, let mailbox = relay.mailboxes.first(where: { present[$0] == true }) else { return }
        guard let session = try? Session(relay: relay, mailbox: mailbox, mac: mac, timing: timing) else { return setStatus(.unanswered) }
        if status != .unanswered { setStatus(.connecting) }
        self.session = session
        do {
            let hello = try await session.open()
            guard self.session === session else { return }
            opened = session
            hasOpened = true
            failures = 0
            lastSeen = .now
            setStatus(.connected)
            output.yield(.hello(hello))
            Task { await listen(to: session) }
            try await session.subscribeToChanges(as: Self.changes)
            for (name, subscription) in subscriptions {
                try await session.subscribe(task: subscription.task, as: name, after: subscription.after, maxBytes: subscription.maxBytes)
            }
            for waiter in waiters.values { waiter.resume(returning: session) }
            waiters = [:]
        } catch {
            await ended(session, error as? SessionError ?? .broken)
        }
    }

    private func listen(to session: Session) async {
        do {
            for try await event in session.events { take(event) }
        } catch {
            await ended(session, error as? SessionError ?? .broken)
        }
    }

    private func take(_ event: SessionEvent) {
        switch event {
        case .taskMeta(let message): subscriptions[message.sub]?.output.yield(.meta(message.meta))
        case .taskEvent(let message):
            if let id = message.event.id { subscriptions[message.sub]?.after = id }
            subscriptions[message.sub]?.output.yield(.event(message))
        case .global(let message): output.yield(.change(message.event))
        case .snapshotRequired(let message):
            guard message.sub != Self.changes else {
                output.yield(.changesMissed)
                if message.reason != .gap { resubscribe(nil) }
                return
            }
            // The Mac dropped the subscription; it says itself what it can still continue from.
            resubscribe(message.sub)
        case .live(let name, let update):
            live.take(update, for: name)
            if case .over = update { live.end(name) }
        case .terminal(let name, let update):
            terminal.take(update, for: name)
            if case .over = update { terminal.end(name) }
        case .refused(let name, let code):
            live.take(.refused(code: code), for: name)
            terminal.take(.refused(code: code), for: name)
        case .complaint(let code): output.yield(.complaint(code: code))
        }
    }

    private func resubscribe(_ name: String?) {
        guard let session = opened else { return }
        // It fails only with the session, and the next one subscribes again.
        Task {
            guard let name else {
                try? await session.subscribeToChanges(as: Self.changes)
                return
            }
            guard let subscription = subscriptions[name] else { return }
            try? await session.subscribe(task: subscription.task, as: name, after: subscription.after, maxBytes: subscription.maxBytes)
        }
    }

    private func ended(_ session: Session, _ reason: SessionError) async {
        await session.end(reason)
        guard self.session === session else { return }
        dropSession(reason)
        switch reason {
        case .updateMac: halt(.updateMac)
        case .updateApp: halt(.updateApp)
        case .removed: halt(.removed)
        case .closed: openSession(after: .zero)
        default:
            failures += 1
            if failures >= 3 {
                setStatus(.unanswered)
                failWaiters(.ended(reason))
            }
            openSession(after: timing.retry(after: failures))
        }
    }

    private func dropSession(_ reason: SessionError) {
        guard let session else { return }
        self.session = nil
        opened = nil
        live.end()
        terminal.end()
        output.yield(.unlocked(until: nil))
        if status == .connected { setStatus(.connecting) }
        Task { await session.end(reason) }
    }

    private func failWaiters(_ error: LinkError) {
        for waiter in waiters.values { waiter.resume(throwing: error) }
        waiters = [:]
    }

    /// The open session, or the next one if it comes in time.
    private func openedSession(within limit: Duration) async throws -> Session {
        if let opened { return opened }
        switch status {
        case .macOffline: throw LinkError.macOffline
        case .connecting, .connected: break
        case .unanswered: throw LinkError.ended(.unanswered)
        case .updateMac: throw LinkError.ended(.updateMac)
        case .updateApp: throw LinkError.ended(.updateApp)
        case .removed: throw LinkError.ended(.removed)
        case .stopped: throw LinkError.stopped
        }
        let id = UUID()
        let timeout = Task {
            try await Task.sleep(for: limit)
            waiters.removeValue(forKey: id)?.resume(throwing: LinkError.timedOut)
        }
        defer { timeout.cancel() }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { waiters[id] = $0 }
        } onCancel: {
            Task { await self.giveUp(id) }
        }
    }

    private func giveUp(_ id: UUID) { waiters.removeValue(forKey: id)?.resume(throwing: CancellationError()) }

    // MARK: Calls

    /// Sends a call, and sends it again if its session ends or stays silent before the answer: a change keeps its `idem` key, so that the
    /// Mac never does it twice. Throws `APIError` for what the Mac refuses.
    public func call(_ request: Request) async throws -> Response {
        calls += 1
        defer { calls -= 1 }
        let deadline = ContinuousClock.now + timing.call
        while true {
            try Task.checkCancellation()
            let left = deadline - .now
            guard left > .zero else { throw LinkError.timedOut }
            let session = try await openedSession(within: left)
            do {
                let response = try await session.call(request)
                drops = 0
                // Another copy of Agetor is about to take over on the Mac, which hasn't kept this answer.
                // The same call goes to that one; a signature is good for one session only, so a signed call goes back to the screen.
                if response.status == 503, request.decision == nil, (try? response.json())?["code"] == "launches-frozen", deadline - .now > .seconds(1) {
                    try await Task.sleep(for: .seconds(1))
                    continue
                }
                return try response.successful()
            } catch SessionError.tookTooLong {
                throw LinkError.timedOut
            } catch SessionError.timedOut {
                await ended(session, .closed)
            } catch SessionError.closed, SessionError.broken {
                continue
            } catch SessionError.refused(let code) {
                throw APIError(status: 0, code: code, message: "")
            }
        }
    }

    // MARK: Subscriptions

    /// A task's events, from the one after `event`, or the newest `maxBytes` of them. Goes on across sessions until the stream is dropped.
    public func follow(task: String, after event: Int64? = nil, maxBytes: Int64 = 256 * 1024) -> AsyncStream<TaskUpdate> {
        counter += 1
        let name = "t\(counter)"
        let (stream, continuation) = AsyncStream.makeStream(of: TaskUpdate.self)
        subscriptions[name] = Subscription(task: task, after: event, maxBytes: maxBytes, output: continuation)
        continuation.onTermination = { _ in Task { await self.unfollow(name) } }
        resubscribe(name)
        return stream
    }

    private func unfollow(_ name: String) {
        guard subscriptions.removeValue(forKey: name) != nil, let opened else { return }
        Task { try? await opened.unsubscribe(name) }
    }

    // MARK: The live view and the terminal

    /// Opens a task's browser and devices, in place of the view that was open.
    public func openLive(task: String) async throws -> LiveLine {
        try await open(live) { session, name in
            try await session.openLive(task: task, as: name)
        } saying: { session, command, name in
            try await session.send(command, in: name)
        } closing: { session, name in
            try await session.closeLive(name)
        }
    }

    /// Opens the terminals of a task or a project, in place of those that were open.
    public func openTerminal(of owner: TerminalOwner) async throws -> OpenTerminal {
        try await open(terminal) { session, name in
            try await session.openTerminal(of: owner, as: name)
        } saying: { session, command, name in
            try await session.send(command, in: name)
        } closing: { session, name in
            try await session.closeTerminal(name)
        }
    }

    /// It takes the unlock window, so it ends with the session.
    private func open<Update, Command>(
        _ slot: Slot<Update>, asking: @Sendable (Session, String) async throws -> Void, saying: @escaping @Sendable (Session, Command, String) async throws -> Void,
        closing: @escaping @Sendable (Session, String) async throws -> Void
    ) async throws -> Line<Update, Command> {
        let session = try current()
        counter += 1
        let name = "l\(counter)"
        let (line, commands, updates) = Line<Update, Command>.make()
        // The Mac says it too, by a name that nobody listens for any more.
        slot.open?.updates.yield(slot.replaced)
        slot.end()
        slot.open = (name, updates)
        do {
            try await asking(session, name)
        } catch {
            slot.end(name)
            // The Mac may be opening it still.
            try? await closing(session, name)
            switch error {
            case SessionError.refused(let code): throw APIError(status: 0, code: code, message: "")
            case SessionError.timedOut, SessionError.tookTooLong: throw LinkError.timedOut
            default: throw error
            }
        }
        Task {
            // A command that isn't allowed is lost, and the ones after it are sent all the same.
            for await command in commands { try? await saying(session, command, name) }
            try? await closing(session, name)
            ended(name)
        }
        return line
    }

    private func ended(_ name: String) {
        live.end(name)
        terminal.end(name)
    }

    // MARK: Decisions

    /// These belong to one session, and are never carried over to the next.
    private func current() throws -> Session {
        guard let opened else {
            if case .macOffline = status { throw LinkError.macOffline }
            throw LinkError.ended(.closed)
        }
        return opened
    }

    public func challenge(_ target: DecisionTarget) async throws -> Challenge {
        try await openedSession(within: timing.request).challenge(target)
    }

    /// A signed decision for `request`, over what the screen showed.
    public func decide(
        _ decision: Decision, comment: String? = nil, nextSteps: [String]? = nil, on challenge: Challenge, shown: Bytes, for request: Request, with key: any SigningKey
    ) async throws -> Request {
        var request = request
        request.decision = try await current().decide(
            decision, comment: comment, nextSteps: nextSteps, on: challenge, shown: shown, route: request.route, with: key)
        return request
    }

    public func unlock(with key: any SigningKey) async throws {
        let session = try current()
        let until = try await session.unlock(with: key)
        if opened === session { output.yield(.unlocked(until: until)) }
    }

    /// The unlock window ends with its session, so locking starts a new one.
    public func lock() async {
        if let opened { await ended(opened, .closed) }
    }

    public func registerPush(reference: String, sendKey: Bytes) async throws {
        try await openedSession(within: timing.request).registerPush(reference: reference, sendKey: sendKey)
    }

    /// Asks the Mac to forget this phone, if it is there.
    public func revokeSelf() async throws { try await current().revokeSelf() }
}

/// The one thing of its kind that is open, and where its updates go.
private final class Slot<Update: Sendable> {
    var open: (name: String, updates: AsyncStream<Update>.Continuation)?
    /// What one hears that another one took the place of.
    let replaced: Update

    init(replaced: Update) { self.replaced = replaced }

    func take(_ update: Update, for name: String) { if open?.name == name { open?.updates.yield(update) } }

    /// Ends the one of this name, or whichever is open.
    func end(_ name: String? = nil) {
        guard let open, name ?? open.name == open.name else { return }
        open.updates.finish()
        self.open = nil
    }
}
