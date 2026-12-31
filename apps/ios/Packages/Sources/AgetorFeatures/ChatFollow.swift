import Foundation

/// Whether a chat stays at its end: it does until the user leaves the end, by scrolling or by opening something long in it.
public struct ChatFollow: Sendable, Equatable {
    /// How the history lies on the screen, all of it from one moment.
    public struct Extent: Sendable, Equatable {
        public let content: CGFloat
        /// What the user sees of it: below the header, down to the field, which stands on the keyboard.
        public let room: CGSize
        /// How much of the history is above the screen.
        public let offset: CGFloat

        public init(content: CGFloat, room: CGSize, offset: CGFloat) {
            self.content = content
            self.room = room
            self.offset = offset
        }

        /// How far down the user sees.
        var seen: CGFloat { offset + room.height }
        /// How much of the history is under the field.
        private var rest: CGFloat { content - seen }
        /// All of it can be seen at once.
        public var fits: Bool { content <= room.height + 1 }
        /// The last line stands near the field. When much comes at once, iOS goes far past the end and comes back by itself.
        var rests: Bool { !fits && abs(rest) < 60 }
        /// Near enough to go along with what comes.
        public var isAtEnd: Bool { fits || rest < 60 }
        /// It stands further down than it can be scrolled: the space around it was counted twice.
        public var isPastEnd: Bool { !fits && rest < -20 }
        /// The furthest that it can be scrolled.
        public var end: CGFloat { max(0, content - room.height) }
        /// The last line can be read whole: what is under the field is the space below it.
        var showsAll: Bool { rest <= 20 }
        /// It has room, and doesn't begin below the header.
        var isLost: Bool { fits && abs(offset) > 4 }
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
    /// Something came, or the keyboard, and the last line isn't whole on the screen since.
    private var isCovered = false
    /// Then it stands at the top. Nothing may scroll it to the end: iOS adds the space around a short history twice, and that puts it out of sight.
    public private(set) var fits = true
    /// The user opened something and hasn't scrolled since: what they opened stays where it is, and grows down.
    public private(set) var reads = false

    public init(isAtEnd: Bool = true) {
        self.isAtEnd = isAtEnd
        follows = isAtEnd
    }

    /// The way back to the end is offered.
    public var isAway: Bool { !follows && !isAtEnd }

    /// To the end, whatever is on screen: the user asked for it, or wrote something.
    public mutating func go() { (follows, reads) = (true, false) }

    /// The user opened something, and reads it. Whether that takes them away from the end shows when it has its size.
    public mutating func opened() { (follows, reads) = (false, true) }

    /// Something was added. These all say whether to scroll now: to the end, or to the top when it `fits`.
    public mutating func grew() -> Bool {
        if isAtEnd { go() }
        return follows && !fits && motion == .still
    }

    public mutating func moved(_ motion: Motion) -> Bool {
        self.motion = motion
        if motion == .scrolled { reads = false }
        return motion == .still && follows && (!isAtEnd || isCovered)
    }

    public mutating func changed(from old: Extent, to new: Extent) -> Bool {
        isAtEnd = new.isAtEnd
        fits = new.fits
        // How far up the user went, not counting the room that a keyboard leaves, and beyond what comes, or turns out taller or shorter than it was taken for, can push it.
        let up = old.seen - new.seen
        let isUp = up > max(1, abs(new.content - old.content))
        if isAtEnd {
            // What was opened is closed again, or the way back is done.
            if motion == .scrolled || new.content <= old.content { follows = true }
        } else if motion == .scrolled {
            // What comes while a finger is on its way to the end doesn't leave it.
            if isUp || new.content == old.content && up > 0 { follows = false }
        } else if motion != .touched, old.rests, new.room == old.room, isUp || motion == .animated && up > 1 {
            // Not by a finger: a tap on the clock, or VoiceOver.
            follows = false
        }
        if follows { reads = false }
        // The end is near then, so this is all that tells of a line or a row of the keyboard that came last.
        if new.showsAll { isCovered = false } else if follows, new.content > old.content || new.room != old.room { isCovered = true }
        // Scrolling brings a short history back, too, but not from under the reader.
        return motion == .still && (follows && (!isAtEnd || isCovered) || new.isLost && !reads)
    }
}
