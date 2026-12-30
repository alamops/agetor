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

/// An open live view of a task's browser and devices (docs/architecture/live-view.md). It belongs to one session: with that, `updates` ends.
public struct LiveLine: Sendable {
    public let updates: AsyncStream<LiveUpdate>
    private let commands: AsyncStream<LiveCommand>.Continuation

    /// The line, and its other end: what the phone says, and what is said to it.
    public static func make() -> (line: LiveLine, commands: AsyncStream<LiveCommand>, updates: AsyncStream<LiveUpdate>.Continuation) {
        let (updates, output) = AsyncStream.makeStream(of: LiveUpdate.self)
        let (commands, input) = AsyncStream.makeStream(of: LiveCommand.self)
        return (LiveLine(updates: updates, commands: input), commands, output)
    }

    private init(updates: AsyncStream<LiveUpdate>, commands: AsyncStream<LiveCommand>.Continuation) {
        self.updates = updates
        self.commands = commands
    }

    /// Everything arrives in the order in which it was sent: a finger that comes up before it went down is another thing.
    public func send(_ command: LiveCommand) { commands.yield(command) }
    public func close() { commands.finish() }
}
