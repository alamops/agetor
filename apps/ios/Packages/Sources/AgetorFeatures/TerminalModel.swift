import AgetorModels
import AgetorSession
import Foundation
import Observation

/// The terminals of a task or a project on screen (docs/architecture/phone-terminal.md).
@MainActor @Observable public final class TerminalModel: SameObject, Identifiable {
    public enum Phase: Equatable, Sendable {
        case opening, open
        /// It is over, and can be opened again. The words say why, when there is something to say.
        case over(String?)
    }

    public let mac: MacModel
    public let owner: TerminalOwner

    public private(set) var phase = Phase.opening
    public private(set) var tabs: [TerminalTab] = []
    /// The id of the terminal on screen.
    public private(set) var shown: String?
    /// The folders in which a new one can start, when there is a choice.
    public private(set) var places: [TerminalPlace] = []
    public private(set) var screen: TerminalScreen?
    /// The keyboard is up.
    public var isWriting = false
    /// These count for the next key, as when they are held down.
    public var ctrl = false
    public var alt = false
    /// There is no terminal, and none is on its way.
    public private(set) var isEmpty = false
    /// Something to say once.
    public var note: String?

    public var tab: TerminalTab? { tabs.first { $0.id == shown } }
    /// Without the unlock window the terminal can be looked at, and nothing be typed.
    public var isLocked: Bool { !mac.isUnlocked }

    @ObservationIgnored private var line: OpenTerminal?
    @ObservationIgnored private var work: Task<Void, Never>?
    @ObservationIgnored private var unlocking: Task<Void, Never>?
    /// How many columns and lines the screen has room for.
    @ObservationIgnored private var room: (cols: Int64, rows: Int64)?
    @ObservationIgnored private var resizing: Task<Void, Never>?
    /// The Mac shows this one, in this size.
    @ObservationIgnored private var told: TerminalCommand?
    /// A terminal that the phone asked for and the Mac didn't show yet.
    @ObservationIgnored private var wanted: String?
    /// One was on the screen since this was opened.
    @ObservationIgnored private var wasShown = false
    @ObservationIgnored private var scrolling: Task<Void, Never>?
    @ObservationIgnored private var scrolled = (lines: 0, x: 0, y: 0)

    public init(_ owner: TerminalOwner, on mac: MacModel) {
        self.owner = owner
        self.mac = mac
    }

    // MARK: Opening and closing

    public func open() {
        guard work == nil else { return }
        phase = .opening
        wasShown = false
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
        (tabs, shown, places, screen) = ([], nil, [], nil)
        (told, wanted, resizing, isEmpty) = (nil, nil, nil, false)
        (isWriting, ctrl, alt) = (false, false, false)
    }

    /// Returns why it ended.
    private func run() async -> String? {
        do {
            if !mac.isUnlocked { try await mac.unlock() }
            let line = try await openLine()
            guard !Task.isCancelled else {
                line.close()
                return nil
            }
            self.line = line
            phase = .open
            sync()
            for await update in line.updates {
                if case .over(let reason) = update {
                    return switch reason {
                    case .gone: "Your computer closed it."
                    case .replaced: "It is open on another phone, or somewhere else in this app."
                    case .taken: "It was taken back on your computer. What runs in it goes on."
                    case .failed: "The terminal on your computer stopped."
                    }
                }
                take(update)
                if Task.isCancelled { return nil }
            }
            return Problem.notConnected.text
        } catch {
            return Problem(error).text
        }
    }

    private func openLine() async throws -> OpenTerminal {
        do { return try await mac.client.openTerminal(of: owner) } catch let error as APIError where error.code == "unlock" {
            // The window just closed.
            mac.unlocked(until: nil)
            try await mac.unlock()
            return try await mac.client.openTerminal(of: owner)
        }
    }

    // MARK: From the Mac

    private func take(_ update: TerminalUpdate) {
        switch update {
        case .state(let state): take(state)
        case .screen(let part):
            if part.tab == shown {
                if screen?.tab == part.tab { screen?.take(part) } else { screen = TerminalScreen(part) }
            }
            // Also when it isn't shown: the Mac waits for this before it sends the next ones.
            line?.send(.drawn(part.n))
        case .note(let text):
            note = text
            isEmpty = tabs.isEmpty
        case .refused(let code):
            (wanted, told) = (nil, nil)
            stopScrolling()
            isEmpty = tabs.isEmpty
            if code == "unlock" { mac.unlocked(until: nil) } else { note = Problem.refused(code: code, message: "").text }
        case .over: break
        }
    }

    private func take(_ state: TerminalStateMessage) {
        (tabs, places) = (state.tabs, state.places)
        if let wanted, state.shown == wanted || !tabs.contains(where: { $0.id == wanted }) { self.wanted = nil }
        // The Mac still tells of the one before the one that the user just chose.
        if wanted == nil, state.shown != shown { turn(to: state.shown) }
        // At first the Mac has none either, and makes one.
        isEmpty = tabs.isEmpty && (isEmpty || wasShown)
        sync()
    }

