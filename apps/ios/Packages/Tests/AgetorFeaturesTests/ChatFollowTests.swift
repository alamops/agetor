import Foundation
import Testing

@testable import AgetorFeatures

@Suite struct ChatFollowTests {
    private func extent(_ content: CGFloat, at offset: CGFloat, height: CGFloat = 600, width: CGFloat = 400) -> ChatFollow.Extent {
        ChatFollow.Extent(content: content, room: CGSize(width: width, height: height), offset: offset)
    }

    @Test func goesAlongWithWhatComes() {
        var chat = ChatFollow()
        // The rows get their size a moment later, and a picture long after.
        let scrolls = [chat.changed(from: extent(500, at: -100), to: extent(2000, at: 0)), chat.grew(), chat.changed(from: extent(2000, at: 1400), to: extent(2600, at: 1400))]
        #expect(scrolls == [true, true, true] && !chat.isAway)
        let isDone = chat.changed(from: extent(2600, at: 1400), to: extent(2600, at: 2000))
        #expect(!isDone && chat.isAtEnd)
    }

    @Test func showsTheLastLineWhole() {
        var chat = ChatFollow()
        // The keyboard gets its row of suggestions a moment after it came.
        let covered = chat.changed(from: extent(2000, at: 1400), to: extent(2000, at: 1400, height: 556))
        let isDone = chat.changed(from: extent(2000, at: 1400, height: 556), to: extent(2000, at: 1428, height: 556))
        #expect(covered && !isDone)
        // One more line comes while it moves.
        _ = chat.moved(.animated)
        let early = chat.changed(from: extent(2000, at: 1400), to: extent(2030, at: 1400))
        let late = chat.moved(.still)
        #expect(!early && late)
        // A few points up by hand stay.
        _ = chat.changed(from: extent(2030, at: 1400), to: extent(2030, at: 1430))
        _ = chat.moved(.scrolled)
        _ = chat.changed(from: extent(2030, at: 1430), to: extent(2030, at: 1390))
        let pulled = chat.moved(.still)
        #expect(!pulled)
    }

    @Test func aShortChatStandsAtTheTop() {
        var chat = ChatFollow()
        // The numbers of an iPhone: its header grows by a line.
        let scrolls = [chat.changed(from: extent(143, at: 0, height: 437), to: extent(143, at: 0, height: 424)), chat.grew(), chat.moved(.still)]
        #expect(!scrolls.contains(true) && chat.follows && chat.fits && !chat.isAway)
        // Where iOS puts it at times: too far down, and out of sight above the header.
        let isBack = [chat.changed(from: extent(143, at: 0, height: 424), to: extent(143, at: -281, height: 424)), chat.changed(from: extent(143, at: 0, height: 424), to: extent(143, at: 300, height: 424))]
        #expect(isBack == [true, true] && !chat.isAway)
        // The answer makes it longer than the screen.
        let goes = chat.changed(from: extent(143, at: 0, height: 424), to: extent(900, at: 0, height: 424))
        #expect(goes && !chat.fits)
    }

    @Test func iOSGoesPastTheEndAndComesBack() {
        var chat = ChatFollow()
        // The numbers of an iPhone again: a long answer comes, and then turns out shorter than it was taken for.
        _ = chat.changed(from: extent(198, at: 42, height: 288), to: extent(805, at: 765, height: 288))
        let scrolls = chat.changed(from: extent(805, at: 765, height: 288), to: extent(691, at: 230, height: 288))
        #expect(scrolls && chat.follows)
    }

    @Test func whatComesDoesNotLeaveByItself() {
        var chat = ChatFollow()
        // The hint for an empty chat goes and a long answer comes, in one step, so the history is a little lower than before.
        let scrolls = chat.changed(from: extent(500, at: -100), to: extent(900, at: -140))
        #expect(scrolls && chat.follows)
        // VoiceOver goes a page up.
        _ = chat.changed(from: extent(900, at: 300), to: extent(900, at: -100))
        #expect(chat.isAway)
        // Also when a row further up turns out taller.
        chat = ChatFollow()
        _ = chat.changed(from: extent(2000, at: 1400), to: extent(2050, at: 1000))
        #expect(chat.isAway)
    }

