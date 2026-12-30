import AgetorModels

/// What comes over an open terminal.
public enum TerminalUpdate: Sendable, Equatable {
    case state(TerminalStateMessage)
    case screen(TerminalScreenMessage)
    /// Something to say once.
    case note(String)
    /// Something that the user did in it was refused.
    case refused(code: String)
    /// The Mac ended it. Nothing comes after this.
    case over(TerminalOverReason)
}

/// What the phone says in it.
public enum TerminalCommand: Sendable, Equatable {
    /// The terminal to show, and how much of it fits on the phone.
    case show(tab: String?, cols: Int64, rows: Int64)
    /// This screen was taken in. The next ones wait for it.
    case drawn(Int64)
    case act(TerminalAct)
}

/// The open terminals of a task or a project (docs/architecture/phone-terminal.md).
public typealias OpenTerminal = Line<TerminalUpdate, TerminalCommand>
