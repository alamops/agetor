/// What a screen has while something of the Mac is open on it: what comes, and what is said. It belongs to one session: with that, `updates` ends.
public struct Line<Update: Sendable, Command: Sendable>: Sendable {
    public let updates: AsyncStream<Update>
    private let commands: AsyncStream<Command>.Continuation

    /// The line, and its other end: what the phone says, and what is said to it.
    public static func make() -> (line: Self, commands: AsyncStream<Command>, updates: AsyncStream<Update>.Continuation) {
        let (updates, output) = AsyncStream.makeStream(of: Update.self)
        let (commands, input) = AsyncStream.makeStream(of: Command.self)
        return (Self(updates: updates, commands: input), commands, output)
    }

    private init(updates: AsyncStream<Update>, commands: AsyncStream<Command>.Continuation) {
        self.updates = updates
        self.commands = commands
    }

    /// Everything arrives in the order in which it was sent: a finger that comes up before it went down is another thing.
    public func send(_ command: Command) { commands.yield(command) }
    public func close() { commands.finish() }
}
