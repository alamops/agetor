import AgetorModels
import AgetorSession
import Foundation
import Testing

@testable import AgetorFeatures

private func update(
    _ n: Int64 = 1, tab: String = "a", fresh: Bool = false, first: Int64 = 0, top: Int64 = 0, rows: Int64 = 3, scrolls: Bool = false, _ lines: [Int64: String]
) -> TerminalScreenMessage {
    TerminalScreenMessage(
        view: "l", tab: tab, n: n, cols: 20, rows: rows, fresh: fresh, first: first, top: top, cursor: TerminalCursor(x: 0, at: top), scrolls: scrolls,
        lines: lines.sorted { $0.key < $1.key }.map { TerminalLine(at: $0, wrapped: $1.hasPrefix("…"), runs: [TerminalRun(text: $1, cells: Int64($1.count))]) })
}

@Suite struct TerminalScreenTests {
    @Test func linesKeepTheirNumbersAsTheyMoveUp() {
        var screen = TerminalScreen(update(fresh: true, [0: "one", 1: "two", 2: "three"]))
        #expect(screen.count == 3 && screen.text == "one\ntwo\nthree")
        screen.take(update(top: 2, [3: "four", 4: "… and more"]))
        #expect(screen.count == 5 && screen.end == 5)
        #expect(screen.text == "one\ntwo\nthree\nfour… and more")
        #expect(screen.visibleText == "three\nfour… and more")
        // The oldest ones go.
        screen.take(update(first: 2, top: 2, [2: "THREE"]))
        #expect(screen.line(0) == nil && screen.line(1) == nil && screen.text.hasPrefix("THREE"))
        // Another program, or another size: all of it is new.
        screen.take(update(fresh: true, [0: "vim"]))
        #expect(screen.count == 3 && screen.text == "vim")
    }

    @Test func numbersThatMakeNoSenseTakeNoRoom() {
        var screen = TerminalScreen(update(first: 0, top: 1 << 52, [7: "far away"]))
        #expect(screen.count == 5003 && screen.line(7) == nil)
        screen.take(update(first: 90, top: 10, [10: "x"]))
        #expect(screen.first == 10 && screen.count == 3)
    }

    @Test func colorsAreThoseOfEveryTerminal() {
        #expect(TerminalPalette.color(16) == 0 && TerminalPalette.color(231) == 0xffffff)
        #expect(TerminalPalette.color(196) == 0xff0000 && TerminalPalette.color(33) == 0x0087ff)
        #expect(TerminalPalette.color(232) == 0x080808 && TerminalPalette.color(255) == 0xeeeeee)
        #expect(TerminalPalette.color(1 << 24 | 0x123456) == 0x123456)
    }

    /// 4.5 to 1 is what small text takes to be read (WCAG AA).
    @Test(arguments: [true, false]) func textCanBeRead(onBlack isDark: Bool) {
        func light(_ color: UInt32) -> Double {
            let parts = [16, 8, 0].map { shift -> Double in
                let part = Double(color >> UInt32(shift) & 0xff) / 255
                return part <= 0.04045 ? part / 12.92 : pow((part + 0.055) / 1.055, 2.4)
            }
            return 0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2]
        }
        for color in Int64(0)..<16 {
            let (one, other) = (light(TerminalPalette.text(color, onBlack: isDark)), light(isDark ? 0 : 0xffffff))
            #expect((max(one, other) + 0.05) / (min(one, other) + 0.05) >= 4.5, "color \(color)")
        }
    }
}

@MainActor @Suite struct TerminalTests {
    private func state(_ tabs: [String], shown: String?) -> TerminalUpdate {
        .state(TerminalStateMessage(view: "l", tabs: tabs.map { TerminalTab(id: $0, title: $0, folder: "/shop") }, shown: shown, places: []))
    }

    /// One that is open, with a size and its first terminal.
    private func opened(_ desk: Desk) async throws -> TerminalModel {
        await desk.mac.open()
        desk.stub.arrive(level: .configure)
        try await eventually("the Mac") { desk.mac.isConnected }
        let terminal = TerminalModel(.task(id: "t1"), on: desk.mac)
        terminal.resize(cols: 54, rows: 40)
        terminal.open()
        try await eventually("the terminal") { terminal.phase == .open }
        desk.stub.tell(state(["a"], shown: "a"))
        try await eventually("its tab") { terminal.shown == "a" }
        return terminal
    }

