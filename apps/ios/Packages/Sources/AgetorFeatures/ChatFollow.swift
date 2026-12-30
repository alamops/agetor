import Foundation

/// Whether a chat stays at its end: it does until the user leaves the end, by scrolling or by opening something long in it.
public struct ChatFollow: Sendable, Equatable {
    /// What a scroll view says of itself.
    public struct Extent: Sendable, Equatable {
        public let content: CGFloat
        /// The part of the screen that shows it: without what the bars and the keyboard cover.
        public let room: CGSize
        public let isAtEnd: Bool

        public init(content: CGFloat, room: CGSize, offset: CGFloat) {
            self.content = content
            self.room = room
            isAtEnd = offset + room.height > content - 60
        }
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
    /// When something was last added. The rows take a moment to get their size, and a picture to load.
    private var grewAt: ContinuousClock.Instant?

    public init(isAtEnd: Bool = true) {
        self.isAtEnd = isAtEnd
        follows = isAtEnd
    }

    /// The way back to the end is offered.
    public var isAway: Bool { !follows && !isAtEnd }

    /// To the end, whatever is on screen: the user asked for it, or wrote something.
    public mutating func go(now: ContinuousClock.Instant = .now) {
        follows = true
        grewAt = now
    }

    /// Something was added. These all say whether to scroll to the end now.
    public mutating func grew(now: ContinuousClock.Instant = .now) -> Bool {
        if isAtEnd { follows = true }
        grewAt = now
        return follows && motion == .still
    }

    public mutating func moved(_ motion: Motion) -> Bool {
        self.motion = motion
        return motion == .still && follows && !isAtEnd
    }

    public mutating func changed(from old: Extent, to new: Extent, now: ContinuousClock.Instant = .now) -> Bool {
        isAtEnd = new.isAtEnd
        if motion == .scrolled { follows = new.isAtEnd }
        guard follows, !new.isAtEnd, motion != .touched else { return false }
        if new.content != old.content {
            // The phone was turned, or something came. Else the user opened something, and reads it.
            if new.room.width != old.room.width || grewAt.map({ now - $0 < .seconds(2) }) ?? false { return motion == .still }
            follows = false
        } else if new.room == old.room, old.isAtEnd {
            // Not by a finger: a tap on the clock, or VoiceOver.
            follows = false
        }
        return false
    }
}
