import AgetorModels
import AgetorSession
import AgetorStore

/// What went wrong, in the user's words.
public enum Problem: Error, Sendable, Equatable {
    case macOffline
    case notConnected
    case timedOut
    /// The core refused, and says why.
    case refused(code: String, message: String)
    /// What the card asked about is over, or is no longer what the screen showed.
    case changed
    /// The user closed the Face ID prompt. Nothing to say about it.
    case cancelled
    case approval(String)
    case unexpected

    public init(_ error: any Error) {
        self =
            switch error {
            case let problem as Problem: problem
            case let error as APIError:
                switch error.code {
                case "gone", "content-changed", "not-found", "challenge", "no-such-content": .changed
                default: .refused(code: error.code, message: error.message)
                }
            case DecisionError.contentDiffers: .changed
            case LinkError.macOffline: .macOffline
            case LinkError.timedOut: .timedOut
            case is LinkError, is SessionError: .notConnected
            case is CancellationError: .cancelled
            case let error as ApprovalError:
                switch error {
                case .cancelled: .cancelled
                case .notRecognized: .approval("You weren't recognized. If it happens again, unlock your phone with its passcode first.")
                case .unavailable: .approval("Set up Face ID or Touch ID, and allow it for this app in Settings, to approve from this phone.")
                case .keyIsGone: .approval("Pair again to approve from this phone.")
                case .failed: .approval("Your approval couldn't be signed. If Face ID or Touch ID changed on this phone, pair it again.")
                }
            default: .unexpected
            }
    }

    /// Nil when there is nothing to tell.
    public var text: String? {
        switch self {
        case .macOffline: "Your computer is offline. Nothing was sent."
        case .notConnected: "The connection to your computer was lost. Try again."
        case .timedOut: "Your computer didn't answer in time."
        case .changed: "This changed on your computer."
        case .cancelled: nil
        case .approval(let text): text
        case .unexpected: "Something went wrong. Try again."
        case .refused(let code, let message):
            switch code {
            case "level": "This phone may not do that. Pair it again and choose a higher level on your computer."
            case "unlock": "Unlock first, then try again."
            case "rate-limited", "try-again": "That was a lot at once. Wait a moment, then try again."
            case "not-remote", "not-remote-v1": "Do this on your computer."
            case "launches-frozen": "Agetor is restarting on your computer. Try again in a moment."
            default: message.isEmpty ? "Your computer refused that." : "Your computer refused that: \(message)"
            }
        }
    }
}
