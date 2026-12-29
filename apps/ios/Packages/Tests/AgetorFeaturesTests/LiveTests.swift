import AgetorCrypto
import AgetorModels
import AgetorSession
import AgetorStore
import CoreGraphics
import Foundation
import Testing

@testable import AgetorFeatures

@Suite struct LiveFrameTests {
    private func frame(_ picture: CGSize, in room: CGSize = CGSize(width: 400, height: 800)) -> LiveFrame {
        var frame = LiveFrame()
        frame.room = room
        frame.picture = picture
        return frame
    }

    @Test func aPlaceOnTheScreenIsOneInTheTab() throws {
        // As wide as on a computer: it has room above and below.
        let wide = frame(CGSize(width: 1200, height: 900))
        #expect(wide.rect == CGRect(x: 0, y: 250, width: 400, height: 300))
        #expect(wide.place(CGPoint(x: 200, y: 100)) == nil)
        #expect(try #require(wide.place(CGPoint(x: 200, y: 400))) == LivePlace(x: 600, y: 450))
        #expect(wide.nearest(CGPoint(x: 500, y: 0)) == LivePlace(x: 1199, y: 0))
        #expect(LiveFrame().place(.zero) == nil)
    }

    @Test func twoFingersMakeItLargerAroundThemselves() throws {
        var it = frame(CGSize(width: 400, height: 800))
        let under = try #require(it.place(CGPoint(x: 100, y: 200)))
        it.magnify(by: 2, around: CGPoint(x: 100, y: 200))
        #expect(it.zoom == 2 && it.scale == 2)
        #expect(try #require(it.place(CGPoint(x: 100, y: 200))) == under)
        // One finger moves it to its edge, and the page takes the rest.
        #expect(it.move(by: CGPoint(x: 150, y: 0)) == CGPoint(x: 50, y: 0))
        #expect(it.rect.minX == 0)
        it.magnify(by: 0.1, around: .zero)
        #expect(it.rect == CGRect(x: 0, y: 0, width: 400, height: 800))
        #expect(it.move(by: CGPoint(x: 0, y: -30)) == CGPoint(x: 0, y: -30))
    }

    @Test func theKeyboardDoesNotCoverTheField() throws {
        var it = frame(CGSize(width: 400, height: 800))
        it.tapped(CGPoint(x: 100, y: 700))
        it.covered = 300
        // 60 points stay under the field.
        #expect(it.rect.minY == -260)
        #expect(try #require(it.place(CGPoint(x: 100, y: 440))) == LivePlace(x: 100, y: 700))
        it.covered = 0
        #expect(it.rect.minY == 0)
        it.tapped(CGPoint(x: 100, y: 100))
        it.covered = 300
        #expect(it.rect.minY == 0)
    }
}

@MainActor @Suite struct LiveTests {
    private func tab(_ id: String, agents: Bool = false, watchOnly: Bool = false) -> LiveTab {
        LiveTab(
            id: id, title: id, address: "http://localhost/\(id)", accounts: nil, agents: agents, loading: false, canGoBack: false, canGoForward: false, problem: nil,
            watchOnly: watchOnly, device: nil)
    }

    /// `shows`: the newest tab the Mac heard of. It knows of all of them when the test says nothing.
    private func state(_ tabs: [LiveTab], shown: String?, ask: LiveAsk? = nil, typing: Bool = false, shows: Int64 = .max) -> LiveUpdate {
        .state(LiveStateMessage(live: "l", shows: shows, tabs: tabs, shown: shown, ask: ask, typing: typing))
    }

    /// One that is open, with a size.
    private func opened(_ desk: Desk) async throws -> LiveModel {
        await desk.mac.open()
        desk.stub.arrive()
        try await eventually("the Mac") { desk.mac.isConnected }
        let live = LiveModel(task: "t1", on: desk.mac)
        live.resize(to: CGSize(width: 390.5, height: 700), scale: 3)
        live.open()
        try await eventually("the view") { live.phase == .open }
        return live
    }

    private func show(_ n: Int64, _ tab: String?, wide: Bool = false) -> LiveCommand { .show(n: n, tab: tab, width: 390, height: 700, scale: 3, wide: wide) }

    private func part(_ n: Int64, of tab: String = "a", x: Int64 = 0, width: Int64 = 780) -> LiveUpdate {
        .picture(
            LivePictureMessage(live: "l", tab: tab, n: n, width: 390, height: 640, across: 780, down: 1280, x: x, y: 0, partWidth: width, partHeight: 1280), DemoPictures.page)
    }

    /// Tab "a", with its picture.
    private func showsA(_ desk: Desk, _ live: LiveModel, _ tabs: [LiveTab]? = nil) async throws {
        desk.stub.send(state(tabs ?? [tab("a")], shown: "a"))
        desk.stub.send(part(1))
        try await eventually("the tab") { live.shown == "a" && live.picture != nil }
    }

