import AgetorCrypto
import AgetorModels
import Foundation
import Synchronization

/// The three keys this phone made for one Mac.
public struct PairingKeys: Sendable {
    public let session: any SigningKey
    public let approve: any SigningKey
    /// X25519.
    public let pushPublicKey: Bytes

    public init(session: any SigningKey, approve: any SigningKey, pushPublicKey: Bytes) {
        self.session = session
        self.approve = approve
        self.pushPublicKey = pushPublicKey
    }
}

public struct PairingResult: Sendable, Equatable {
    public let deviceId: Bytes
    public let linkSecret: Bytes
    public let level: RemoteLevel
}

public enum PairingError: Error, Equatable {
    case expired
    /// The code names a relay that Agetor's signed address file doesn't.
    case unknownRelay
    /// The Mac isn't waiting at the relay: its window is closed.
    case macNotWaiting
    /// The Mac ended it: three wrong codes, a cancelled window, or proofs that don't fit.
    case refused
    /// A frame did not decrypt: this is not the Mac whose code was scanned.
    case broken
    case connectionLost
}

private final class Flag: Sendable {
    private let value = Mutex(false)
    var isUp: Bool { value.withLock { $0 } }
    func raise() { value.withLock { $0 = true } }
}

/// The phone's half of a pairing: a handshake that only works with the secret in the QR code, the proof of both keys, then the wait for
/// the six digits to be typed on the Mac.
public struct Pairing: Sendable {
    public static let window: Duration = .seconds(120)

    let invitation: PairingInvitation
    let name: String
    let appVersion: String
    let keys: PairingKeys
    let addresses: Addresses
    let dialer: any RelayDialer
    let timing: Timing

    public init(
        invitation: PairingInvitation, name: String, appVersion: String, keys: PairingKeys, addresses: Addresses,
        dialer: any RelayDialer = WebSocketDialer(),
        timing: Timing = Timing()
    ) {
        self.invitation = invitation
        self.name = name
        self.appVersion = appVersion
        self.keys = keys
        self.addresses = addresses
        self.dialer = dialer
        self.timing = timing
    }

    /// `showCode` gets the six digits once both keys have signed, which takes a Face ID.
    public func run(showCode: @escaping @Sendable (String) async -> Void) async throws -> PairingResult {
        let left = Duration.milliseconds(invitation.expiresAt - Int64(Date().timeIntervalSince1970 * 1000))
        guard left > .zero else { throw PairingError.expired }
        let key = Derive.pairingMailboxKey(pairingSecret: invitation.pairingSecret)
        guard Derive.mailboxId(key: key) == invitation.mailbox else { throw PairingError.broken }
        guard await addresses.allows(relay: invitation.relayURL) else { throw PairingError.unknownRelay }
        let relay = try RelayConnection(relay: invitation.relayURL, keys: [key], dialer: dialer, timing: timing)
        defer { relay.close() }
        return try await withThrowingTaskGroup(of: PairingResult.self) { group in
            let answered = Flag()
            group.addTask { try await exchange(over: relay, answered: answered, showCode: showCode) }
            group.addTask {
                try await Task.sleep(for: timing.answer)
                guard answered.isUp else { throw PairingError.macNotWaiting }
                try await Task.sleep(for: Self.window * 2)
                throw PairingError.expired
            }
            group.addTask {
                // The Mac's own clock decides. A phone whose clock is slow still stops after the longest a window can be open.
                try await Task.sleep(for: min(left, Self.window) + .seconds(2))
                throw PairingError.expired
            }
            defer { group.cancelAll() }
            guard let result = try await group.next() else { throw PairingError.connectionLost }
            return result
        }
    }

    private func exchange(over relay: RelayConnection, answered: Flag, showCode: @Sendable (String) async -> Void) async throws -> PairingResult {
        var channel = try SecureChannel(.nkPsk0(invitation.pairingSecret), corePublicKey: invitation.corePublicKey)
        var greeted = false
        func send(_ frames: [Bytes]) { for frame in frames { relay.send(frame, tag: channel.tag, to: invitation.mailbox) } }
        do {
            for try await event in relay.events {
                switch event {
                case .peer(_, let present):
                    // Nothing is sent before the Mac is there. When it leaves later, its result is already on the way.
                    guard present, !greeted else { continue }
                    greeted = true
                    send([try channel.hello()])
                case .deliver(_, let tag, let payload):
                    guard tag == channel.tag else { continue }
                    if channel.handshakeHash == nil {
                        let hash = try channel.finishHandshake(payload)
                        answered.raise()
                        let request = PairingRequestMessage(
                            name: name, platform: .ios, appVersion: appVersion, sessionPub: keys.session.publicKey,
                            approvePub: keys.approve.publicKey, pushPub: keys.pushPublicKey, sessionSig: try await keys.session.sign(hash),
                            approveSig: try await keys.approve.sign(hash))
                        // The Face ID prompt can stay open for longer than the pairing.
                        try Task.checkCancellation()
                        send(try channel.seal(request, id: "pairing"))
                        await showCode(Derive.pairingCode(handshakeHash: hash))
                        continue
                    }
                    switch try channel.open(payload) {
                    case nil: continue
                    case .pairingResult(let result):
                        return PairingResult(deviceId: result.deviceId, linkSecret: result.linkSecret, level: result.level)
                    case .error: throw PairingError.refused
                    default: throw PairingError.broken
                    }
                case .full: throw PairingError.connectionLost
                case .latency: continue
                }
            }
        } catch is NoiseError {
            throw PairingError.broken
        } catch is EnvelopeError {
            throw PairingError.broken
        } catch is ParseError {
            throw PairingError.broken
        } catch is RelayError {
            throw PairingError.connectionLost
        } catch is URLError {
            throw PairingError.connectionLost
        }
        throw PairingError.connectionLost
    }
}
