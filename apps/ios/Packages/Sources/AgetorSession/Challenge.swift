import AgetorCrypto
import AgetorModels

public enum DecisionError: Error, Equatable {
    /// What the screen showed is not what the Mac wants signed, or no longer. Nothing is signed.
    case contentDiffers
}

/// What the Mac wants shown before a decision, and its one-time value.
public struct Challenge: Sendable, Equatable {
    public let target: DecisionTarget
    /// Canonical JSON. The sheet draws this and nothing else.
    public let content: Bytes
    let macHash: String
    let value: Bytes
    let session: Bytes
    let asked: ContinuousClock.Instant

    init(target: DecisionTarget, content: Bytes, macHash: String, value: Bytes, session: Bytes, asked: ContinuousClock.Instant) {
        self.target = target
        self.content = content
        self.macHash = macHash
        self.value = value
        self.session = session
        self.asked = asked
    }

    /// Without a Mac behind it, for the demo and tests. No session takes it.
    public init(target: DecisionTarget, content: Bytes) {
        self.init(target: target, content: content, macHash: Derive.contentHash(content), value: [], session: [], asked: .now)
    }
}
