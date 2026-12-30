import AgetorStore
import Foundation
import Observation

/// What turns speech into text on this phone.
public protocol SpeechSystem: Sendable {
    /// The languages that it knows, such as "pt-BR". None where it doesn't work.
    func languages() async -> [String]
    func listen(in language: String) -> Recording
}

public struct Recording: Sendable {
    public enum Update: Sendable, Equatable {
        /// The phone gets the language first.
        case downloading
        /// The microphone is on.
        case listening
        /// Everything that was said until now. It takes the place of what came before.
        case heard(String)
    }

    /// Whoever stops reading them ends the recording at once.
    public let updates: AsyncThrowingStream<Update, any Error>
    /// Turns the microphone off. The updates end when the last words are written.
    public let stop: @Sendable () -> Void

    public init(updates: AsyncThrowingStream<Update, any Error>, stop: @escaping @Sendable () -> Void) {
        self.updates = updates
        self.stop = stop
    }
}

public enum SpeechError: Error {
    case notAllowed, noLanguage, noDownload, noMicrophone
}

/// Writes what the user says into a text field, one field at a time (docs/architecture/companion-ios.md, "Dictation").
@MainActor @Observable public final class Dictation {
    public enum Phase: Sendable, Equatable {
        case starting, downloading
        case listening(since: Date)
        /// The microphone is off, and the last words are on their way.
        case finishing
    }

    public enum Trouble: Sendable, Equatable {
        case notAllowed, noLanguage, noDownload, noMicrophone, nothingHeard, cutOff

        public var text: String {
            switch self {
            case .notAllowed: "Agetor may not use the microphone."
            case .noLanguage: "This phone can't write down your language. Choose another one in Agetor's settings, or use the microphone of the keyboard."
            case .noDownload: "Your language couldn't be downloaded. Check your connection, then try again."
            case .noMicrophone: "The microphone can't be used right now. Try again."
            case .nothingHeard: "Nothing was heard."
            case .cutOff: "The last words may be missing. Read the text before you send it."
            }
        }
    }

    /// nil while nothing is recorded.
    public private(set) var phase: Phase?
    /// The field that is written in, or was last.
    public private(set) var field: String?
    public private(set) var trouble: Trouble?
    public private(set) var languages: [String] = []
    /// What the user chose, or nil for the language of the phone.
    public private(set) var chosen: String?

    @ObservationIgnored private let system: any SpeechSystem
    @ObservationIgnored private let store: Store
    @ObservationIgnored private let preferred: [String]
    /// How long the last words may take.
    @ObservationIgnored private let patience: Duration
    @ObservationIgnored private var recording: Recording?
    @ObservationIgnored private var running: Task<Void, Never>?
    @ObservationIgnored private var limit: Task<Void, Never>?
    /// Tells one recording from the next.
    @ObservationIgnored private var turn = 0
    @ObservationIgnored private var read: () -> String = { "" }
    @ObservationIgnored private var write: (String) -> Void = { _ in }
    /// The text of the field without what was heard, and with it.
    @ObservationIgnored private var before = ""
    @ObservationIgnored private var shown = ""

    private static let setting = "dictation"
    /// So that a microphone that somebody forgot doesn't stay on.
    private static let longest = Duration.seconds(600)

    public init(system: any SpeechSystem, store: Store, preferred: [String] = Locale.preferredLanguages, patience: Duration = .seconds(10)) {
        self.system = system
        self.store = store
        self.preferred = preferred
        self.patience = patience
    }

    public func load() async {
        chosen = try? await store.setting(Self.setting)
        languages = await system.languages()
    }

    public var isAvailable: Bool { !languages.isEmpty }

    // MARK: The language

    public func choose(_ language: String?) async {
        chosen = language
        try? await store.set(Self.setting, to: language)
    }

    /// The first language of the phone that can be written down.
    public var automatic: String? { preferred.lazy.compactMap { Self.match($0, in: self.languages) }.first }

    private var language: String? { chosen.flatMap { languages.contains($0) ? $0 : nil } ?? automatic }

    /// The same language, from the same place if there is such a one, or else from where most people speak it.
    static func match(_ wanted: String, in languages: [String]) -> String? {
        func full(_ identifier: String) -> Locale.Language { Locale.Language(identifier: Locale.Language(identifier: identifier).maximalIdentifier) }
        let own = full(wanted)
        guard let code = own.languageCode?.identifier else { return nil }
        let same = languages.map { (name: $0, language: full($0)) }.filter { $0.language.languageCode == own.languageCode && $0.language.script == own.script }
        let usual = full([code, own.script?.identifier].compactMap(\.self).joined(separator: "-")).region
        return (same.first { $0.language.region == own.region } ?? same.first { $0.language.region == usual } ?? same.first)?.name
    }

