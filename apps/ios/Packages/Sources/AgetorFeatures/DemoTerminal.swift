import AgetorModels
import AgetorSession

/// The terminal of the demo: a shell that was used before, and in which nothing runs any more.
enum DemoTerminal {
    private static let prompt = [TerminalRun(text: "shop", cells: 4, fg: 6, marks: TerminalMarks.bold), TerminalRun(text: " % ", cells: 3)]

    private static func said(_ command: String) -> [TerminalRun] { prompt + [TerminalRun(text: command, cells: Int64(command.count))] }

    private static func result(_ mark: String, _ color: Int64, _ text: String, _ time: String) -> [TerminalRun] {
        [
            TerminalRun(text: " \(mark) ", cells: 3, fg: color), TerminalRun(text: text, cells: Int64(text.count)),
            TerminalRun(text: " \(time)", cells: Int64(time.count + 1), marks: TerminalMarks.dim),
        ]
    }

    private static func plain(_ text: String, _ color: Int64? = nil) -> [TerminalRun] { text.isEmpty ? [] : [TerminalRun(text: text, cells: Int64(text.count), fg: color)] }

    private static let before: [[TerminalRun]] = [
        said("git status --short"),
        [TerminalRun(text: " M", cells: 2, fg: 1), TerminalRun(text: " src/search.ts", cells: 14)],
        [TerminalRun(text: "??", cells: 2, fg: 1), TerminalRun(text: " src/colors.ts", cells: 14)],
        said("bun test search"),
        [],
        plain("src/search.test.ts:"),
        result("✓", 2, "finds shoes by name", "[1.2ms]"),
        result("✓", 2, "finds red shoes", "[0.8ms]"),
        result("✓", 2, "knows Größe and 色", "[0.6ms]").map { TerminalRun(text: $0.text, cells: $0.cells + ($0.text.contains("色") ? 1 : 0), fg: $0.fg, marks: $0.marks) },
        result("✗", 1, "sorts by price", "[2.1ms]"),
        [],
        plain(" 3 pass", 2),
        plain(" 1 fail", 1),
        [TerminalRun(text: " FAIL ", cells: 6, fg: 15, bg: 1, marks: TerminalMarks.bold), TerminalRun(text: " sorts by price", cells: 15)],
    ]

    private struct Shell {
        let tab: TerminalTab
        var lines: [[TerminalRun]]
        var typed = ""

        func screen(_ n: Int64, cols: Int64, rows: Int64) -> TerminalUpdate {
            let all = lines + [DemoTerminal.said(typed)]
            let top = max(0, Int64(all.count) - rows)
            return .screen(
                TerminalScreenMessage(
                    view: "demo", tab: tab.id, n: n, cols: cols, rows: rows, fresh: true, first: 0, top: top, cursor: TerminalCursor(x: min(cols - 1, Int64(7 + typed.count)), at: Int64(all.count - 1)),
                    scrolls: false, lines: all.enumerated().map { TerminalLine(at: Int64($0), wrapped: false, runs: $1.filter { !$0.text.isEmpty }) }))
        }

        mutating func enter() {
            lines.append(DemoTerminal.said(typed))
            if !typed.isEmpty { lines.append(DemoTerminal.plain("This is a demo, so nothing runs here.")) }
            typed = ""
        }

        mutating func write(_ text: String) {
            for character in text {
                switch character {
                case "\r", "\n", "\r\n": enter()
                case "\u{3}": (lines, typed) = (lines + [DemoTerminal.said(typed + "^C")], "")
                default: if character.unicodeScalars.allSatisfy({ $0.value >= 32 }) { typed.append(character) }
                }
            }
        }
    }

    static func open() -> OpenTerminal {
        let (line, commands, updates) = OpenTerminal.make()
        Task {
            var shells = [Shell(tab: TerminalTab(id: "demo-1", title: "Terminal 1", folder: "/Users/demo/shop"), lines: before)]
            var shown: String? = shells[0].tab.id
            var (made, n, cols, rows): (Int, Int64, Int64, Int64) = (1, 0, 50, 24)
            func tell() { updates.yield(.state(TerminalStateMessage(view: "demo", tabs: shells.map(\.tab), shown: shown, places: []))) }
            func draw() {
                guard let shell = shells.first(where: { $0.tab.id == shown }) else { return }
                n += 1
                updates.yield(shell.screen(n, cols: cols, rows: rows))
            }
            for await command in commands {
                let index = shells.firstIndex { $0.tab.id == shown }
                switch command {
                case .drawn: continue
                case .show(let tab, let across, let down):
                    (cols, rows) = (across, down)
                    if let tab { shown = tab }
                case .act(.new):
                    made += 1
                    shells.append(Shell(tab: TerminalTab(id: "demo-\(made)", title: "Terminal \(made)", folder: "/Users/demo/shop"), lines: []))
                    shown = shells.last?.tab.id
                case .act(.close(let tab)):
                    shells.removeAll { $0.tab.id == tab }
                    if shown == tab { shown = shells.last?.tab.id }
                case .act(.text(_, let text)), .act(.paste(_, let text)): if let index { shells[index].write(text) }
                case .act(.key(_, .enter, _, _, _)): if let index { shells[index].enter() }
                case .act(.key(_, .backspace, _, _, _)): if let index, !shells[index].typed.isEmpty { shells[index].typed.removeLast() }
                case .act: break
                }
                tell()
                draw()
            }
            updates.finish()
        }
        return line
    }
}
