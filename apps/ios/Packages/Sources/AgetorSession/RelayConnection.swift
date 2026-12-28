import AgetorCrypto
import Foundation
import Synchronization

public enum RelayError: Error, Equatable {
    case badAddress
    case badFrame
    case timedOut
    /// This phone joined the same mailboxes with a newer connection. Reconnecting would only push that one out.
    case replaced
}

enum RelayEvent: Sendable, Equatable {
    case deliver(mailbox: Bytes, tag: Bytes, payload: Bytes)
    /// The Mac joined or left. The relay says so for every mailbox right after the welcome.
    case peer(mailbox: Bytes, present: Bool)
    /// The Mac's queue is full, and the relay dropped a frame of ours.
    case full
    case latency(Duration)
}

/// One connection to the relay, as a `device` in the mailboxes of the given keys (docs/specs/remote-relay-contract.md).
///
/// It acknowledges each frame as it arrives, drops a frame it already took, answers and sends pings, and keeps under the relay's limits:
/// the relay drops what is over them without a word, and one dropped frame ends a session.
final class RelayConnection: Sendable {
    /// The relay lets 50 frames a second and 2 MB in 10 seconds through, acknowledgements included.
    static let shortestPause: Duration = .milliseconds(23)
    static let bytesPerSecond = 160_000

    let mailboxes: [Bytes]
    /// Ends when the connection does, with the reason.
    let events: AsyncThrowingStream<RelayEvent, any Error>

    private struct State {
        var frames: [RelayFrame] = []
        /// The highest number taken per mailbox, and whether the relay still has to hear about it. An acknowledgement covers all before it.
        var taken: [Bytes: UInt64] = [:]
        var unacknowledged: [Bytes] = []
        var frameWasLast = false
        var welcomed = false
        var pingedAt: ContinuousClock.Instant?

        mutating func next() -> RelayFrame? {
            // Acknowledgements and frames take turns, so neither holds up the other.
            if !unacknowledged.isEmpty, frameWasLast || frames.isEmpty {
                frameWasLast = false
                let mailbox = unacknowledged.removeFirst()
                return .ack(mailbox: mailbox, seq: taken[mailbox] ?? 0)
            }
            guard !frames.isEmpty else { return nil }
            frameWasLast = true
            return frames.removeFirst()
        }
    }

    private let state = Mutex(State())
    private let wake: AsyncStream<Void>.Continuation
    private let output: AsyncThrowingStream<RelayEvent, any Error>.Continuation
    private let work: Mutex<Task<Void, Never>?> = Mutex(nil)

    /// `<relay>/v1/<id of the first mailbox>`. The id tells the relay where to put the connection and proves nothing.
    static func address(relay: String, firstMailbox: Bytes) throws -> URL {
        var base = relay[...]
        while base.hasSuffix("/") { base = base.dropLast() }
        guard let url = URL(string: "\(base)/v1/\(firstMailbox.hex)"), url.scheme == "wss" || url.scheme == "ws", url.host() != nil else {
            throw RelayError.badAddress
        }
        return url
    }

    init(relay: String, keys: [Bytes], dialer: any RelayDialer, timing: Timing) throws {
        mailboxes = keys.map { Derive.mailboxId(key: $0) }
        let url = try Self.address(relay: relay, firstMailbox: mailboxes[0])
        let (events, output) = AsyncThrowingStream.makeStream(of: RelayEvent.self)
        let (wakeups, wake) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        self.events = events
        self.output = output
        self.wake = wake
        let socket = dialer.dial(url)
        enqueue(.hello(role: .device, keys: keys))
        let task = Task { [self] in
            do {
                try await withThrowingTaskGroup(of: Void.self) { group in
                    group.addTask { try await self.read(socket) }
                    group.addTask { try await self.write(socket, wakeups) }
                    group.addTask { try await self.keepAlive(timing) }
                    defer {
                        group.cancelAll()
                        // Without this the pending `receive` would wait on.
                        socket.close()
                    }
                    try await group.next()
                }
                output.finish()
            } catch {
                output.finish(throwing: error)
            }
        }
        work.withLock { $0 = task }
        output.onTermination = { _ in
            task.cancel()
            socket.close()
        }
    }

    func close() { output.finish() }

    /// Frames leave in the order they are given.
    func send(_ payload: Bytes, tag: Bytes, to mailbox: Bytes) { enqueue(.send(mailbox: mailbox, tag: tag, payload: payload)) }

    private func enqueue(_ frame: RelayFrame) {
        state.withLock { $0.frames.append(frame) }
        wake.yield()
    }

    private func write(_ socket: any RelaySocket, _ wakeups: AsyncStream<Void>) async throws {
        for await _ in wakeups {
            while let frame = state.withLock({ $0.next() }) {
                let bytes = try frame.encoded()
                let now = ContinuousClock.now
                if frame == .ping { state.withLock { $0.pingedAt = now } }
                try await socket.send(bytes)
                let pause = max(Self.shortestPause, .seconds(Double(bytes.count) / Double(Self.bytesPerSecond)))
                try await Task.sleep(until: now + pause, clock: .continuous)
            }
        }
        try Task.checkCancellation()
    }

    private func read(_ socket: any RelaySocket) async throws {
        while true {
            let frame = try RelayFrame(decoding: try await socket.receive())
            switch frame {
            case .welcome(let ids, _):
                guard Set(ids) == Set(mailboxes) else { throw RelayError.badFrame }
                state.withLock { $0.welcomed = true }
                enqueue(.ping)
            case .deliver(let mailbox, let seq, let tag, let payload):
                guard mailboxes.contains(mailbox) else { throw RelayError.badFrame }
                let isNew = state.withLock { state in
                    if !state.unacknowledged.contains(mailbox) { state.unacknowledged.append(mailbox) }
                    guard seq > state.taken[mailbox] ?? 0 else { return false }
                    state.taken[mailbox] = seq
                    return true
                }
                wake.yield()
                if isNew { output.yield(.deliver(mailbox: mailbox, tag: tag, payload: payload)) }
            case .peer(let mailbox, let present): output.yield(.peer(mailbox: mailbox, present: present))
            case .full: output.yield(.full)
            case .replaced: throw RelayError.replaced
            case .ping: enqueue(.pong)
            case .pong:
                let sent = state.withLock { state in
                    defer { state.pingedAt = nil }
                    return state.pingedAt
                }
                if let sent { output.yield(.latency(ContinuousClock.now - sent)) }
            case .hello, .send, .ack: throw RelayError.badFrame
            }
        }
    }

    private func keepAlive(_ timing: Timing) async throws {
        // The mailboxes are those of the day it started and the day before, and the Mac moves on with the date.
        let end = ContinuousClock.now + timing.lifetime
        try await Task.sleep(for: timing.answer)
        guard state.withLock({ $0.welcomed }) else { throw RelayError.timedOut }
        while ContinuousClock.now < end {
            try await Task.sleep(for: timing.ping)
            enqueue(.ping)
            try await Task.sleep(for: timing.answer)
            guard state.withLock({ $0.pingedAt == nil }) else { throw RelayError.timedOut }
        }
    }
}
