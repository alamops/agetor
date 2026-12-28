import AgetorCrypto
import Foundation
import Synchronization

/// What the phone keeps secret for one Mac.
public enum Secret: String, Sendable, CaseIterable {
    /// Both signing keys as the Secure Enclave wrapped them: useless anywhere but in this phone's own.
    case session, approve
    /// X25519. The only one that the notification extension can read.
    case push
    case link
    case gatewayKey, gatewayReference
}

public protocol SecretStore: Sendable {
    func read(_ secret: Secret, of mac: String) throws -> Bytes?
    func write(_ value: Bytes, as secret: Secret, of mac: String) throws
    func delete(_ secret: Secret, of mac: String) throws
    func deleteEverything() throws
}

/// For tests and the demo.
public final class MemorySecrets: SecretStore {
    private struct Name: Hashable {
        let secret: Secret
        let mac: String
    }

    private let values = Mutex<[Name: Bytes]>([:])

    public init() {}

    public var isEmpty: Bool { values.withLock { $0.isEmpty } }
    public func read(_ secret: Secret, of mac: String) -> Bytes? { values.withLock { $0[Name(secret: secret, mac: mac)] } }
    public func write(_ value: Bytes, as secret: Secret, of mac: String) { values.withLock { $0[Name(secret: secret, mac: mac)] = value } }
    public func delete(_ secret: Secret, of mac: String) { values.withLock { $0[Name(secret: secret, mac: mac)] = nil } }
    public func deleteEverything() { values.withLock { $0 = [:] } }
}
