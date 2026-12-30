import AgetorCrypto
import AgetorModels
import AgetorSession
import CoreGraphics
import Foundation
import Observation

/// The browser and the devices of a task on screen (docs/architecture/live-view.md).
@MainActor @Observable public final class LiveModel: SameObject, Identifiable {
    public enum Phase: Equatable, Sendable {
        case opening, open
        /// It is over, and can be opened again. The words say why, when there is something to say.
        case over(String?)
    }

    public let mac: MacModel
    public let task: String

    public private(set) var phase = Phase.opening
    public private(set) var tabs: [LiveTab] = []
    /// The id of the tab on screen.
    public private(set) var shown: String?
    public private(set) var picture: LivePicture?
    /// What the page waits for.
    public private(set) var ask: LiveAsk?
    /// The keyboard is up. It comes when the user puts the cursor in a field of the page, and leaves with it.
    public var isWriting = false
    /// What there is to open. Nil until the Mac answered.
    public private(set) var systems: [LiveSystem]?
    /// Something to say once.
    public var note: String?

    public var tab: LiveTab? { tabs.first { $0.id == shown } }
    /// Without the unlock window the tab can be looked at and not touched.
    public var isLocked: Bool { !mac.isUnlocked }
    public var isWide: Bool { shown.map(wantsWide) ?? false }

    /// What the user chose, by the tab.
    private var wide: [String: Bool] = [:]
    @ObservationIgnored private var line: LiveLine?
    @ObservationIgnored private var work: Task<Void, Never>?
    @ObservationIgnored private var unlocking: Task<Void, Never>?
    @ObservationIgnored private let canvas = LiveCanvas()
    /// How large the screen has room for it, in points, and its pixels for each.
    @ObservationIgnored private var room: (width: Int64, height: Int64, scale: Int64)?
    /// What the phone asked for last, and its number.
    @ObservationIgnored private var told: LiveCommand?
    @ObservationIgnored private var count: Int64 = 0
    /// A state that doesn't know of this one yet tells of what was before it.
    @ObservationIgnored private var asked: Int64 = 0
    @ObservationIgnored private var state: LiveStateMessage?
    /// The newest picture, also when its tab isn't on screen yet, or not any more.
    @ObservationIgnored private var drawn: (tab: String, picture: LivePicture)?
    @ObservationIgnored private var resizing: Task<Void, Never>?
    /// The tab that a finger is down in.
    @ObservationIgnored private var touched: String?
    @ObservationIgnored private var isTyping = false
    @ObservationIgnored private var touchedAt: ContinuousClock.Instant?
    @ObservationIgnored private var scrolling: Task<Void, Never>?
    /// It rolls by itself, without a finger.
    @ObservationIgnored private var isRolling = false
    @ObservationIgnored private var scrolled = CGPoint.zero
    @ObservationIgnored private var scrolledAt = (x: Int64(0), y: Int64(0))

    public init(task: String, on mac: MacModel) {
        self.task = task
        self.mac = mac
    }

    // MARK: Opening and closing

    public func open() {
        guard work == nil else { return }
        phase = .opening
        work = Task {
            let end = await run()
            // Closed by the user: nobody looks any more.
            guard !Task.isCancelled else { return }
            work = nil
            drop()
            phase = .over(end)
        }
    }

    public func close() {
        work?.cancel()
        work = nil
        unlocking?.cancel()
        drop()
        phase = .over(nil)
    }

    private func drop() {
        line?.close()
        line = nil
        stopScrolling()
        resizing?.cancel()
        (tabs, shown, picture, ask, systems) = ([], nil, nil, nil, nil)
        (told, count, asked, state) = (nil, 0, 0, nil)
        (drawn, touched, isTyping) = (nil, nil, false)
    }

    /// Returns why it ended.
    private func run() async -> String? {
        do {
            if !mac.isUnlocked { try await mac.unlock() }
            try Task.checkCancellation()
            let line = try await openLine()
            guard !Task.isCancelled else {
                line.close()
                return nil
            }
            self.line = line
            phase = .open
            sync()
            await canvas.clear()
            for await update in line.updates {
                if case .over(let reason) = update {
                    return switch reason {
                    case .gone: "Your computer closed it."
                    case .replaced: "It was opened somewhere else in this app."
                    case .failed: "The browser on your computer stopped."
                    }
                }
                await take(update)
                if Task.isCancelled { return nil }
            }
            return Problem.notConnected.text
        } catch {
            return Problem(error).text
        }
    }

    private func openLine() async throws -> LiveLine {
        do { return try await mac.client.openLive(task: task) } catch let error as APIError where error.code == "unlock" {
            // The window just closed.
            mac.unlocked(until: nil)
            try await mac.unlock()
            return try await mac.client.openLive(task: task)
        }
    }

