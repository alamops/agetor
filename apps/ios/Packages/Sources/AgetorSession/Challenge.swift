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
}