    @Test func opensWithTheNewestTabAndGoesWhereTheUserSays() async throws {
        let desk = try await Desk()
        let live = try await opened(desk)
        #expect(desk.stub.state.withLock { $0.unlocks == 1 && $0.opened == ["t1"] })
        let tabs = [tab("a"), tab("b", agents: true)]
        desk.stub.send(state(tabs, shown: nil))
        // An agent's page stays as wide as the agent sees it.
        try await eventually("the tab") { desk.stub.said == [show(1, nil), show(2, "b", wide: true)] }
        desk.stub.send(state(tabs, shown: "b", shows: 2))
        live.select("a")
        // What the Mac said before it heard that changes nothing.
        desk.stub.send(state(tabs, shown: "b", shows: 2))
        desk.stub.send(.note("heard"))
        try await eventually("the other tab") { live.note == "heard" && desk.stub.said.last == show(3, "a") }
        #expect(live.shown == "a")
        desk.stub.send(state(tabs, shown: "a"))
        live.toggleWide()
        try await eventually("the width") { desk.stub.said.last == show(4, "a", wide: true) }
        // A tab that comes by itself.
        desk.stub.send(state(tabs + [tab("c")], shown: "c"))
        try await eventually("the new tab") { desk.stub.said.last == show(5, "c") }
        live.close()
        try await eventually("the end") { desk.stub.state.withLock { $0.live == nil } }
        #expect(live.phase == .over(nil) && live.tabs.isEmpty)
    }

    @Test func drawsWhatChangedIntoThePicture() async throws {
        let desk = try await Desk()
        let live = try await opened(desk)
        desk.stub.send(state([tab("a")], shown: "a"))
        // A part without its picture, and one of another tab: there is nothing to show, and the Mac goes on.
        for update in [part(1, x: 100, width: 100), part(2, of: "b"), .note("Hello")] { desk.stub.send(update) }
        try await eventually("the note") { live.note == "Hello" }
        #expect(live.picture == nil)
        desk.stub.send(part(3))
        try await eventually("the picture") { live.picture != nil }
        #expect(live.picture?.size == CGSize(width: 390, height: 640) && live.picture?.image.width == 780)
        try await eventually("all are drawn") { desk.stub.said.filter { if case .drawn = $0 { true } else { false } } == [.drawn(1), .drawn(2), .drawn(3)] }
        // The red shoe of the demo's page, and the white above it.
        let image = try #require(live.picture?.image)
        #expect(try color(of: image, x: 200, y: 520) == [220, 38, 38])
        #expect(try color(of: image, x: 200, y: 20) == [255, 255, 255])
    }

