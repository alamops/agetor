@preconcurrency import AVFAudio
import AgetorFeatures
import Foundation

/// A piece of sound, which nobody changes any more.
struct Sound: @unchecked Sendable {
    let buffer: AVAudioPCMBuffer
}

/// The microphone of the phone. One recording has it at a time, and the end of an older one doesn't touch the sound of a newer one.
actor Microphone {
    static let shared = Microphone()

    private var owner: UUID?
    private var engine = AVAudioEngine()
    private var sounds: AsyncStream<Sound>.Continuation?
    private var watches: [any NSObjectProtocol] = []

    /// What it hears from now on, until it is turned off or iOS takes it away.
    func start(_ id: UUID) throws -> AsyncStream<Sound> {
        try Task.checkCancellation()
        if let owner { turnOff(owner) }
        owner = id
        engine = AVAudioEngine()
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .default)
            try session.setActive(true)
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0 else { throw SpeechError.noMicrophone }
            let (stream, sounds) = AsyncStream.makeStream(of: Sound.self)
            self.sounds = sounds
            // It runs on a thread of the sound system, which uses its buffer again.
            input.installTap(onBus: 0, bufferSize: 4096, format: format) { @Sendable buffer, _ in
                if let copy = buffer.copy() as? AVAudioPCMBuffer { sounds.yield(Sound(buffer: copy)) }
            }
            engine.prepare()
            try engine.start()
            watch(id)
            return stream
        } catch {
            turnOff(id)
            throw SpeechError.noMicrophone
        }
    }

    /// Turns it off after the word that is still on its way through the engine.
    func stop(_ id: UUID) async {
        try? await Task.sleep(for: .milliseconds(250))
        turnOff(id)
    }

    func turnOff(_ id: UUID) {
        guard owner == id else { return }
        owner = nil
        for watch in watches { NotificationCenter.default.removeObserver(watch) }
        watches = []
        if let sounds {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            sounds.finish()
        }
        sounds = nil
        // Music that was playing goes on.
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    /// A call comes in, or the microphone changes to another one. What was heard until then counts.
    private func watch(_ id: UUID) {
        let center = NotificationCenter.default
        watches = [
            center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { _ in Task { await Self.shared.turnOff(id) } },
            center.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { _ in Task { await Self.shared.turnOffIfStopped(id) } },
        ]
    }

    private func turnOffIfStopped(_ id: UUID) {
        if !engine.isRunning { turnOff(id) }
    }
}