    // MARK: From the Mac

    private func take(_ update: LiveUpdate) async {
        switch update {
        case .state(let state): take(state)
        case .devices(let found): systems = found
        case .note(let text): note = text
        case .picture(let part, let bytes):
            if let picture = await canvas.draw(part, bytes) {
                drawn = (part.tab, picture)
                if part.tab == shown { self.picture = picture }
            }
            // Also when it isn't shown: the Mac waits for this before it sends the next one.
            line?.send(.drawn(part.n))
        case .refused(let code):
            if code == "unlock" { mac.unlocked(until: nil) } else { note = Problem.refused(code: code, message: "").text }
            // Nothing changed over there, so the Mac doesn't say again how it is: what the phone took for done wasn't.
            (told, asked) = (nil, 0)
            if let state { take(state) }
        case .over: break
        }
    }

    private func take(_ state: LiveStateMessage) {
        self.state = state
        tabs = state.tabs
        // The Mac still tells of the tab before the one that the user just chose.
        guard state.shows >= asked else { return }
        if state.shown != shown { turn(to: state.shown) }
        ask = state.ask
        if state.typing != isTyping {
            isTyping = state.typing
            // An agent puts the cursor in fields too.
            if !isTyping { isWriting = false } else if let touchedAt, .now - touchedAt < .seconds(3) { isWriting = true }
        }
        sync()
    }

    private func turn(to tab: String?) {
        shown = tab
        // The Mac doesn't send the picture again of a page that never left its own screen.
        picture = drawn.flatMap { $0.tab == tab ? $0.picture : nil }
        (ask, touched) = (nil, nil)
        (isTyping, isWriting) = (false, false)
        stopScrolling()
    }

    // MARK: What is shown, and how large

    public func resize(to size: CGSize, scale: CGFloat) {
        func points(_ length: CGFloat) -> Int64 { Int64(min(max(100, length.rounded(.down)), 4000)) }
        room = (points(size.width), points(size.height), Int64(min(max(1, scale), 4)))
        resizing?.cancel()
        guard told != nil else { return sync() }
        // A window that is being made larger has a new size with every picture.
        resizing = Task {
            try? await Task.sleep(for: .milliseconds(200))
            if !Task.isCancelled { sync() }
        }
    }

    /// An agent works in its tab as on a computer, so its page isn't made narrow for whoever only has a look.
    private func wantsWide(_ id: String) -> Bool { wide[id] ?? tabs.first { $0.id == id }?.agents ?? false }

    public func toggleWide() {
        guard let shown else { return }
        wide[shown] = !isWide
        sync()
    }

    /// Tells the Mac what this phone wants to see, when that is something new.
    private func sync() {
        guard let line, let room else { return }
        if shown == nil, !isLocked, let last = tabs.last { return select(last.id) }
        // A tab that the Mac turned to by itself has the size of the one before.
        func show(_ n: Int64) -> LiveCommand { .show(n: n, tab: shown, width: room.width, height: room.height, scale: room.scale, wide: isWide) }
        guard show(0) != told else { return }
        told = show(0)
        count += 1
        asked = count
        line.send(show(count))
    }

    public func select(_ id: String) {
        guard id != shown else { return }
        guard mayAct() else { return }
        turn(to: id)
        sync()
    }

    // MARK: What the user does

    /// Asks for the unlock window when it is over. What the user did then isn't done afterwards: the page may be another one.
    private func mayAct() -> Bool {
        guard line != nil else { return false }
        if isLocked { unlock() }
        return !isLocked
    }

    public func unlock() {
        guard unlocking == nil else { return }
        unlocking = Task {
            do throws(Problem) { try await mac.unlock() } catch { note = error.text }
            unlocking = nil
            sync()
        }
    }

    public func act(_ act: LiveAct) {
        guard mayAct() else { return }
        line?.send(.act(act))
    }

    public func tap(x: Int64, y: Int64) {
        guard canPoint, let shown else { return }
        stopScrolling()
        touchedAt = .now
        act(.tap(tab: shown, x: x, y: y))
        guard isTyping, !isWriting else { return }
        // The cursor may have been in this field all the time, with the keyboard put away. The Mac says nothing then.
        Task {
            try? await Task.sleep(for: .milliseconds(600))
            if isTyping { isWriting = true }
        }
    }

