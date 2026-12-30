import AgetorCrypto
import AgetorModels
import AgetorSession
import AgetorStore
import Foundation
import Synchronization

@testable import AgetorFeatures

/// A Mac that answers what a test tells it to.
final class StubMac: MacClient {
    struct State {
        var answers: [String: JSONValue] = [
            "GET /crews": [], "GET /interactions/pending": ["cards": [], "gates": []],
            "GET /tasks": ["cursor": "c1", "snapshot": true, "tasks": [], "removedIds": [], "decorations": [:]],
        ]
        /// How often an answer is still given, for those that end.
        var times: [String: Int] = [:]
        var refusals: [String: [APIError]] = [:]
        /// Thrown once, after the Mac has taken the call.
        var failures: [String: any Error] = [:]
        /// Seconds by which the Mac's clock is ahead.
        var ahead = 0.0
        var calls: [Request] = []
        var ended = 0
        var followed: [(task: String, after: Int64?)] = []
        var stream: AsyncStream<TaskUpdate>.Continuation?
        var content: JSONValue = [:]
        var signed: [(decision: Decision, comment: String?, shown: Bytes)] = []
        var picked: [[String]] = []
        var unlocks = 0
        /// The user closes the Face ID prompt.
        var refusesUnlock = false
        /// What was said in the live view that is open, and what it hears.
        var live: AsyncStream<LiveUpdate>.Continuation?
        var said: [LiveCommand] = []
        var opened: [String] = []
        /// The same for a terminal.
        var terminal: AsyncStream<TerminalUpdate>.Continuation?
        var typed: [TerminalCommand] = []
        var owners: [TerminalOwner] = []
        var registered: [String] = []
        var refusesRegistration = false
    }

    let updates: AsyncStream<LinkUpdate>
    private let output: AsyncStream<LinkUpdate>.Continuation
    let state = Mutex(State())

    init() { (updates, output) = AsyncStream.makeStream(of: LinkUpdate.self) }

    func say(_ update: LinkUpdate) { output.yield(update) }

    /// What a new session brings.
    /// `routes`: what the Mac takes from this phone, as `POST /tasks`.
    func arrive(level: RemoteLevel = .operate, head: AuditHead? = nil, routes: [String] = []) {
        let offered = routes.map { route in
            let parts = route.split(separator: " ")
            return RemoteRoute(method: HTTPMethod(rawValue: String(parts[0]))!, route: String(parts[1]), level: level, stepUp: .none, rate: .normal)
        }
        say(.status(.connected))
        say(
            .hello(
                HelloMessage(
                    protocolVersion: 1, minProtocolVersion: 1, deviceId: Bytes(repeating: 1, count: 16), level: level, routes: offered, auditHead: head,
                    clock: Int64((Date.now.timeIntervalSince1970 + state.withLock { $0.ahead }) * 1000), macName: "Studio")))
    }

    func answer(_ route: String, _ body: JSONValue, times: Int? = nil) {
        state.withLock {
            $0.answers[route] = body
            $0.times[route] = times
        }
    }
    func fail(_ route: String, _ error: any Error) { state.withLock { $0.failures[route] = error } }
    func refuse(_ route: String, _ code: String, status: Int = 403) {
        state.withLock { $0.refusals[route, default: []].append(APIError(status: status, code: code, message: "")) }
    }
    var changes: [String] { state.withLock { $0.calls.filter { $0.method != .get }.map(\.route) } }
    func calls(of route: String) -> [Request] { state.withLock { $0.calls.filter { $0.route == route } } }

    func start() {}
    func stop(finishing limit: Duration) { say(.status(.stopped)) }

    func call(_ request: Request) throws -> Response {
        try state.withLock { state in
            state.calls.append(request)
            if let failure = state.failures.removeValue(forKey: request.route) { throw failure }
            if state.refusals[request.route]?.isEmpty == false { throw state.refusals[request.route]!.removeFirst() }
            if let left = state.times[request.route] {
                if left == 0 { state.answers[request.route] = nil }
                state.times[request.route] = left - 1
            }
            let body: JSONValue? = state.answers[request.route] ?? (request.method == .get ? Optional.none : ["ok": true])
            guard let body else { throw APIError(status: 404, code: "", message: "not found") }
            return Response(status: 200, contentType: "application/json", body: try body.canonicalBytes())
        }
    }

    func follow(task: String, after event: Int64?, maxBytes: Int64) -> AsyncStream<TaskUpdate> {
        let (stream, continuation) = AsyncStream.makeStream(of: TaskUpdate.self)
        continuation.onTermination = { [weak self] _ in self?.state.withLock { $0.ended += 1 } }
        state.withLock {
            $0.followed.append((task, event))
            $0.stream = continuation
        }
        return stream
    }

    func send(_ update: TaskUpdate) { state.withLock { _ = $0.stream?.yield(update) } }