    /// Red, green and blue there, a little rounded, for a picture is not exact.
    private func color(of image: CGImage, x: Int, y: Int) throws -> [Int] {
        let context = try #require(
            CGContext(
                data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.draw(image, in: CGRect(x: -x, y: y - image.height + 1, width: image.width, height: image.height))
        let known = [[220, 38, 38], [255, 255, 255]]
        let pixel = try #require(context.data).assumingMemoryBound(to: UInt8.self)
        let found = (0..<3).map { Int(pixel[$0]) }
        return known.first { zip($0, found).allSatisfy { abs($0 - $1) < 12 } } ?? found
    }

    @Test func nothingIsTouchedWithoutTheUnlockWindow() async throws {
        let desk = try await Desk()
        let live = try await opened(desk)
        desk.stub.send(state([tab("a"), tab("test", watchOnly: true)], shown: "a"))
        try await eventually("the tab") { live.shown == "a" }
        // There is nothing to see yet.
        live.tap(x: 7, y: 7)
        try await showsA(desk, live, [tab("a"), tab("test", watchOnly: true)])
        live.tap(x: 1, y: 2)
        live.press(.enter)
        live.touch(.down, x: 3, y: 2)
        try await eventually("three acts") { desk.stub.acts == [.tap(tab: "a", x: 1, y: 2), .key(tab: "a", key: .enter), .touch(tab: "a", phase: .down, x: 3, y: 2)] }

        // The Mac knows better when it is over.
        desk.stub.state.withLock { $0.refusesUnlock = true }
        desk.stub.send(.refused(code: "unlock"))
        try await eventually("the lock") { live.isLocked }
        live.touch(.move, x: 3, y: 4)
        live.touch(.up, x: 3, y: 3)
        // Only a finger that is down comes up.
        live.touch(.up, x: 4, y: 4)
        live.type("secret")
        live.select("test")
        try await eventually("the finger") { desk.stub.acts.last == .touch(tab: "a", phase: .up, x: 3, y: 3) }
        #expect(live.shown == "a")

        desk.stub.state.withLock { $0.refusesUnlock = false }
        try await eventually("the window") {
            live.unlock()
            return !live.isLocked
        }
        live.type("hello")
        try await eventually("the text") { desk.stub.acts.last == .text(tab: "a", text: "hello") }
        #expect(!desk.stub.acts.contains(.text(tab: "a", text: "secret")))

        live.select("test")
        desk.stub.send(state([tab("test", watchOnly: true)], shown: "test"))
        try await eventually("the test's tab") { live.tab?.watchOnly == true }
        live.tap(x: 9, y: 9)
        live.newTab()
        try await eventually("the new tab") { desk.stub.acts.last == .open(address: "") }
        #expect(!desk.stub.acts.contains(.tap(tab: "test", x: 9, y: 9)))
    }

    @Test func theKeyboardComesWithTheUsersOwnField() async throws {
        let desk = try await Desk()
        let live = try await opened(desk)
        desk.stub.send(state([tab("a")], shown: "a", typing: true))
        try await eventually("the tab") { live.shown == "a" }
        #expect(!live.isWriting, "an agent put the cursor there")
        desk.stub.send(state([tab("a")], shown: "a"))
        try await showsA(desk, live)
        live.tap(x: 1, y: 2)
        desk.stub.send(state([tab("a")], shown: "a", typing: true))
        try await eventually("the keyboard") { live.isWriting }
        live.isWriting = false
        // The cursor is there already, so the Mac has nothing to say.
        live.tap(x: 1, y: 2)
        try await eventually("the keyboard again") { live.isWriting }
        desk.stub.send(state([tab("a")], shown: "a"))
        try await eventually("no keyboard") { !live.isWriting }

        live.type(String(repeating: "é", count: 10_001))
        try await eventually("two parts") { desk.stub.acts.suffix(2) == [.text(tab: "a", text: String(repeating: "é", count: 10_000)), .text(tab: "a", text: "é")] }
    }

    @Test func aPageRollsOnAndAFingerStopsIt() async throws {
        let desk = try await Desk()
        let live = try await opened(desk)
        try await showsA(desk, live)
        for _ in 0..<10 { live.scroll(by: CGPoint(x: 0, y: -4.5), x: 5, y: 6) }
        try await eventually("the way") { desk.stub.acts == [.scroll(tab: "a", x: 5, y: 6, dx: 0, dy: 45)] }
        live.fling(CGPoint(x: 0, y: -1000), x: 5, y: 6)
        try await eventually("it rolls") { desk.stub.acts.count > 3 }
        #expect(live.stopScrolling(), "the finger was for that alone")
        #expect(!live.stopScrolling())
        live.press(button: .home)
        try await eventually("the button") { desk.stub.acts.last == .press(tab: "a", button: .home) }
        try await Task.sleep(for: .milliseconds(120))
        #expect(desk.stub.acts.last == .press(tab: "a", button: .home))
    }

    @Test func answersAPageAndSaysWhyItEnded() async throws {
        let desk = try await Desk()
        let live = try await opened(desk)
        let ask = LiveAsk.dialog(id: "q1", type: .prompt, message: "Name?", value: "")
        desk.stub.send(state([tab("a")], shown: "a", ask: ask))
        try await eventually("the question") { live.ask == ask }
        live.answer(ask, accept: true, text: "Ada")
        try await eventually("the answer") { desk.stub.acts == [.answer(ask: "q1", accept: true, choice: nil, text: "Ada")] }
        #expect(live.ask == nil)
        desk.stub.send(.over(.replaced))
        try await eventually("the end") { live.phase == .over("It was opened somewhere else in this app.") }

        desk.stub.state.withLock { $0.refusals["live"] = [APIError(status: 0, code: "unlock", message: ""), APIError(status: 0, code: "gone", message: "")] }
        live.open()
        try await eventually("the refusal") { live.phase == .over("This changed on your computer.") }
        #expect(desk.stub.state.withLock { $0.unlocks } == 2)
    }

    @Test func whatWasRefusedIsPutBack() async throws {
        let desk = try await Desk()
        let live = try await opened(desk)
        let ask = LiveAsk.dialog(id: "q1", type: .confirm, message: "Sure?", value: "")
        let tabs = [tab("a"), tab("b")]
        desk.stub.send(state(tabs, shown: "a", ask: ask, shows: 1))
        desk.stub.send(part(1))
        try await eventually("the question") { live.ask == ask && live.picture != nil }
        // The window is over on the Mac, and the phone doesn't know.
        live.answer(ask, accept: true)
        live.select("b")
        #expect(live.ask == nil && live.shown == "b" && live.picture == nil)
        desk.stub.send(.refused(code: "unlock"))
        // The Mac has nothing new to say of the page that still waits there.
        try await eventually("all as it is") { live.shown == "a" && live.ask == ask && live.picture != nil }
        try await eventually("the Mac to know") { desk.stub.said.last == show(4, "a") }
    }

    @Test func theDemoHasAPageAndADevice() async throws {
        let mac = MacModel(record: DemoMac.record, client: DemoMac(), store: try Store(folder: .temporaryDirectory.appending(path: UUID().uuidString), secrets: NoSecrets())) { _ in MemoryKey() }
        await mac.open()
        try await eventually("the demo") { mac.isConnected }
        let live = LiveModel(task: "search", on: mac)
        live.resize(to: CGSize(width: 390, height: 640), scale: 3)
        live.open()
        try await eventually("the page") { live.picture?.size.height == 640 }
        live.select("app")
        try await eventually("the device") { live.picture?.size.height == 852 }
        live.findDevices()
        try await eventually("the devices") { live.systems?.count == 2 }
        live.close()
    }
}
