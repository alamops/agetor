import AgetorStore
import Foundation
import Synchronization
import Testing

@testable import AgetorFeatures

/// A phone that hears what a test says.
private final class StubSpeech: SpeechSystem {
    private let sender = Mutex<AsyncThrowingStream<Recording.Update, any Error>.Continuation?>(nil)
    private let log = Mutex<[String]>([])

    var calls: [String] { log.withLock { $0 } }

    func languages() async -> [String] { ["en-GB", "en-US", "pt-BR", "zh-CN", "zh-TW"] }

    func listen(in language: String) -> Recording {
        let (updates, sender) = AsyncThrowingStream.makeStream(of: Recording.Update.self)
        self.sender.withLock { $0 = sender }
        log.withLock { $0.append(language) }
        sender.onTermination = { [weak self] end in
            if case .cancelled = end { self?.log.withLock { $0.append("cancelled") } }
        }
        return Recording(updates: updates) { [weak self] in self?.log.withLock { $0.append("stop") } }
    }

    func say(_ update: Recording.Update) { sender.withLock { _ = $0?.yield(update) } }
    func end(_ error: (any Error)? = nil) { sender.withLock { $0?.finish(throwing: error) } }
}

@MainActor private final class Field {
    var text = ""
}

@MainActor @Suite struct DictationTests {
    private let phone = StubSpeech()
    private let field = Field()
    private let store: Store

    init() throws { store = try Store(folder: .temporaryDirectory.appending(path: UUID().uuidString), secrets: MemorySecrets()) }

    private func dictation(preferred: [String] = ["en-BR"], patience: Duration = .seconds(10)) async -> Dictation {
        let dictation = Dictation(system: phone, store: store, preferred: preferred, patience: patience)
        await dictation.load()
        return dictation
    }

    private func start(_ dictation: Dictation) async throws {
        dictation.start(in: "a", read: { [field] in field.text }, write: { [field] in field.text = $0 })
        phone.say(.listening)
        try await eventually("it listens") { if case .listening = dictation.phase { true } else { false } }
    }

    @Test func writesBehindWhatIsThere() async throws {
        let dictation = await dictation()
        field.text = "Look at this."
        try await start(dictation)
        phone.say(.heard("Fix the"))
        try await eventually("words") { field.text == "Look at this. Fix the" }
        phone.say(.heard("Fix the login."))
        try await eventually("better words") { field.text == "Look at this. Fix the login." }
        async let isWritten = dictation.finish()
        try await eventually("it stops") { phone.calls == ["en-US", "stop"] }
        #expect(dictation.phase == .finishing)
        phone.say(.heard("Fix the login page."))
        phone.end()
        #expect(await isWritten)
        #expect(field.text == "Look at this. Fix the login page." && dictation.phase == nil && dictation.trouble == nil)
    }

    @Test func typingEndsIt() async throws {
        let dictation = await dictation()
        try await start(dictation)
        phone.say(.heard("Fix"))
        try await eventually("words") { field.text == "Fix" }
        field.text = "Fix it"
        phone.say(.heard("Fix the login"))
        try await eventually("the end") { dictation.phase == nil }
        try await eventually("no microphone") { phone.calls.last == "cancelled" }
        #expect(field.text == "Fix it" && dictation.trouble == nil)
        #expect(await dictation.finish())
    }

    @Test func aStopBeforeItListensForgetsIt() async throws {
        let dictation = await dictation()
        dictation.start(in: "a", read: { "" }, write: { _ in Issue.record("nothing was said") })
        phone.say(.downloading)
        try await eventually("the download") { dictation.phase == .downloading }
        #expect(await dictation.finish())
        #expect(dictation.phase == nil && dictation.trouble == nil)
        try await eventually("no microphone") { phone.calls.last == "cancelled" }
        // The next one has nothing of it.
        try await start(dictation)
        #expect(dictation.trouble == nil)
    }

