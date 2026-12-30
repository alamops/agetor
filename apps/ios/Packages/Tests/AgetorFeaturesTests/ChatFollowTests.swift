import Foundation
import Testing

@testable import AgetorFeatures

@Suite struct ChatFollowTests {
    private let start = ContinuousClock.now
    private func extent(_ content: CGFloat, at offset: CGFloat, height: CGFloat = 600, width: CGFloat = 400) -> ChatFollow.Extent {
        ChatFollow.Extent(content: content, room: CGSize(width: width, height: height), offset: offset)
    }

    @Test func goesAlongWithWhatComes() {
        var chat = ChatFollow()
        let isAsked = chat.grew(now: start)
        // The rows get their size a moment later, and the first ones a second time.
        let isTall = chat.changed(from: extent(500, at: 0), to: extent(2000, at: 0), now: start + .milliseconds(100))
        let isTaller = chat.changed(from: extent(2000, at: 1400), to: extent(2600, at: 1400), now: start + .milliseconds(900))
        #expect(isAsked && isTall && isTaller && !chat.isAway)
        let isDone = chat.changed(from: extent(2600, at: 1400), to: extent(2600, at: 2000), now: start + .seconds(1))
        #expect(!isDone && chat.isAtEnd)
    }

    @Test func leavesAReaderAlone() {
        var chat = ChatFollow()
        _ = chat.moved(.scrolled)
        _ = chat.changed(from: extent(2000, at: 1400), to: extent(2000, at: 1300))
        #expect(chat.isAway)
        let scrolls = [chat.moved(.still), chat.grew(now: start), chat.changed(from: extent(2000, at: 1300), to: extent(2600, at: 1300), now: start)]
        #expect(scrolls == [false, false, false] && chat.isAway)
        chat.go(now: start)
        #expect(!chat.isAway)
        // Back by hand.
        chat = ChatFollow(isAtEnd: false)
        _ = chat.moved(.scrolled)
        _ = chat.changed(from: extent(2000, at: 900), to: extent(2000, at: 1390))
        #expect(!chat.isAway && chat.follows)
    }

    @Test func staysWhereSomethingWasOpened() {
        var chat = ChatFollow()
        _ = chat.grew(now: start)
        let scrolls = chat.changed(from: extent(2000, at: 1400), to: extent(2900, at: 1400), now: start + .seconds(30))
        #expect(!scrolls && chat.isAway)
    }

    @Test func startsAtItsEnd() {
        var chat = ChatFollow(now: start)
        // The rows are laid out before the field has said where it is.
        _ = chat.changed(from: extent(0, at: 0, height: 0), to: extent(500, at: 0, height: 0), now: start + .milliseconds(20))
        let isTall = chat.changed(from: extent(500, at: 0, height: 0), to: extent(2000, at: 0), now: start + .milliseconds(100))
        #expect(isTall && !chat.isAway)
        // What was opened is closed again.
        _ = chat.changed(from: extent(2000, at: 1400), to: extent(2900, at: 1400), now: start + .seconds(30))
        #expect(chat.isAway)
        _ = chat.changed(from: extent(2900, at: 1400), to: extent(2000, at: 1400), now: start + .seconds(31))
        #expect(chat.follows)
    }

    @Test func aRestingFingerAndTheKeyboardAreNoReasonToLeave() {
        var chat = ChatFollow()
        _ = chat.moved(.touched)
        _ = chat.grew(now: start)
        let touched = chat.changed(from: extent(2000, at: 1400), to: extent(2400, at: 1400), now: start)
        let released = chat.moved(.still)
        #expect(!touched && released)
        _ = chat.changed(from: extent(2400, at: 1400), to: extent(2400, at: 1800))
        _ = chat.changed(from: extent(2400, at: 1800), to: extent(2400, at: 1800, height: 300), now: start + .seconds(30))
        #expect(chat.follows)
        let turned = chat.changed(from: extent(2400, at: 1800), to: extent(2000, at: 900, width: 800), now: start + .seconds(60))
        #expect(turned)
    }

    @Test func aTapOnTheClockLeaves() {
        var chat = ChatFollow()
        _ = chat.moved(.animated)
        _ = chat.changed(from: extent(2000, at: 1400), to: extent(2000, at: 1300))
        let back = chat.moved(.still)
        #expect(chat.isAway && !back)
        // The way back is an animation too.
        chat.go()
        _ = chat.moved(.animated)
        _ = chat.changed(from: extent(2000, at: 0), to: extent(2100, at: 300))
        let isShort = chat.moved(.still)
        #expect(chat.follows && isShort)
    }
}