    private func turn(to tab: String?) {
        shown = tab
        screen = nil
        stopScrolling()
        if tab != nil { wasShown = true }
        (ctrl, alt) = (false, false)
        if tab == nil { isWriting = false }
    }

    // MARK: What is shown, and how large

    /// The screen has room for this much. The keyboard comes up in steps, and every size is a new one for the program that runs.
    public func resize(cols: Int, rows: Int) {
        let new = (cols: Int64(min(max(10, cols), 500)), rows: Int64(min(max(3, rows), 200)))
        resizing?.cancel()
        guard room != nil else {
            room = new
            return sync()
        }
        resizing = Task {
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled else { return }
            room = new
            sync()
        }
    }

    /// Tells the Mac what this phone wants to see, when that is something new.
    private func sync() {
        guard let line, let room else { return }
        if shown == nil, wanted == nil, told != nil, !isLocked, let last = tabs.last { return select(last.id) }
        // One that the Mac turned to by itself has the size of the one before.
        let new = TerminalCommand.show(tab: shown, cols: room.cols, rows: room.rows)
        guard new != told else { return }
        told = new
        line.send(new)
    }

    public func select(_ id: String) {
        guard id != shown else { return }
        guard mayAct() else { return }
        wanted = id
        turn(to: id)
        sync()
    }

    // MARK: What the user does

    /// Asks for the unlock window when it is over. What the user typed then isn't typed afterwards: another program may run by then.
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

    private func act(_ act: TerminalAct) {
        guard mayAct() else { return }
        line?.send(.act(act))
    }

    private func stopScrolling() {
        scrolling?.cancel()
        scrolling = nil
        scrolled.lines = 0
    }

    /// Text from the keyboard. With `ctrl` or `alt`, held down or chosen before, a letter is a command.
    public func type(_ text: String, ctrl: Bool = false, alt: Bool = false) {
        guard let shown, !text.isEmpty else { return }
        let held = (ctrl: ctrl || self.ctrl, alt: alt || self.alt)
        (self.ctrl, self.alt) = (false, false)
        let text = (held.alt ? "\u{1b}" : "") + (held.ctrl ? Self.control(text) ?? text : text)
            // Several characters at once, as from dictation, may have a line end in them, and Return is another character.
            .replacingOccurrences(of: "\r\n", with: "\r").replacingOccurrences(of: "\n", with: "\r")
        for part in Self.parts(text, most: 10_000) { act(.text(tab: shown, text: part)) }
    }

    /// The character that a letter is with Ctrl held down.
    private static func control(_ text: String) -> String? {
        guard text.unicodeScalars.count == 1, let code = text.uppercased().unicodeScalars.first?.value else { return nil }
        return switch code {
        case 0x40...0x5f: String(UnicodeScalar(UInt8(code & 0x1f)))
        case 0x20: "\0"
        case 0x3f: "\u{7f}"
        default: nil
        }
    }

    public func paste(_ text: String) {
        guard let shown, !text.isEmpty else { return }
        for part in Self.parts(text, most: 100_000) { act(.paste(tab: shown, text: part)) }
    }

    /// As much as one message takes, as the Mac counts it.
    private static func parts(_ text: String, most: Int) -> [String] {
        var parts = [""], length = 0
        for character in text {
            let more = String(character).utf16.count
            if length + more > most {
                parts.append("")
                length = 0
            }
            parts[parts.count - 1].append(character)
            length += more
        }
        return parts
    }

    public func press(_ key: TerminalKey, ctrl: Bool = false, alt: Bool = false, shift: Bool = false) {
        guard let shown else { return }
        let held = (ctrl: ctrl || self.ctrl, alt: alt || self.alt)
        (self.ctrl, self.alt) = (false, false)
        act(.key(tab: shown, key: key, ctrl: held.ctrl, alt: held.alt, shift: shift))
    }

    public func newTerminal(in place: String? = nil) { act(.new(place: place)) }
    public func close(tab: String) { act(.close(tab: tab)) }

    /// A finger moved over a program that does its own scrolling, this many lines towards what is older. What comes within a moment is sent together.
    public func scroll(lines: Int, x: Int, y: Int) {
        guard let screen, screen.scrolls, screen.tab == shown, lines != 0, mayAct() else { return }
        scrolled = (scrolled.lines + lines, min(max(0, x), screen.cols - 1), min(max(0, y), screen.rows - 1))
        guard scrolling == nil else { return }
        scrolling = Task {
            while !Task.isCancelled, scrolled.lines != 0, !isLocked {
                line?.send(.act(.scroll(tab: screen.tab, lines: Int64(min(max(-200, scrolled.lines), 200)), x: Int64(scrolled.x), y: Int64(scrolled.y))))
                scrolled.lines = 0
                try? await Task.sleep(for: .milliseconds(50))
            }
            if !Task.isCancelled { stopScrolling() }
        }
    }
}
