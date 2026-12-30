import AgetorCrypto
import AgetorModels
import AgetorSession

/// What the screens need of a connection to a Mac. `MacLink` is the real one; the demo has its own.
public protocol MacClient: Sendable {
    var updates: AsyncStream<LinkUpdate> { get }
    func start() async
    func stop(finishing limit: Duration) async
    func call(_ request: Request) async throws -> Response
    func follow(task: String, after event: Int64?, maxBytes: Int64) async -> AsyncStream<TaskUpdate>
    func openLive(task: String) async throws -> LiveLine
    func openTerminal(of owner: TerminalOwner) async throws -> OpenTerminal
    func challenge(_ target: DecisionTarget) async throws -> Challenge
    func decide(
        _ decision: Decision, comment: String?, nextSteps: [String]?, on challenge: Challenge, shown: Bytes, for request: Request, with key: any SigningKey
    ) async throws -> Request
    func unlock(with key: any SigningKey) async throws
    func lock() async
    func registerPush(reference: String, sendKey: Bytes) async throws
    func revokeSelf() async throws
}

extension MacLink: MacClient {}
