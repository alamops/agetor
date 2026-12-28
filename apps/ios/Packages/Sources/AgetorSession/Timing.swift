import AgetorCrypto

/// How long the app waits, and how often it asks. The tests shorten these.
public struct Timing: Sendable {
    public var ping = ProtocolConstants.relayPing
    /// For the relay's welcome, a pong and each step of a handshake.
    public var answer: Duration = .seconds(10)
    /// How long the Mac may be silent while something waits for its answer. A long answer that is arriving is not silence.
    public var request: Duration = .seconds(20)
    /// The longest that one answer may take to arrive.
    public var transfer: Duration = .seconds(180)
    /// How long a call goes on starting new attempts, a reconnect included.
    public var call: Duration = .seconds(45)
    /// The Mac forgets a challenge after 120 seconds. An older one than this is replaced before it is signed.
    public var challenge: Duration = .seconds(90)
    /// How long the Mac may be missing at one relay before the app looks at the next one that Agetor still runs.
    public var otherRelay: Duration = .seconds(10)
    /// The Mac ends a session that heard nothing from this phone for 15 minutes, and says nothing about it. The app starts a new one first.
    public var idle = ProtocolConstants.sessionIdle - .seconds(60)
    public var lifetime = ProtocolConstants.sessionMax - .seconds(300)
    public var rekey = ProtocolConstants.rekeyInterval
    public var firstRetry: Duration = .seconds(1)
    public var lastRetry: Duration = .seconds(30)

    public init() {}

    /// 1, 2, 4… up to 30 seconds, and up to a quarter more, so that many phones don't all come back at once.
    func retry(after failures: Int) -> Duration {
        let doubled = firstRetry * (1 << min(failures, 10))
        return min(doubled, lastRetry) * Double.random(in: 1...1.25)
    }
}
