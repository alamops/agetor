import AgetorCrypto
import AgetorModels

/// What comes over an open live view.
public enum LiveUpdate: Sendable, Equatable {
    case state(LiveStateMessage)
    case devices([LiveSystem])
    /// Something to say once.
    case note(String)
    case picture(LivePictureMessage, Bytes)
    /// Something that the user did in it was refused.
    case refused(code: String)
    /// The Mac ended it. Nothing comes after this.
    case over(LiveOverReason)
}

/// What the phone says in it.
public enum LiveCommand: Sendable, Equatable {
    /// The tab to show, and how large the phone draws it, in points. Each one has a number, and a state says the newest that it knows of.
    case show(n: Int64, tab: String?, width: Int64, height: Int64, scale: Int64, wide: Bool)
    /// This picture is on the screen, or not wanted any more. The next ones wait for it.
    case drawn(Int64)
    case act(LiveAct)
}

/// An open live view of a task's browser and devices (docs/architecture/live-view.md).
public typealias LiveLine = Line<LiveUpdate, LiveCommand>
