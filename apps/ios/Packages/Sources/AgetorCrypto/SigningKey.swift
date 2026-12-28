import CryptoKit
import Foundation

/// A P-256 key of this phone. In a release build it never leaves the Secure Enclave (`AgetorStore`); tests and the demo keep theirs in
/// memory.
public protocol SigningKey: Sendable {
    /// Uncompressed, 65 bytes.
    var publicKey: Bytes { get }
    /// `r ‖ s` over SHA-256 of the message. The approve key asks for Face ID here.
    func sign(_ message: Bytes) async throws -> Bytes
}

public struct MemoryKey: SigningKey {
    private let key: P256.Signing.PrivateKey

    public init() { key = P256.Signing.PrivateKey() }
    public init(rawValue: Bytes) throws { key = try P256.Signing.PrivateKey(rawRepresentation: rawValue) }

    public var rawValue: Bytes { Bytes(key.rawRepresentation) }
    public var publicKey: Bytes { Bytes(key.publicKey.x963Representation) }
    public func sign(_ message: Bytes) throws -> Bytes { Bytes(try key.signature(for: message).rawRepresentation) }
}
