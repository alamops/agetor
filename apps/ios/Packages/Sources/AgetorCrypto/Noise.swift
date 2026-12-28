import CryptoKit
import Foundation

public enum NoiseError: Error, Equatable {
    case decryptionFailed
    case messageTooShort
    case badKey
    case outOfTurn
    case notComplete
    case failedEarlier
    case nonceExhausted
}

/// One direction of transport: a key and a 64-bit counter that is never sent. A replayed, reordered or altered message fails to decrypt.
public struct CipherState: Sendable {
    private var key: SymmetricKey?
    public private(set) var nonce: UInt64

    init(key: SymmetricKey? = nil, nonce: UInt64 = 0) {
        self.key = key
        self.nonce = nonce
    }

    /// ChaChaPoly's nonce in Noise: four zero bytes, then the counter little-endian.
    private static func nonceData(_ n: UInt64) throws -> ChaChaPoly.Nonce {
        try ChaChaPoly.Nonce(data: Bytes(repeating: 0, count: 4) + bigEndian(n).reversed())
    }

    public mutating func encrypt(_ plaintext: Bytes, ad: Bytes = []) throws -> Bytes {
        guard let key else { return plaintext }
        guard nonce < .max else { throw NoiseError.nonceExhausted }
        let box = try ChaChaPoly.seal(plaintext, using: key, nonce: Self.nonceData(nonce), authenticating: ad)
        nonce += 1
        return Bytes(box.ciphertext) + Bytes(box.tag)
    }

    /// A failure leaves the counter where it was.
    public mutating func decrypt(_ ciphertext: Bytes, ad: Bytes = []) throws -> Bytes {
        guard let key else { return ciphertext }
        guard nonce < .max else { throw NoiseError.nonceExhausted }
        guard ciphertext.count >= ProtocolConstants.aeadTagBytes else { throw NoiseError.messageTooShort }
        let split = ciphertext.count - ProtocolConstants.aeadTagBytes
        do {
            let box = try ChaChaPoly.SealedBox(nonce: Self.nonceData(nonce), ciphertext: ciphertext[..<split], tag: ciphertext[split...])
            let plaintext = Bytes(try ChaChaPoly.open(box, using: key, authenticating: ad))
            nonce += 1
            return plaintext
        } catch {
            throw NoiseError.decryptionFailed
        }
    }

    /// Noise REKEY(): the encryption of 32 zero bytes under the largest nonce. The counter goes on.
    public mutating func rekey() throws {
        guard let key else { throw NoiseError.notComplete }
        let box = try ChaChaPoly.seal(Bytes(repeating: 0, count: 32), using: key, nonce: Self.nonceData(.max))
        self.key = SymmetricKey(data: box.ciphertext)
    }
}

private struct SymmetricState: Sendable {
    var chainingKey: Bytes
    var hash: Bytes
    var cipher = CipherState()

    init(protocolName: String) {
        let name = Bytes(protocolName.utf8)
        hash = name.count <= 32 ? name + Bytes(repeating: 0, count: 32 - name.count) : Bytes(SHA256.hash(data: name))
        chainingKey = hash
    }

    private static func hmac(_ key: Bytes, _ data: Bytes) -> Bytes {
        Bytes(HMAC<SHA256>.authenticationCode(for: data, using: SymmetricKey(data: key)))
    }

    private func hkdf(_ input: Bytes) -> (Bytes, Bytes, Bytes) {
        let temporary = Self.hmac(chainingKey, input)
        let first = Self.hmac(temporary, [1])
        let second = Self.hmac(temporary, first + [2])
        return (first, second, Self.hmac(temporary, second + [3]))
    }

    mutating func mixHash(_ data: Bytes) { hash = Bytes(SHA256.hash(data: hash + data)) }

    mutating func mixKey(_ input: Bytes) {
        let (next, key, _) = hkdf(input)
        chainingKey = next
        cipher = CipherState(key: SymmetricKey(data: key))
    }

    mutating func mixKeyAndHash(_ input: Bytes) {
        let (next, mix, key) = hkdf(input)
        chainingKey = next
        mixHash(mix)
        cipher = CipherState(key: SymmetricKey(data: key))
    }

    mutating func encryptAndHash(_ plaintext: Bytes) throws -> Bytes {
        let ciphertext = try cipher.encrypt(plaintext, ad: hash)
        mixHash(ciphertext)
        return ciphertext
    }

    mutating func decryptAndHash(_ ciphertext: Bytes) throws -> Bytes {
        let plaintext = try cipher.decrypt(ciphertext, ad: hash)
        mixHash(ciphertext)
        return plaintext
    }

    func split() -> (CipherState, CipherState) {
        let (first, second, _) = hkdf([])
        return (CipherState(key: SymmetricKey(data: first)), CipherState(key: SymmetricKey(data: second)))
    }
}

