@preconcurrency import AVFAudio
import AgetorFeatures
import Foundation
import Speech

/// Apple's speech recognition on the phone itself. It has no way to send sound anywhere: what it may get from Apple is a language, once.
@available(iOS 26, *)
struct PhoneSpeech: SpeechSystem {
    func languages() async -> [String] {
        var locales = await DictationTranscriber.supportedLocales
        if SpeechTranscriber.isAvailable { locales += await SpeechTranscriber.supportedLocales }
        return Set(locales.map { $0.identifier(.bcp47) }).sorted()
    }

    func listen(in language: String) -> Recording {
        let id = UUID()
        let microphone = Microphone.shared
        let updates = AsyncThrowingStream<Recording.Update, any Error> { updates in
            let work = Task {
                do {
                    try await Self.listen(in: language, as: id) { updates.yield($0) }
                    await microphone.turnOff(id)
                    updates.finish()
                } catch {
                    await microphone.turnOff(id)
                    updates.finish(throwing: error)
                }
            }
            updates.onTermination = { _ in
                work.cancel()
                // At once, however long the transcriber takes to end.
                Task { await microphone.turnOff(id) }
            }
        }
        return Recording(updates: updates) { Task { await microphone.stop(id) } }
    }

    private static func listen(
        in language: String, as id: UUID, tell: @escaping @Sendable (Recording.Update) -> Void
    ) async throws {
        guard await AVAudioApplication.requestRecordPermission() else { throw SpeechError.notAllowed }
        let transcriber = try await Transcriber(language)
        try await transcriber.install { tell(.downloading) }
        // The microphone comes first, and what it hears waits: the rest takes a moment, and the user is already speaking.
        let sounds = try await Microphone.shared.start(id)
        tell(.listening)
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber.module]) else { throw SpeechError.noMicrophone }
        let analyzer = SpeechAnalyzer(modules: [transcriber.module])
        do {
            if case .dictation = transcriber {
                let context = AnalysisContext()
                context.contextualStrings[.general] = words
                try? await analyzer.setContext(context)
            }
            let (input, feed) = AsyncStream.makeStream(of: AnalyzerInput.self)
            try await analyzer.start(inputSequence: input)
            let converter = SoundConverter(to: format)
            try await withThrowingTaskGroup(of: Void.self) { group in
                group.addTask { try await transcriber.read { tell(.heard($0)) } }
                group.addTask {
                    for await sound in sounds { feed.yield(AnalyzerInput(buffer: try converter.convert(sound).buffer)) }
                    feed.finish()
                    try Task.checkCancellation()
                    try await analyzer.finalizeAndFinishThroughEndOfInput()
                }
                do {
                    for try await _ in group {}
                } catch {
                    // The other one would wait for ever.
                    group.cancelAll()
                    await Microphone.shared.turnOff(id)
                    await analyzer.cancelAndFinishNow()
                    throw error
                }
            }
        } catch {
            // iOS allows a few at a time only.
            await analyzer.cancelAndFinishNow()
            throw error
        }
    }

    /// What people say to a coding agent and a dictionary doesn't have. Apple takes 100 at most.
    private static let words = [
        "Agetor", "Claude", "Claude Code", "Codex", "OpenCode", "Gemini", "Copilot", "Git", "GitHub", "GitLab", "Bitbucket", "pull request", "merge request",
        "commit", "rebase", "worktree", "repository", "monorepo", "diff", "changelog", "endpoint", "webhook", "localhost", "API", "GraphQL", "JSON", "YAML",
        "SQLite", "Postgres", "Redis", "TypeScript", "JavaScript", "Node.js", "Bun", "npm", "React", "Next.js", "Vite", "Tailwind", "SwiftUI", "Kotlin", "Docker",
        "Kubernetes", "Cloudflare", "Vercel", "OAuth", "WebSocket", "CLI", "SDK", "VS Code", "Xcode", "MCP", "refactor", "async", "middleware", "linter",
        "typecheck", "CI", "pipeline", "stack trace", "regex", "README",
    ]
}

/// The newer of Apple's two where it knows the language, or else the one behind the microphone of the keyboard, which knows more of them.
@available(iOS 26, *)
private enum Transcriber {
    case speech(SpeechTranscriber)
    case dictation(DictationTranscriber)

    init(_ language: String) async throws {
        func find(in locales: [Locale]) -> Locale? { locales.first { $0.identifier(.bcp47) == language } }
        if SpeechTranscriber.isAvailable, let locale = find(in: await SpeechTranscriber.supportedLocales) {
            self = .speech(SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: []))
        } else if let locale = find(in: await DictationTranscriber.supportedLocales) {
            self = .dictation(DictationTranscriber(locale: locale, preset: .progressiveLongDictation))
        } else {
            throw SpeechError.noLanguage
        }
    }

    var module: any SpeechModule {
        switch self {
        case .speech(let transcriber): transcriber
        case .dictation(let transcriber): transcriber
        }
    }

    /// Gets the language if the phone doesn't have it.
    func install(willDownload: () -> Void) async throws {
        guard await AssetInventory.status(forModules: [module]) != .installed else { return }
        willDownload()
        do {
            // An app may hold on to a few languages only.
            let held = await AssetInventory.reservedLocales
            if held.count >= AssetInventory.maximumReservedLocales, let first = held.first { _ = await AssetInventory.release(reservedLocale: first) }
            try await AssetInventory.assetInstallationRequest(supporting: [module])?.downloadAndInstall()
        } catch {
            throw SpeechError.noDownload
        }
    }

    /// Hands on all of the text each time. A phrase comes again and again until it is final.
    func read(_ tell: (String) -> Void) async throws {
        var settled = ""
        func take(_ text: AttributedString, _ isFinal: Bool) {
            let text = String(text.characters)
            // A phrase can come with its own space or line, or without.
            let isApart = text.first?.isWhitespace == true || settled.last?.isWhitespace == true
            let all = isApart ? settled + text : Dictation.join(settled, text)
            tell(all)
            if isFinal { settled = all }
        }
        switch self {
        case .speech(let transcriber): for try await result in transcriber.results { take(result.text, result.isFinal) }
        case .dictation(let transcriber): for try await result in transcriber.results { take(result.text, result.isFinal) }
        }
    }
}

/// From the sound of the microphone to what the transcriber takes. One task uses it.
private final class SoundConverter: @unchecked Sendable {
    private let format: AVAudioFormat
    private var converter: AVAudioConverter?

    init(to format: AVAudioFormat) { self.format = format }

    func convert(_ sound: Sound) throws -> Sound {
        let from = sound.buffer.format
        if from == format { return sound }
        if converter?.inputFormat != from {
            converter = AVAudioConverter(from: from, to: format)
            converter?.primeMethod = .none
        }
        let frames = AVAudioFrameCount(Double(sound.buffer.frameLength) * format.sampleRate / from.sampleRate) + 1024
        guard let converter, let result = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else { throw SpeechError.noMicrophone }
        nonisolated(unsafe) var isTaken = false
        var problem: NSError?
        converter.convert(to: result, error: &problem) { _, status in
            status.pointee = isTaken ? .noDataNow : .haveData
            defer { isTaken = true }
            return isTaken ? nil : sound.buffer
        }
        if problem != nil { throw SpeechError.noMicrophone }
        return Sound(buffer: result)
    }
}
