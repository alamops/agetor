import AgetorCrypto
import CryptoKit
import Foundation
import Synchronization

@testable import AgetorModels
@testable import AgetorSession

/// A relay and the Mac behind it in one: it answers the phone's frames, speaks the Mac's side of the handshake, and lets a test break things.
actor FakeMac {
    struct Settings {
        var present = true
        /// The one relay where the Mac is, if it isn't at all of them.
        var relay: String?
        var welcomes = true
        /// A relay that takes connections and says nothing.
        var deadRelay: String?
        var protocolVersion: Int64 = 1
        var minimumVersion: Int64 = 1
        /// Another static key than the one the phone pinned.
        var otherKey = false
        var refusesPairing = false
        var wrongHash = false
    }

    let key = Curve25519.KeyAgreement.PrivateKey()
    let linkSecret = Bytes.random(32)
    let deviceId = Bytes.random(16)
    let phoneKey = MemoryKey()
    let approveKey = MemoryKey()
    var settings: Settings

    nonisolated var publicKey: Bytes { Bytes(key.publicKey.rawRepresentation) }

    private var socket: FakeSocket?
    private var mailboxes: [Bytes] = []
    private var mailbox = Bytes()
    private var tag = Bytes()
    private var seq: UInt64 = 0
    private var transport: Handshake.Transport?
    private var reassembler = Reassembler()
    private var pairingSecret: Bytes?

    private(set) var dials = 0
    private(set) var urls: [URL] = []
    private(set) var handshakes = 0
    private(set) var bindings = 0
    private(set) var requests: [RequestMessage] = []
    private(set) var subscriptions: [SubscribeTaskMessage] = []
    private(set) var unlocks: [UnlockMessage] = []
    /// What came for live views and terminals, each as the text of its JSON.
    private(set) var live: [String] = []
    private(set) var rekeys = 0
    private(set) var challenges = 0
    private(set) var acknowledged: UInt64 = 0
    private(set) var arrivals: [ContinuousClock.Instant] = []
    /// Answers a call; nil leaves it without an answer.
    var answer: @Sendable (RequestMessage) -> (status: Int64, body: String)? = { _ in (200, "{}") }

    init(settings: Settings = Settings()) { self.settings = settings }

    func change(_ body: (inout Settings) -> Void) { body(&settings) }
    func answer(_ body: @escaping @Sendable (RequestMessage) -> (status: Int64, body: String)?) { answer = body }

    nonisolated var paired: PairedMac {
        PairedMac(deviceId: deviceId, corePublicKey: publicKey, linkSecret: linkSecret, sessionKey: phoneKey)
    }

    nonisolated func dialer() -> any RelayDialer { Dialer(mac: self) }

    private struct Dialer: RelayDialer {
        let mac: FakeMac
        func dial(_ url: URL) -> any RelaySocket {
            let socket = FakeSocket(mac: mac)
            socket.start(url)
            return socket
        }
    }

    // MARK: The relay

    func connected(_ new: FakeSocket, _ url: URL) {
        socket = new
        dials += 1
        urls.append(url)
        transport = nil
    }

    func received(_ bytes: Bytes, from sender: FakeSocket) throws {
        guard socket === sender else { return }
        arrivals.append(.now)
        switch try RelayFrame(decoding: bytes) {
        case .hello(let role, let keys):
            guard role == .device, settings.welcomes else { return }
            if let dead = settings.deadRelay, urls.last?.absoluteString.hasPrefix(dead) == true { return }
            mailboxes = keys.map { Derive.mailboxId(key: $0) }
            put(.welcome(ids: mailboxes, queued: 0))
            let isHere = settings.present && (settings.relay.map { urls.last?.absoluteString.hasPrefix($0) == true } ?? true)
            for mailbox in mailboxes { put(.peer(mailbox: mailbox, present: isHere)) }
        case .ping: put(.pong)
        case .ack(_, let seq): acknowledged = max(acknowledged, seq)
        case .send(let mailbox, let tag, let payload): try message(mailbox, tag, payload)
        default: break
        }
    }

    private func put(_ frame: RelayFrame) { if let bytes = try? frame.encoded() { socket?.output.yield(bytes) } }

    func appear(_ present: Bool) {
        settings.present = present
        transport = nil
        for mailbox in mailboxes { put(.peer(mailbox: mailbox, present: present)) }
    }

    /// The relay says it of the mailbox that the session uses, and of no other.
    func leaveTheMailbox() {
        transport = nil
        put(.peer(mailbox: mailbox, present: false))
    }

    func hangUp() { socket?.output.finish() }
    func replace() { put(.replaced(mailbox: mailboxes[0])) }
    func sayFull() { put(.full(mailbox: mailbox)) }

    func deliver(_ payload: Bytes, tag: Bytes? = nil, again: Bool = false) {
        if !again { seq += 1 }
        put(.deliver(mailbox: mailbox, seq: seq, tag: tag ?? self.tag, payload: payload))
    }

    // MARK: The Mac

    func waitForPairing(_ secret: Bytes) { pairingSecret = secret }

    private func message(_ mailbox: Bytes, _ tag: Bytes, _ payload: Bytes) throws {
        if tag != self.tag || transport == nil {
            self.mailbox = mailbox
            self.tag = tag
            handshakes += 1
            let own = settings.otherKey ? Curve25519.KeyAgreement.PrivateKey() : key
            let publicKey = Bytes(own.publicKey.rawRepresentation)
            var handshake = try Handshake(
                pattern: pairingSecret.map { .nkPsk0($0) } ?? .nk, role: .responder(Bytes(own.rawRepresentation)),
                prologue: Derive.prologue(corePublicKey: publicKey), staticPublicKey: publicKey)
            // Like the real one, silent about what it can't read.
            guard (try? handshake.readMessage(payload)) != nil else { return }
            deliver(try handshake.writeMessage())
            transport = try handshake.finish()
            reassembler = Reassembler()
            return
        }
        guard let message = try reassembler.push(try transport!.receive.decrypt(payload)) else { return }
        let json = try JSONValue(strict: message.body)
        switch MessageType(rawValue: message.type) {
        case .binding:
            let binding = try BindingMessage(strict: json, at: "binding")
            guard ES256.verify(publicKey: phoneKey.publicKey, message: transport!.handshakeHash, signature: binding.sig) else { return }
            bindings += 1
            try send(
                HelloMessage(
                    protocolVersion: settings.protocolVersion, minProtocolVersion: settings.minimumVersion, deviceId: deviceId, level: .operate,
                    routes: [], auditHead: nil, clock: Int64(Date().timeIntervalSince1970 * 1000) + 60_000, macName: "Test Mac"))
        case .pairingRequest:
            let request = try PairingRequestMessage(strict: json, at: "pairing-request")
            let hash = transport!.handshakeHash
            guard !settings.refusesPairing, ES256.verify(publicKey: request.sessionPub, message: hash, signature: request.sessionSig),
                ES256.verify(publicKey: request.approvePub, message: hash, signature: request.approveSig)
            else { return try send(ErrorMessage(id: nil, code: "pairing-failed", message: "")) }
            pairingCode = Derive.pairingCode(handshakeHash: hash)
            try send(PairingResultMessage(deviceId: deviceId, linkSecret: linkSecret, level: .respond))
        case .request:
            let request = try RequestMessage(strict: json, at: "request")
            requests.append(request)
            if let result = answer(request) { try respond(request.id, result.status, result.body) }
        case .subscribeTask: subscriptions.append(try SubscribeTaskMessage(strict: json, at: "subscribe"))
        case .liveOpen:
            let open = try LiveOpenMessage(strict: json, at: "live-open")
            live.append("open \(open.taskId)")
            guard !unlocks.isEmpty else { return try send(ErrorMessage(id: open.id, code: "unlock", message: "")) }
            try send(OkMessage(id: open.id))
        case .terminalOpen:
            let open = try TerminalOpenMessage(strict: json, at: "terminal-open")
            live.append("terminal \(open.owner)")
            guard !unlocks.isEmpty else { return try send(ErrorMessage(id: open.id, code: "unlock", message: "")) }
            try send(OkMessage(id: open.id))
        case .liveShow, .liveDrawn, .liveAct, .liveClose, .terminalShow, .terminalDrawn, .terminalAct, .terminalClose: live.append(String(decoding: message.body, as: UTF8.self))
        case .rekey:
            try transport!.receive.rekey()
            rekeys += 1
        case .unlock:
            let unlock = try UnlockMessage(strict: json, at: "unlock")
            unlocks.append(unlock)
            try send(UnlockOkMessage(id: unlock.id, expiresAt: unlock.payload.expiresAt))
        case .challenge:
            let ask = try ChallengeMessage(strict: json, at: "challenge")
            try send(
                ChallengeIssuedMessage(
                    id: ask.id, challenge: Bytes(repeating: 5, count: 16), contentBytes: Bytes("{\"plan\":1}".utf8),
                    contentHash: Derive.contentHash(Bytes((settings.wrongHash ? "{}" : "{\"plan\":1}").utf8)), expiresAt: 0))
            challenges += 1
        default: break
        }
    }

    private(set) var pairingCode: String?
    var handshakeHash: Bytes? { transport?.handshakeHash }

    func respond(_ id: String, _ status: Int64, _ body: String) throws {
        try send(ResponseMessage(id: id, status: status, contentType: "application/json", encoding: .utf8, body: body), id: id)
    }

    func seal(_ message: some ProtocolMessage, id: String = "m") throws -> [Bytes] {
        try Envelope.seal(AppMessage(type: type(of: message).type.rawValue, id: id, body: message.encoded())).map {
            try transport!.send.encrypt($0)
        }
    }

    func send(_ message: some ProtocolMessage, id: String = "m") throws { for frame in try seal(message, id: id) { deliver(frame) } }

    func send(_ picture: LivePictureMessage, _ bytes: Bytes) throws {
        try sendEnvelope(AppMessage(type: "live-picture", id: "m", body: picture.encoded() + [UInt8(ascii: "\n")] + bytes))
    }

    func sendEnvelope(_ message: AppMessage) throws {
        for plaintext in try Envelope.seal(message) { deliver(try transport!.send.encrypt(plaintext)) }
    }

    func rekey() throws {
        try send(RekeyMessage())
        try transport!.send.rekey()
    }
}

