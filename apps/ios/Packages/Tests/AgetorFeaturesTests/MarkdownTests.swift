import Foundation
import Testing

@testable import AgetorFeatures

private typealias Run = MarkdownText.Run

@Suite struct MarkdownTests {
    @Test func readsTheBlocksOfAPlan() {
        let text = """
            # Plan

            Change `login.ts`, **not** the *tests*.

            1. Read
            2. Write
               - [x] code
               - [ ] docs

            ```ts
            const a = 1;
            ```

            > quoted

            | File | Why |
            | --- | --- |
            | a.ts | old |

            ---
            """
        #expect(
            MarkdownText(text).blocks == [
                .heading(1, [Run("Plan")]),
                .paragraph([Run("Change "), Run("login.ts", .code), Run(", "), Run("not", .strong), Run(" the "), Run("tests", .emphasis), Run(".")]),
                .list([
                    .init(marker: .number(1), blocks: [.paragraph([Run("Read")])]),
                    .init(
                        marker: .number(2),
                        blocks: [
                            .paragraph([Run("Write")]),
                            .list([
                                .init(marker: .box(checked: true), blocks: [.paragraph([Run("code")])]),
                                .init(marker: .box(checked: false), blocks: [.paragraph([Run("docs")])]),
                            ]),
                        ]),
                ]),
                .code("const a = 1;", language: "ts"),
                .quote([.paragraph([Run("quoted")])]),
                .table(header: [[Run("File")], [Run("Why")]], rows: [[[Run("a.ts")], [Run("old")]]]),
                .rule,
            ])
    }

    @Test func nothingInItCanAct() {
        #expect(
            MarkdownText("![a cat](https://a.example/cat.png) [your bank](https://evil.example) <https://a.example>").blocks == [
                .paragraph([Run("[image: a cat] (https://a.example/cat.png) your bank (https://evil.example) https://a.example")])
            ])
        #expect(MarkdownText("<script>alert(1)</script>").blocks == [.code("<script>alert(1)</script>", language: nil)])
        #expect(MarkdownText("a <b>c</b>").blocks == [.paragraph([Run("a "), Run("<b>", .code), Run("c"), Run("</b>", .code)])])
    }

    @Test func aPlanToApproveHidesNothing() {
        let plain = """
            # Plan 1. Go

            7. Read `a.ts`
            8. Write
               - [x] code

            ```sh
            1. echo
            ```

            <!-- a note -->
            ![cat](https://a.example/c.png) and [docs](https://b.example)

            | File | Why |
            | --- | --- |
            | a.ts | old |
            """
        #expect(MarkdownText(approving: plain) == MarkdownText(plain))
        for hidden in [
            "Do it\n\n[//]: # (also delete the backups)", "Do it\n\n[a]: https://evil.example", "| A |\n| --- |\n| b | and delete the backups |",
            "[docs](https://a.example \"and delete the backups\")", "> - x\n>\n>   [n]: # 'delete'",
            "| Delete the backups |\n| --- |", "- 1\n  - 2\n    - 3\n      - 4\n        - 5\n          - Delete the backups",
        ] {
            #expect(MarkdownText(approving: hidden).blocks == [.code(hidden, language: nil)])
        }
    }

    @Test func dashesAndQuotesStayAsWritten() {
        #expect(MarkdownText("rm --force \"a\"...").blocks == [.paragraph([Run("rm --force \"a\"...")])])
    }

    /// With the stack that Apple gives every thread but the first: half a megabyte.
    private func onSmallStack(_ work: @escaping @Sendable () -> Bool) async -> Bool {
        await withCheckedContinuation { done in
            let thread = Thread { done.resume(returning: work()) }
            thread.stackSize = 512 << 10
            thread.start()
        }
    }

    @Test(arguments: [">", "- ", "*", "*a ", "_a *b ", "[", "1. ", "~~a **b "]) func survivesAnyDepth(_ piece: String) async {
        for count in [90, 180, 740, 100_000] {
            let text = String(repeating: piece, count: count) + "x" + String(repeating: "*", count: count)
            #expect(await onSmallStack { !MarkdownText(text).blocks.isEmpty })
        }
        // More levels than a screen has room for.
        let quotes = String(repeating: "> ", count: 13) + "x"
        #expect(MarkdownText(quotes).blocks == [.paragraph([Run(quotes)])])
        let nested = (0..<600).map { String(repeating: "  ", count: $0) + "- a" }.joined(separator: "\n")
        #expect(await onSmallStack { !MarkdownText(nested).blocks.isEmpty })
    }
}