    func send(_ id: Int64, _ stream: String, _ data: String) {
        send(.event(TaskEventMessage(sub: "s", event: RunEvent(id: id, runId: "r1", taskId: "t1", stream: stream, data: data, ts: id))))
    }

    func openLive(task: String) throws -> LiveLine {
        let (line, commands, updates) = LiveLine.make()
        try state.withLock {
            if $0.refusals["live"]?.isEmpty == false { throw $0.refusals["live"]!.removeFirst() }
            $0.opened.append(task)
            $0.live = updates
        }
        Task {
            for await command in commands { state.withLock { $0.said.append(command) } }
            state.withLock { $0.live = nil }
        }
        return line
    }

    func openTerminal(of owner: TerminalOwner) throws -> OpenTerminal {
        let (line, commands, updates) = OpenTerminal.make()
        try state.withLock {
            if $0.refusals["terminal"]?.isEmpty == false { throw $0.refusals["terminal"]!.removeFirst() }
            $0.owners.append(owner)
            $0.terminal = updates
        }
        Task {
            for await command in commands { state.withLock { $0.typed.append(command) } }
            state.withLock { $0.terminal = nil }
        }
        return line
    }

    func tell(_ update: TerminalUpdate) { state.withLock { _ = $0.terminal?.yield(update) } }
    var typed: [TerminalCommand] { state.withLock { $0.typed } }
    var keys: [TerminalAct] { typed.compactMap { if case .act(let act) = $0 { act } else { nil } } }

    func send(_ update: LiveUpdate) { state.withLock { _ = $0.live?.yield(update) } }
    var said: [LiveCommand] { state.withLock { $0.said } }
    var acts: [LiveAct] { said.compactMap { if case .act(let act) = $0 { act } else { nil } } }

    func challenge(_ target: DecisionTarget) throws -> Challenge {
        try state.withLock { Challenge(target: target, content: try $0.content.canonicalBytes()) }
    }

    func decide(
        _ decision: Decision, comment: String?, nextSteps: [String]?, on challenge: Challenge, shown: Bytes, for request: Request, with key: any SigningKey
    ) throws -> Request {
        guard shown == challenge.content else { throw DecisionError.contentDiffers }
        state.withLock { $0.signed.append((decision, comment, shown))
            if let nextSteps { $0.picked.append(nextSteps) }
        }
        return request
    }

    func unlock(with key: any SigningKey) async throws {
        if state.withLock({ $0.refusesUnlock }) { throw ApprovalError.cancelled }
        _ = try await key.sign([])
        state.withLock { $0.unlocks += 1 }
        say(.unlocked(until: Int64((Date.now.timeIntervalSince1970 + state.withLock { $0.ahead } + 600) * 1000)))
    }

    func lock() { say(.unlocked(until: nil)) }
    func registerPush(reference: String, sendKey: Bytes) throws {
        try state.withLock {
            if $0.refusesRegistration { throw LinkError.timedOut }
            $0.registered.append(reference)
        }
    }
    func revokeSelf() {}
}

/// A task's row as the Mac sends it.
func row(_ id: String = "t1", _ more: JSONObject = [:]) -> JSONValue {
    var row: JSONObject = [
        "id": .string(id), "title": "Fix the login", "prompt": "p", "column": "running", "agent": "claude-code", "workdir": "/Users/a/shop", "taskType": "task", "speed": "off",
        "backlog": [], "plans": [], "hasOpenableRun": true, "pendingInteractionCount": 0, "createdAt": 1, "updatedAt": 10, "runId": "r1",
        "phone": [
            "kind": "claude-code", "harness": "Claude Code", "mode": "Auto", "model": "Opus 5.5", "runsWithoutAsking": true, "runsCommandLines": true,
        ],
    ]
    for entry in more.entries { row[entry.key] = entry.value }
    return .object(row)
}

func board(_ rows: JSONValue..., cursor: String = "c1") -> JSONValue {
    ["cursor": .string(cursor), "snapshot": true, "tasks": .array(rows), "removedIds": [], "decorations": [:]]
}

@MainActor struct Desk {
    let stub = StubMac()
    let store: Store
    let mac: MacModel

    init(folder: URL = .temporaryDirectory.appending(path: UUID().uuidString)) async throws {
        store = try Store(folder: folder, secrets: MemorySecrets())
        let record = MacRecord(
            deviceId: Bytes(repeating: 1, count: 16), name: "Mac", corePublicKey: Bytes(repeating: 2, count: 32), level: .observe, enrollment: nil)
        try await store.save(record)
        mac = MacModel(record: record, client: stub, store: store) { _ in MemoryKey() }
    }
}

struct TimedOut: Error { let what: String }

@MainActor func eventually(_ what: String, _ condition: () throws -> Bool) async throws {
    let end = ContinuousClock.now + .seconds(10)
    while try !condition() {
        guard ContinuousClock.now < end else { throw TimedOut(what: what) }
        try await Task.sleep(for: .milliseconds(5))
    }
}