/// `Noise_NK` for every session and `Noise_NKpsk0` for pairing, both `_25519_ChaChaPoly_SHA256`. There is no other suite and nothing to
/// negotiate. The phone is always the initiator; the responder is here for the tests and the built-in demo.
public struct Handshake: Sendable {
    public enum Pattern: Sendable, Equatable {
        case nk
        /// With the 32-byte pre-shared key (the pairing secret).
        case nkPsk0(Bytes)

        var protocolName: String {
            switch self {
            case .nk: "Noise_NK_25519_ChaChaPoly_SHA256"
            case .nkPsk0: "Noise_NKpsk0_25519_ChaChaPoly_SHA256"
            }
        }
    }

    public enum Role: Sendable {
        case initiator
        /// With the static private key.
        case responder(Bytes)
    }

    private enum Step { case first, second, done, failed }

    private var symmetric: SymmetricState
    private let isInitiator: Bool
    private let responderSecret: Bytes?
    private let psk: Bytes?
    private let remoteStatic: Bytes
    private let ephemeral: Curve25519.KeyAgreement.PrivateKey
    private var remoteEphemeral: Bytes?
    private var step = Step.first

    /// `ephemeral` is for the vectors only; without it a random key is drawn.
    public init(pattern: Pattern, role: Role, prologue: Bytes, staticPublicKey: Bytes, ephemeral: Bytes? = nil) throws {
        guard staticPublicKey.count == 32 else { throw NoiseError.badKey }
        if case .nkPsk0(let key) = pattern {
            guard key.count == 32 else { throw NoiseError.badKey }
            psk = key
        } else {
            psk = nil
        }
        if case .responder(let secret) = role {
            responderSecret = secret
            isInitiator = false
        } else {
            responderSecret = nil
            isInitiator = true
        }
        self.ephemeral = try ephemeral.map { try .init(rawRepresentation: $0) } ?? .init()
        remoteStatic = staticPublicKey
        symmetric = SymmetricState(protocolName: pattern.protocolName)
        symmetric.mixHash(prologue)
        symmetric.mixHash(staticPublicKey)
    }

    private static func agree(_ secret: Curve25519.KeyAgreement.PrivateKey, _ publicKey: Bytes) throws -> Bytes {
        guard let key = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: publicKey),
            let shared = try? secret.sharedSecretFromKeyAgreement(with: key)
        else { throw NoiseError.badKey }
        let bytes = shared.withUnsafeBytes { Bytes($0) }
        guard !bytes.isAllZero else { throw NoiseError.badKey }
        return bytes
    }

    /// Checks whose turn it is; `failed` unless the caller finishes the step.
    private mutating func begin(writing: Bool) throws -> Step {
        switch step {
        case .failed: throw NoiseError.failedEarlier
        case .done: throw NoiseError.outOfTurn
        case .first where writing != isInitiator: throw NoiseError.outOfTurn
        case .second where writing == isInitiator: throw NoiseError.outOfTurn
        default: break
        }
        defer { step = .failed }
        return step
    }

    public mutating func writeMessage(_ payload: Bytes = []) throws -> Bytes {
        let current = try begin(writing: true)
        let publicKey = Bytes(ephemeral.publicKey.rawRepresentation)
        if current == .first, let psk { symmetric.mixKeyAndHash(psk) }
        symmetric.mixHash(publicKey)
        if psk != nil { symmetric.mixKey(publicKey) }
        symmetric.mixKey(try Self.agree(ephemeral, current == .first ? remoteStatic : remoteEphemeral ?? []))
        let out = publicKey + (try symmetric.encryptAndHash(payload))
        step = current == .first ? .second : .done
        return out
    }

    public mutating func readMessage(_ message: Bytes) throws -> Bytes {
        let current = try begin(writing: false)
        guard message.count >= 32 + ProtocolConstants.aeadTagBytes else { throw NoiseError.messageTooShort }
        let remote = Bytes(message[..<32])
        remoteEphemeral = remote
        if current == .first, let psk { symmetric.mixKeyAndHash(psk) }
        symmetric.mixHash(remote)
        if psk != nil { symmetric.mixKey(remote) }
        if current == .first {
            guard let responderSecret, let key = try? Curve25519.KeyAgreement.PrivateKey(rawRepresentation: responderSecret) else {
                throw NoiseError.badKey
            }
            symmetric.mixKey(try Self.agree(key, remote))
        } else {
            symmetric.mixKey(try Self.agree(ephemeral, remote))
        }
        let payload = try symmetric.decryptAndHash(Bytes(message[32...]))
        step = current == .first ? .second : .done
        return payload
    }

    public struct Transport: Sendable {
        public var send: CipherState
        public var receive: CipherState
        /// What the channel binding, the pairing code and every signed decision are bound to.
        public let handshakeHash: Bytes
    }

    public func finish() throws -> Transport {
        guard step == .done else { throw NoiseError.notComplete }
        let (first, second) = symmetric.split()
        return Transport(send: isInitiator ? first : second, receive: isInitiator ? second : first, handshakeHash: symmetric.hash)
    }
}