    public func touch(_ phase: LiveActTouchPhase, x: Int64, y: Int64) {
        stopScrolling()
        if phase == .down {
            guard canPoint, mayAct() else { return }
            touched = shown
        }
        // One that is down comes up without the unlock window too, or it stays down over there.
        guard let touched, phase == .up || !isLocked else { return }
        line?.send(.act(.touch(tab: touched, phase: phase, x: x, y: y)))
        if phase == .up { self.touched = nil }
    }

    /// A test runs in the tab, or it shows nothing.
    public var canTouch: Bool { tab.map { !$0.watchOnly && $0.problem == nil } ?? false }
    /// Nobody can point at what isn't there yet.
    private var canPoint: Bool { canTouch && picture != nil }

    public func type(_ text: String) {
        guard canTouch, let shown, !text.isEmpty else { return }
        // The most that one message takes, as the Mac counts it.
        var part = "", length = 0
        for character in text {
            let more = String(character).utf16.count
            if length + more > 10_000 {
                act(.text(tab: shown, text: part))
                (part, length) = ("", 0)
            }
            part.append(character)
            length += more
        }
        act(.text(tab: shown, text: part))
    }

    public func press(_ key: LiveKey) {
        guard canTouch, let shown else { return }
        act(.key(tab: shown, key: key))
    }

    /// A button of a device.
    public func press(button: LiveButton) { if let shown { act(.press(tab: shown, button: button)) } }

    public func go(to address: String) {
        let address = address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !address.isEmpty, address.utf16.count <= 4000 else { return }
        if let tab, tab.device == nil, !tab.watchOnly { act(.go(tab: tab.id, address: address)) } else { act(.open(address: address)) }
    }

    public func move(_ to: LiveActMoveTo) { if let shown { act(.move(tab: shown, to: to)) } }
    public func newTab() { act(.open(address: "")) }
    public func close(tab: String) { act(.close(tab: tab)) }
    public func findDevices() {
        guard !isLocked else { return }
        systems = nil
        act(.devices)
    }

    public func answer(_ ask: LiveAsk, accept: Bool, choice: Int? = nil, text: String? = nil) {
        guard ask == self.ask, line != nil else { return }
        guard !isLocked else { return unlock() }
        act(.answer(ask: ask.id, accept: accept, choice: choice.map(Int64.init), text: text))
        self.ask = nil
    }

    // MARK: Scrolling

    private static let step: Duration = .milliseconds(50)

    /// The finger moved this far over the page, in its own points. What comes within a moment is sent together.
    public func scroll(by distance: CGPoint, x: Int64, y: Int64) {
        guard canPoint, mayAct() else { return }
        scrolled.x += distance.x
        scrolled.y += distance.y
        scrolledAt = (x, y)
        guard scrolling == nil else { return }
        scrolling = Task {
            while !Task.isCancelled, flushScroll() { try? await Task.sleep(for: Self.step) }
            if !Task.isCancelled { scrolling = nil }
        }
    }

    /// The finger left with this speed, in points of the page a second: it rolls on and gets slower.
    public func fling(_ speed: CGPoint, x: Int64, y: Int64) {
        guard canPoint, !isLocked, hypot(speed.x, speed.y) > 200 else { return }
        scrolling?.cancel()
        scrolledAt = (x, y)
        isRolling = true
        scrolling = Task {
            var speed = speed
            while !Task.isCancelled, hypot(speed.x, speed.y) > 40 {
                scrolled.x += speed.x * 0.05
                scrolled.y += speed.y * 0.05
                _ = flushScroll()
                speed = CGPoint(x: speed.x * 0.85, y: speed.y * 0.85)
                try? await Task.sleep(for: Self.step)
            }
            if !Task.isCancelled { (scrolling, isRolling) = (nil, false) }
        }
    }

    /// Whether there was something to send. A page scrolls against the finger.
    private func flushScroll() -> Bool {
        let (dx, dy) = (Int64(scrolled.x), Int64(scrolled.y))
        guard let shown, dx != 0 || dy != 0 else { return false }
        scrolled.x -= CGFloat(dx)
        scrolled.y -= CGFloat(dy)
        func most(_ value: Int64) -> Int64 { min(max(-20_000, value), 20_000) }
        act(.scroll(tab: shown, x: scrolledAt.x, y: scrolledAt.y, dx: most(-dx), dy: most(-dy)))
        return true
    }

    /// A finger on a page that rolls stops it. Returns whether it did roll: then that is all the finger was for.
    @discardableResult
    public func stopScrolling() -> Bool {
        defer { (scrolling, isRolling, scrolled) = (nil, false, .zero) }
        scrolling?.cancel()
        return isRolling
    }
}

extension LiveAsk {
    public var id: String {
        switch self {
        case .choose(let id, _), .dialog(let id, _, _, _), .files(let id): id
        }
    }
}