    @Test func leavesAReaderAlone() {
        var chat = ChatFollow()
        _ = chat.moved(.scrolled)
        _ = chat.changed(from: extent(2000, at: 1400), to: extent(2000, at: 1300))
        #expect(chat.isAway)
        // More comes, the keyboard too, and the phone is turned.
        let scrolls = [
            chat.moved(.still), chat.grew(), chat.changed(from: extent(2000, at: 1300), to: extent(2600, at: 1300)),
            chat.changed(from: extent(2600, at: 1300), to: extent(2600, at: 1600, height: 300)),
            chat.changed(from: extent(2600, at: 1600, height: 300), to: extent(1500, at: 700, height: 200, width: 800)),
        ]
        #expect(!scrolls.contains(true) && chat.isAway)
        chat.go()
        #expect(!chat.isAway)
        // Back by hand.
        chat = ChatFollow(isAtEnd: false)
        _ = chat.moved(.scrolled)
        _ = chat.changed(from: extent(2000, at: 900), to: extent(2000, at: 1390))
        #expect(!chat.isAway && chat.follows)
    }

    @Test func anAnswerDuringAScrollToTheEnd() {
        var chat = ChatFollow(isAtEnd: false)
        _ = chat.moved(.scrolled)
        _ = chat.changed(from: extent(2000, at: 1000), to: extent(2000, at: 1395))
        // The chat still moves a little, or a finger at the end puts the keyboard away.
        let scrolls = [chat.grew(), chat.changed(from: extent(2000, at: 1395), to: extent(2400, at: 1398)), chat.changed(from: extent(2400, at: 1398), to: extent(2400, at: 1400))]
        let released = chat.moved(.still)
        #expect(!scrolls.contains(true) && released)
        // A finger puts the keyboard away meanwhile.
        _ = chat.moved(.scrolled)
        _ = chat.changed(from: extent(2000, at: 1650, height: 330), to: extent(2400, at: 1640, height: 340))
        _ = chat.changed(from: extent(2400, at: 1640, height: 340), to: extent(2400, at: 1620, height: 360))
        #expect(chat.follows)
        // Whoever scrolls up while more comes leaves all the same.
        _ = chat.moved(.scrolled)
        _ = chat.changed(from: extent(2400, at: 1800), to: extent(2430, at: 1700))
        let isPulled = chat.moved(.still)
        #expect(chat.isAway && !isPulled)
        chat = ChatFollow()
        _ = chat.moved(.scrolled)
        _ = chat.changed(from: extent(2400, at: 1800), to: extent(2500, at: 1795))
        _ = chat.changed(from: extent(2500, at: 1795), to: extent(2500, at: 1790))
        #expect(chat.isAway)
    }

    @Test func staysWhereSomethingWasOpened() {
        var chat = ChatFollow()
        // Also while the agent writes.
        _ = chat.grew()
        chat.opened()
        #expect(chat.reads)
        let scrolls = [chat.changed(from: extent(2000, at: 1400), to: extent(2900, at: 1400)), chat.grew(), chat.changed(from: extent(2900, at: 1400), to: extent(3000, at: 1400))]
        #expect(!scrolls.contains(true) && chat.isAway)
        #expect(chat.reads)
        _ = chat.changed(from: extent(3000, at: 1400), to: extent(2000, at: 1400))
        #expect(chat.follows && !chat.reads)
        // Something short doesn't take the end away.
        chat.opened()
        _ = chat.changed(from: extent(2000, at: 1400), to: extent(2040, at: 1400))
        let isGoing = chat.grew()
        #expect(isGoing && !chat.isAway)
    }

    @Test func aRestingFingerIsNoReasonToLeave() {
        var chat = ChatFollow()
        _ = chat.moved(.touched)
        _ = chat.grew()
        let touched = chat.changed(from: extent(2000, at: 1400), to: extent(2400, at: 1400))
        let released = chat.moved(.still)
        #expect(!touched && released)
    }

    @Test func theKeyboardAndATurnAreNoReasonToLeave() {
        var chat = ChatFollow()
        let covered = chat.changed(from: extent(2400, at: 1800), to: extent(2400, at: 1800, height: 300))
        let turned = chat.changed(from: extent(2400, at: 1800), to: extent(1500, at: 900, height: 200, width: 800))
        #expect(covered && turned && chat.follows)
    }

    @Test func whatStandsPastItsEndIsSeen() {
        // As a trace on a simulator had it: 104 points of space, counted twice.
        #expect(extent(808, at: 319, height: 593).isPastEnd && extent(808, at: 319, height: 593).end == 215)
        #expect(!extent(808, at: 215, height: 593).isPastEnd && !extent(808, at: 100, height: 593).isPastEnd && !extent(300, at: 0, height: 593).isPastEnd)
    }

    @Test func aTapOnTheClockLeaves() {
        var chat = ChatFollow()
        _ = chat.moved(.animated)
        // The rows further up turn out taller than they were taken for.
        _ = chat.changed(from: extent(2000, at: 1400), to: extent(2050, at: 1300))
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
