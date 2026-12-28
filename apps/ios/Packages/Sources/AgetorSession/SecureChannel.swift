import AgetorCrypto
import AgetorModels

/// The encrypted stream both a session and a pairing run on: one Noise handshake, then whole messages in strict order. Its owner is an
/// actor, and hands what it returns to the relay without a pause in between: the order of the ciphertexts is part of the encryption.
///
/// Every error it throws is final. There is no way back from a frame that is missing, repeated or altered but a new handshake.
struct SecureChannel {
    let tag = Bytes.random(ProtocolConstants.sessionTagBytes)
    private var handshake: Handshake
    private var transport: Handshake.Transport?
    private var reassembler = Reassembler()
    private(set) var sentSinceRekey: UInt64 = 0

    init(_ pattern: Handshake.Pattern, corePublicKey: Bytes) throws {
        handshake = try Handshake(
            pattern: pattern, role: .initiator, prologue: Derive.prologue(corePublicKey: corePublicKey), staticPublicKey: corePublicKey)
    }

    /// What the pairing code, the proof of the session key and every signed decision are bound to. Nil until the handshake is done.
    var handshakeHash: Bytes? { transport?.handshakeHash }

    mutating func hello() throws -> Bytes { try handshake.writeMessage() }

    /// Returns the handshake hash, for the proofs of this phone's keys.
    mutating func finishHandshake(_ answer: Bytes) throws -> Bytes {
        guard try handshake.readMessage(answer).isEmpty else { throw NoiseError.outOfTurn }
        let transport = try handshake.finish()
        self.transport = transport
        return transport.handshakeHash
    }

    mutating func seal(_ message: some ProtocolMessage, id: String) throws -> [Bytes] {
        let parts = try Envelope.seal(AppMessage(type: type(of: message).type.rawValue, id: id, body: message.encoded()))
        guard var transport else { throw NoiseError.notComplete }
        defer { self.transport = transport }
        let sealed = try parts.map { try transport.send.encrypt($0) }
        sentSinceRekey += UInt64(parts.count)
        return sealed
    }

    /// The marker goes out under the old key.
    mutating func rekey() throws -> [Bytes] {
        let marker = try seal(RekeyMessage(), id: "rekey")
        try transport?.send.rekey()
        sentSinceRekey = 0
        return marker
    }

    /// Nil while a message is not complete, for a rekey, and for a type that only a newer Mac knows.
    mutating func open(_ payload: Bytes) throws -> CoreMessage? {
        guard var transport else { throw NoiseError.notComplete }
        defer { self.transport = transport }
        guard let message = try reassembler.push(try transport.receive.decrypt(payload)) else { return nil }
        let parsed = try CoreMessage(type: message.type, body: message.body)
        guard case .rekey? = parsed else { return parsed }
        try transport.receive.rekey()
        return nil
    }
}
