import AgetorCrypto
import CryptoKit
import Foundation

/// Why the approve key did not sign.
public enum ApprovalError: Error, Equatable {
    /// The user closed the Face ID prompt.
    case cancelled
    /// Face ID did not recognize the user, or iOS locked it after too many tries.
    case notRecognized
    /// No face or finger is set up, or the app may not use it.
    case unavailable
    /// There is no such key any more. Only a new pairing helps.
    case keyIsGone
    /// Face ID said yes and the key did not sign. When `MacRecord.canApprove` says no, the faces or fingers of this phone changed, which
    /// ended the key; otherwise it may work the next time.
    case failed
}

/// Makes a phone's signing keys and brings them back from what was stored.
public protocol KeyMaker: Sendable {
    func newSessionKey() throws -> Bytes
    func newApproveKey() throws -> Bytes
    func sessionKey(_ stored: Bytes) throws -> any SigningKey
    /// `reason` is what the Face ID prompt says.
    func approveKey(_ stored: Bytes, reason: String) throws -> any SigningKey
}

/// Keys in memory, for tests, the demo and a simulator without a Secure Enclave. A release build of the app has no way to pair with them.
public struct SoftwareKeys: KeyMaker {
    private struct Asking: SigningKey {
        let key: MemoryKey
        let reason: String
        let confirm: @Sendable (String) async throws -> Void
        var publicKey: Bytes { key.publicKey }
        func sign(_ message: Bytes) async throws -> Bytes {
            try await confirm(reason)
            return try key.sign(message)
        }
    }

    private let confirm: @Sendable (String) async throws -> Void

    /// `confirm` stands for the Face ID prompt.
    public init(confirm: @escaping @Sendable (String) async throws -> Void) { self.confirm = confirm }

    public func newSessionKey() -> Bytes { MemoryKey().rawValue }
    public func newApproveKey() -> Bytes { MemoryKey().rawValue }
    public func sessionKey(_ stored: Bytes) throws -> any SigningKey { try MemoryKey(rawValue: stored) }
    public func approveKey(_ stored: Bytes, reason: String) throws -> any SigningKey {
        Asking(key: try MemoryKey(rawValue: stored), reason: reason, confirm: confirm)
    }
}

/// The keys of a pairing that isn't finished. Nothing is stored before it is.
public struct NewKeys: Sendable {
    let session: Bytes
    let approve: Bytes
    let push: Curve25519.KeyAgreement.PrivateKey

    public var pushPublicKey: Bytes { Bytes(push.publicKey.rawRepresentation) }
}

/// The keys and secrets of the paired Macs.
public struct Keyring: Sendable {
    private let secrets: any SecretStore
    private let maker: any KeyMaker

    public init(secrets: any SecretStore, maker: any KeyMaker) {
        self.secrets = secrets
        self.maker = maker
    }

    public func newKeys() throws -> NewKeys {
        NewKeys(session: try maker.newSessionKey(), approve: try maker.newApproveKey(), push: Curve25519.KeyAgreement.PrivateKey())
    }

    public func sessionKey(_ keys: NewKeys) throws -> any SigningKey { try maker.sessionKey(keys.session) }
    public func approveKey(_ keys: NewKeys, reason: String) throws -> any SigningKey { try maker.approveKey(keys.approve, reason: reason) }

    public func save(_ keys: NewKeys, linkSecret: Bytes, of mac: String) throws {
        do {
            try secrets.write(keys.session, as: .session, of: mac)
            try secrets.write(keys.approve, as: .approve, of: mac)
            try secrets.write(Bytes(keys.push.rawRepresentation), as: .push, of: mac)
            try secrets.write(linkSecret, as: .link, of: mac)
        } catch {
            try? forget(mac)
            throw error
        }
    }

    public func sessionKey(of mac: String) throws -> (any SigningKey)? {
        try secrets.read(.session, of: mac).map { try maker.sessionKey($0) }
    }

    public func approveKey(of mac: String, reason: String) throws -> any SigningKey {
        guard let stored = try secrets.read(.approve, of: mac) else { throw ApprovalError.keyIsGone }
        return try maker.approveKey(stored, reason: reason)
    }

    public func linkSecret(of mac: String) throws -> Bytes? { try secrets.read(.link, of: mac) }

    /// The keys that open what these Macs push. One that can't be read is left out.
    public func pushKeys(of macs: [String]) -> [String: Bytes] {
        var keys: [String: Bytes] = [:]
        for mac in macs { keys[mac] = (try? secrets.read(.push, of: mac)) ?? nil }
        return keys
    }

    // MARK: The push gateway

    public struct Registration: Sendable, Equatable {
        public let reference: String
        public let sendKey: Bytes

        public init(reference: String, sendKey: Bytes) {
            self.reference = reference
            self.sendKey = sendKey
        }
    }

    public func registration(of mac: String) throws -> Registration? {
        guard let reference = try secrets.read(.gatewayReference, of: mac), let key = try secrets.read(.gatewayKey, of: mac) else { return nil }
        return Registration(reference: String(decoding: reference, as: UTF8.self), sendKey: key)
    }

    public func save(_ registration: Registration?, of mac: String) throws {
        guard let registration else {
            try secrets.delete(.gatewayReference, of: mac)
            try secrets.delete(.gatewayKey, of: mac)
            return
        }
        try secrets.write(registration.sendKey, as: .gatewayKey, of: mac)
        try secrets.write(Bytes(registration.reference.utf8), as: .gatewayReference, of: mac)
    }

    /// Goes on when one of them can't be deleted, and says so at the end. The registration can stay until the gateway has deleted it too,
    /// which only its key can ask for.
    public func forget(_ mac: String, keepingRegistration: Bool = false) throws {
        var failure: (any Error)?
        for secret in Secret.allCases where !keepingRegistration || secret != .gatewayKey && secret != .gatewayReference {
            do { try secrets.delete(secret, of: mac) } catch { failure = error }
        }
        if let failure { throw failure }
    }
}