final class FakeSocket: RelaySocket {
    private let mac: FakeMac
    private let frames: AsyncStream<Bytes>
    let output: AsyncStream<Bytes>.Continuation
    private let input: AsyncStream<Bytes>.Continuation
    private let toMac: AsyncStream<Bytes>

    init(mac: FakeMac) {
        self.mac = mac
        (frames, output) = AsyncStream.makeStream(of: Bytes.self)
        (toMac, input) = AsyncStream.makeStream(of: Bytes.self)
    }

    func start(_ url: URL) {
        Task {
            await mac.connected(self, url)
            for await frame in toMac { try await mac.received(frame, from: self) }
        }
    }

    func send(_ frame: Bytes) async throws { input.yield(frame) }

    func receive() async throws -> Bytes {
        for await frame in frames { return frame }
        throw URLError(.networkConnectionLost)
    }

    func close() {
        output.finish()
        input.finish()
    }
}

/// Waits until something is so, for ten seconds at most.
func eventually(_ what: String = "it", _ condition: () async throws -> Bool) async throws {
    let end = ContinuousClock.now + .seconds(10)
    while try await !condition() {
        guard ContinuousClock.now < end else { throw TimedOut(what: what) }
        try await Task.sleep(for: .milliseconds(5))
    }
}

struct TimedOut: Error { let what: String }

extension Timing {
    static var quick: Timing {
        var timing = Timing()
        timing.answer = .seconds(5)
        timing.request = .seconds(5)
        timing.call = .seconds(15)
        timing.firstRetry = .milliseconds(10)
        timing.lastRetry = .milliseconds(50)
        return timing
    }

    /// For the tests that wait for a timeout.
    static var impatient: Timing {
        var timing = Timing.quick
        timing.answer = .milliseconds(300)
        timing.request = .milliseconds(500)
        return timing
    }
}