    @Test func missingWordsAreNotSent() async throws {
        let slow = await dictation(patience: .milliseconds(50))
        try await start(slow)
        phone.say(.heard("Fix"))
        try await eventually("words") { field.text == "Fix" }
        #expect(await !slow.finish())
        #expect(slow.trouble == .cutOff && field.text == "Fix" && slow.phase == nil)
        slow.changed("Fix", in: "a")
        #expect(slow.trouble == .cutOff)
        slow.changed("Fix it", in: "a")
        #expect(slow.trouble == nil)

        try await start(slow)
        phone.say(.heard("the login"))
        try await eventually("words") { field.text == "Fix the login" }
        phone.end(SpeechError.noMicrophone)
        try await eventually("the end") { slow.phase == nil }
        #expect(slow.trouble == .cutOff && field.text == "Fix the login")
    }

    @Test func aChangeBeforeTheLastWordsKeepsTheText() async throws {
        let dictation = await dictation()
        try await start(dictation)
        phone.say(.heard("Fix the login"))
        try await eventually("words") { field.text == "Fix the login" }
        field.text = "Fix the Login"
        async let isWritten = dictation.finish()
        try await eventually("it stops") { phone.calls.last == "stop" }
        phone.say(.heard("Fix the login page."))
        phone.end()
        #expect(await !isWritten)
        #expect(field.text == "Fix the Login" && dictation.trouble == .cutOff)
    }

    @Test func aDiscardWritesNothingMore() async throws {
        let dictation = await dictation()
        try await start(dictation)
        dictation.cancel()
        phone.say(.heard("Fix"))
        try await eventually("no microphone") { phone.calls.last == "cancelled" }
        #expect(field.text.isEmpty && dictation.phase == nil && dictation.trouble == nil)
    }

    @Test func saysWhatIsWrong() async throws {
        let dictation = await dictation()
        dictation.start(in: "a", read: { "" }, write: { _ in })
        phone.end(SpeechError.notAllowed)
        try await eventually("the end") { dictation.phase == nil }
        #expect(dictation.trouble == .notAllowed)

        // Nothing is missing then, so what stood in the field can be sent.
        try await start(dictation)
        #expect(dictation.trouble == nil)
        async let isWritten = dictation.finish()
        try await eventually("it stops") { phone.calls.last == "stop" }
        phone.end()
        #expect(await isWritten)
        #expect(dictation.trouble == .nothingHeard)

        let other = await self.dictation(preferred: ["is-IS"])
        other.start(in: "a", read: { "" }, write: { _ in })
        #expect(other.phase == nil && other.trouble == .noLanguage)
    }

    @Test func knowsTheLanguage() async throws {
        let dictation = await dictation(preferred: ["is-IS", "pt-PT", "en-US"])
        #expect(dictation.automatic == "pt-BR")
        await dictation.choose("en-GB")
        #expect(await self.dictation().chosen == "en-GB")
        try await start(dictation)
        #expect(phone.calls == ["en-GB"])

        let known = await phone.languages()
        #expect(Dictation.match("en-BR", in: known) == "en-US")
        #expect(Dictation.match("en-GB", in: known) == "en-GB")
        #expect(Dictation.match("zh-Hans-BR", in: known) == "zh-CN")
        #expect(Dictation.match("zh-Hant-HK", in: known) == "zh-TW")
        #expect(Dictation.match("de", in: known) == nil)
    }

    @Test(arguments: [
        ("", " Hello", "Hello"), ("Look", "here", "Look here"), ("Look ", "here", "Look here"), ("Look", ", here", "Look, here"), ("(", "here", "(here"),
        ("東京", "大阪", "東京大阪"), ("see 東京", "today", "see 東京 today"), ("Look", "", "Look"),
    ])
    func putsSpacesBetweenWords(text: String, words: String, both: String) {
        #expect(Dictation.join(text, words) == both)
    }
}
