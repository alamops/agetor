import CoreGraphics

/// A place in a tab.
public struct LivePlace: Equatable, Sendable {
    public let x, y: Int64
}

/// Where the picture of a tab is on the screen, and what a place on the screen is in the tab.
public struct LiveFrame: Equatable, Sendable {
    /// The tab, in its own points.
    public var picture = CGSize.zero { didSet { if picture != oldValue { tidy() } } }
    /// The view that it is drawn in.
    public var room = CGSize.zero { didSet { if room != oldValue { tidy() } } }
    /// How much of the view the keyboard covers.
    public var covered: CGFloat = 0 { didSet { if covered != oldValue { tidy() } } }
    /// 1 is as large as fits.
    public private(set) var zoom: CGFloat = 1
    /// How far the picture is moved from the middle.
    private var offset = CGPoint.zero
    /// Where the user tapped last, in the view: the field that they write in is there, and must not be under the keyboard.
    private var lastTap: CGFloat?

    static let largestZoom: CGFloat = 6

    public init() {}

    /// Points of the screen for each point of the tab.
    public var scale: CGFloat {
        guard picture.width > 0, picture.height > 0 else { return 1 }
        return min(room.width / picture.width, room.height / picture.height) * zoom
    }

    public var rect: CGRect {
        let size = CGSize(width: picture.width * scale, height: picture.height * scale)
        return CGRect(x: (room.width - size.width) / 2 + offset.x, y: (room.height - size.height) / 2 + offset.y - lift, width: size.width, height: size.height)
    }

    /// How far the keyboard moves it up.
    private var lift: CGFloat {
        guard covered > 0, let lastTap else { return 0 }
        return min(max(0, lastTap + 60 - (room.height - covered)), covered)
    }

    /// Nil outside of the picture.
    public func place(_ point: CGPoint) -> LivePlace? {
        let rect = rect
        guard rect.width > 0, rect.contains(point) else { return nil }
        return nearest(point)
    }

    /// For a finger that began on the picture and left it.
    public func nearest(_ point: CGPoint) -> LivePlace {
        let rect = rect
        func value(_ at: CGFloat, _ length: CGFloat) -> Int64 { Int64(min(max(0, at / scale), max(0, length - 1))) }
        return LivePlace(x: value(point.x - rect.minX, picture.width), y: value(point.y - rect.minY, picture.height))
    }

    public mutating func tapped(_ point: CGPoint) { lastTap = point.y + lift }

    /// `factor`: how much larger, around what is under the two fingers.
    public mutating func magnify(by factor: CGFloat, around point: CGPoint) {
        let new = min(max(1, zoom * factor), Self.largestZoom)
        let grown = new / zoom
        // The middle of the picture goes away from the fingers as the picture grows.
        let middle = CGPoint(x: rect.midX, y: rect.midY)
        offset.x += (middle.x - point.x) * (grown - 1)
        offset.y += (middle.y - point.y) * (grown - 1)
        zoom = new
        tidy()
    }

    /// Returns what was too far, for the page itself to move by.
    @discardableResult
    public mutating func move(by distance: CGPoint) -> CGPoint {
        let wanted = CGPoint(x: offset.x + distance.x, y: offset.y + distance.y)
        offset = wanted
        tidy()
        return CGPoint(x: wanted.x - offset.x, y: wanted.y - offset.y)
    }

    public mutating func reset() {
        zoom = 1
        offset = .zero
        lastTap = nil
    }

    /// No edge of the picture comes further in than it has to.
    private mutating func tidy() {
        let reach = CGPoint(x: max(0, picture.width * scale - room.width) / 2, y: max(0, picture.height * scale - room.height) / 2)
        offset.x = min(max(-reach.x, offset.x), reach.x)
        // With the keyboard there, the lower end can come up over it.
        offset.y = min(max(-reach.y - covered, offset.y), reach.y)
    }
}