    @Test func showsWhatTheMacSaysInItsOwnSize() async throws {
        let desk = try await Desk()
        let terminal = try await opened(desk)
        #expect(desk.stub.state.withLock { $0.unlocks == 1 && $0.owners == [.task(id: "t1")] })
        desk.stub.tell(.screen(update(1, fresh: true, [0: "$ ls"])))
        desk.stub.tell(.screen(update(2, tab: "another", [0: "not this"])))
        desk.stub.tell(.screen(update(3, [1: "src"])))
        try await eventually("the answers") { desk.stub.typed.last == .drawn(3) }
        #expect(terminal.screen?.text == "$ ls\nsrc")
        #expect(desk.stub.typed.prefix(2) == [.show(tab: nil, cols: 54, rows: 40), .show(tab: "a", cols: 54, rows: 40)])
        // The keyboard comes up: only where it stops counts.
        for rows in stride(from: 38, through: 20, by: -3) { terminal.resize(cols: 54, rows: rows) }
        try await eventually("the size") { desk.stub.typed.last == .show(tab: "a", cols: 54, rows: 20) }
        #expect(desk.stub.typed.count { if case .show = $0 { true } else { false } } == 3)

        desk.stub.tell(state(["a", "b"], shown: "a"))
        try await eventually("the other tab") { terminal.tabs.count == 2 }
        terminal.select("b")
        // What the Mac said before it heard that changes nothing.
        desk.stub.tell(state(["a", "b"], shown: "a"))
        try await eventually("its turn") { desk.stub.typed.last == .show(tab: "b", cols: 54, rows: 20) }
        #expect(terminal.shown == "b" && terminal.screen == nil)
        desk.stub.tell(.over(.taken))
        try await eventually("the end") { terminal.phase == .over("It was taken back on your computer. What runs in it goes on.") }
        #expect(terminal.tabs.isEmpty && terminal.screen == nil)
    }

    @Test func typesWhatTheUserTypes() async throws {
        let desk = try await Desk()
        let terminal = try await opened(desk)
        terminal.type("ls")
        terminal.press(.enter)
        // Chosen once, for the next key.
        terminal.ctrl = true
        terminal.type("c")
        terminal.type("c")
        terminal.type("R", ctrl: true)
        terminal.alt = true
        terminal.type("b")
        terminal.ctrl = true
        terminal.press(.arrowLeft)
        terminal.paste("one\ntwo")
        terminal.type(String(repeating: "é", count: 10_001))
        try await eventually("all of it") { desk.stub.keys.count == 10 }
        #expect(
            desk.stub.keys.prefix(8) == [
                .text(text: "ls"), .key(key: .enter, ctrl: false, alt: false, shift: false), .text(text: "\u{3}"), .text(text: "c"), .text(text: "\u{12}"), .text(text: "\u{1b}b"),
                .key(key: .arrowLeft, ctrl: true, alt: false, shift: false), .paste(text: "one\ntwo"),
            ])
        #expect(desk.stub.keys.last == .text(text: "é"))
        #expect(!terminal.ctrl && !terminal.alt)
    }

    @Test func aFingerScrollsAProgramThatWantsIt() async throws {
        let desk = try await Desk()
        let terminal = try await opened(desk)
        desk.stub.tell(.screen(update(1, fresh: true, [0: "$"])))
        try await eventually("the screen") { terminal.screen != nil }
        terminal.scroll(lines: 2, x: 1, y: 1)
        desk.stub.tell(.screen(update(2, scrolls: true, [0: "less"])))
        try await eventually("the program") { terminal.screen?.scrolls == true }
        for _ in 0..<5 { terminal.scroll(lines: 1, x: 90, y: 1) }
        try await eventually("the lines") { !desk.stub.keys.isEmpty }
        #expect(desk.stub.keys == [.scroll(lines: 5, x: 19, y: 1)])
    }

    @Test func nothingIsTypedOnceItLocked() async throws {
        let desk = try await Desk()
        let terminal = try await opened(desk)
        desk.stub.tell(.refused(code: "unlock"))
        try await eventually("the lock") { terminal.isLocked }
        desk.stub.state.withLock { $0.refusesUnlock = true }
        terminal.type("rm")
        try await Task.sleep(for: .milliseconds(50))
        #expect(desk.stub.keys.isEmpty && terminal.isLocked && terminal.phase == .open)
        desk.stub.state.withLock { $0.refusesUnlock = false }
        terminal.type("rm")
        try await eventually("the unlock") { !terminal.isLocked }
        #expect(desk.stub.keys.isEmpty)
        terminal.type("ls")
        try await eventually("the text") { desk.stub.keys == [.text(text: "ls")] }

        desk.stub.tell(.refused(code: "rate-limited"))
        try await eventually("the note") { terminal.note == "That was a lot at once. Wait a moment, then try again." }
        terminal.close()
        try await eventually("the end") { desk.stub.state.withLock { $0.terminal == nil } }
    }

    @Test func aPhoneThatMayNotSaysSo() async throws {
        let desk = try await Desk()
        await desk.mac.open()
        desk.stub.arrive()
        try await eventually("the Mac") { desk.mac.isConnected }
        desk.stub.refuse("terminal", "level")
        let terminal = TerminalModel(.crew(id: "c1"), on: desk.mac)
        terminal.open()
        try await eventually("the answer") { terminal.phase == .over("This phone may not do that. Pair it again and choose a higher level on your computer.") }
    }

    @Test func theDemoHasAShell() async throws {
        let line = DemoTerminal.open()
        line.send(.show(tab: nil, cols: 50, rows: 10))
        line.send(.act(.text(text: "ls")))
        line.send(.act(.key(key: .enter, ctrl: false, alt: false, shift: false)))
        line.send(.act(.new(place: nil)))
        var last: TerminalScreen?
        for await update in line.updates {
            if case .screen(let screen) = update {
                last = TerminalScreen(screen)
                if screen.tab == "demo-2" { break }
                if last?.visibleText.hasSuffix("runs here.\nshop %") == true { #expect(last!.count > 10) }
            }
        }
        #expect(last?.text == "shop %")
    }
}