    // MARK: A recording

    /// Writes at the end of what the field holds.
    public func start(in field: String, read: @escaping () -> String, write: @escaping (String) -> Void) {
        guard phase == nil else { return }
        self.field = field
        trouble = nil
        guard let language else { return trouble = .noLanguage }
        phase = .starting
        turn += 1
        self.read = read
        self.write = write
        before = read()
        shown = before
        let recording = system.listen(in: language)
        self.recording = recording
        running = Task { [turn] in await follow(recording, turn) }
    }

    /// Ends the recording and waits for its last words. False when words can be missing, so that nobody sends the text unread.
    @discardableResult public func finish() async -> Bool {
        guard let running else { return true }
        switch phase {
        case .listening:
            phase = .finishing
            recording?.stop()
            limit?.cancel()
            limit = Task { [patience] in
                guard (try? await Task.sleep(for: patience)) != nil else { return }
                running.cancel()
            }
        case .finishing: break
        // Nothing was said yet.
        default:
            end()
            return true
        }
        await running.value
        return trouble == nil || trouble == .nothingHeard
    }

    /// Ends the recording and writes nothing more.
    public func cancel() { end() }

    /// The user changed the field after a recording, so what went wrong with that is old.
    public func changed(_ text: String, in field: String) {
        if phase == nil, self.field == field, text != shown { trouble = nil }
    }

    private func follow(_ recording: Recording, _ turn: Int) async {
        var failure: (any Error)?
        do {
            for try await update in recording.updates {
                guard turn == self.turn else { return }
                take(update)
            }
        } catch {
            failure = error
        }
        guard turn == self.turn else { return }
        let hasWords = shown != before
        if Task.isCancelled {
            trouble = .cutOff
        } else if let failure {
            trouble =
                switch failure as? SpeechError {
                case .notAllowed: .notAllowed
                case .noLanguage: .noLanguage
                case .noDownload: .noDownload
                case .noMicrophone, nil: hasWords ? .cutOff : .noMicrophone
                }
        } else if !hasWords {
            trouble = .nothingHeard
        }
        end()
    }

    private func take(_ update: Recording.Update) {
        switch update {
        case .downloading: if phase == .starting { phase = .downloading }
        case .listening:
            guard phase == .starting || phase == .downloading else { return }
            phase = .listening(since: .now)
            limit = Task { [weak self] in
                guard (try? await Task.sleep(for: Self.longest)) != nil else { return }
                await self?.finish()
            }
        case .heard(let words):
            // Whoever types meanwhile wants the text as it is now.
            let text = Self.join(before, words)
            guard read() == shown else {
                // Somebody waits for the last words, and there is no place for them any more.
                if phase == .finishing, text != shown { trouble = .cutOff }
                return end()
            }
            guard text != shown else { return }
            shown = text
            write(text)
        }
    }

    private func end() {
        turn += 1
        phase = nil
        limit?.cancel()
        limit = nil
        running?.cancel()
        running = nil
        recording = nil
        read = { "" }
        write = { _ in }
    }

    /// Puts words behind a text, with a space where the language has one.
    public nonisolated static func join(_ text: String, _ words: String) -> String {
        let words = words.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let last = text.unicodeScalars.last, let first = words.unicodeScalars.first else { return text + words }
        let isApart = CharacterSet.whitespacesAndNewlines.contains(last) || "([{¿¡@#/".unicodeScalars.contains(last)
        let isClosing = ".,;:!?)]}%…".unicodeScalars.contains(first)
        return isApart || isClosing || (last.hasNoSpaces && first.hasNoSpaces) ? text + words : text + " " + words
    }
}

extension Unicode.Scalar {
    /// Of a script that is written without spaces between its words: Thai, Lao, Burmese, Khmer, Chinese and Japanese.
    fileprivate var hasNoSpaces: Bool {
        switch value {
        case 0x0E00...0x0EFF, 0x1000...0x109F, 0x1780...0x17FF, 0x3000...0x30FF, 0x3400...0x4DBF, 0x4E00...0x9FFF, 0xFF00...0xFF9F, 0x20000...0x323AF: true
        default: false
        }
    }
}
