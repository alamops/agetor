import Foundation

/// Whether a chat stays at its end: it does until the user leaves the end, by scrolling or by opening something long in it.
public struct ChatFollow: Sendable, Equatable {
    /// How the history lies on the screen, all of it from one moment.
    public struct Extent: Sendable, Equatable {
        public let content: CGFloat
        /// The width of the history, and the height down to the field, which stands on the keyboard.
        public let room: CGSize
        /// How much of the history is above the screen.
        public let offset: CGFloat

        public init(content: CGFloat, room: CGSize, offset: CGFloat) {
            self.content = content
            self.room = room
            self.offset = offset
        }

        public var isAtEnd: Bool { offset + room.height > content - 60 }
    }

    public enum Motion: Sendable {
        case still
        /// A finger rests on it.
        case touched
        case scrolled
        /// By this app or by iOS, as after a tap on the clock.
        case animated
    }

    public private(set) var follows: Bool
    public private(set) var isAtEnd: Bool
    public private(set) var motion = Motion.still

    public init(isAtEnd: Bool = true) {
        self.isAtEnd = isAtEnd
        follows = isAtEnd
    }

    /// The way back to the end is offered.
    public var isAway: Bool { !follows && !isAtEnd }

    /// To the end, whatever is on screen: the user asked for it, or wrote something.
    public mutating func go() { follows = true }

    /// The user opened something, and reads it. Whether that takes them away from the end shows when it has its size.
    public mutating func opened() { follows = false }

    /// Something was added. These all say whether to scroll to the end now.
    public mutating func grew() -> Bool {
        if isAtEnd { follows = true }
        return follows && motion == .still
    }

    public mutating func moved(_ motion: Motion) -> Bool {
        self.motion = motion
        return motion == .still && follows && !isAtEnd
    }

    public mutating func changed(from old: Extent, to new: Extent) -> Bool {
        isAtEnd = new.isAtEnd
        if motion == .scrolled {
            follows = isAtEnd
        } else if isAtEnd, new.content <= old.content {
            // What was opened is closed again, or the way back is done.
            follows = true
        }
        guard follows, !isAtEnd, motion != .touched else { return false }
        // Not by a finger: a tap on the clock, or VoiceOver. What is added can push the history a little too, so alone it is no reason.
        if old.isAtEnd, new.room == old.room, new.offset < old.offset - 1, motion == .animated || new.content == old.content { follows = false }
        return follows && motion == .still
    }
}
