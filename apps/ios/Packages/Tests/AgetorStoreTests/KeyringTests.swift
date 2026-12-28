import AgetorCrypto
import CryptoKit
import Foundation
import Synchronization
import Testing

@testable import AgetorStore

@Suite struct KeyringTests {
    private struct Refused: Error {}

    /// Like a keychain that fails for one kind of secret.
    private struct Faulty: SecretStore {
        let inner = MemorySecrets()
        let bad: Secret
        func read(_ secret: Secret, of mac: String) -> Bytes? { inner.read(secret, of: mac) }
        func write(_ value: Bytes, as secret: Secret, of mac: String) throws {
            if secret == bad { throw Refused() }
            inner.write(value, as: secret, of: mac)
        }
        func delete(_ secret: Secret, of mac: String) throws {
            if secret == bad { throw Refused() }
            inner.delete(secret, of: mac)
        }
        func deleteEverything() { inner.deleteEverything() }
    }

    private func isValid(_ signature: Bytes, _ message: Bytes, _ key: Bytes) throws -> Bool {
        try P256.Signing.PublicKey(x963Representation: Data(key))
            .isValidSignature(P256.Signing.ECDSASignature(rawRepresentation: Data(signature)), for: Data(message))
    }

    @Test func everyMacHasKeysOfItsOwnAndForgettingOneLeavesTheOthers() async throws {
        let secrets = MemorySecrets()
        let asked = Mutex<[String]>([])
        let ring = Keyring(secrets: secrets, maker: SoftwareKeys { reason in asked.withLock { $0.append(reason) } })
        let (first, second) = (try ring.newKeys(), try ring.newKeys())
        #expect(secrets.isEmpty)
        let publicKeys = [
            try ring.sessionKey(first).publicKey, try ring.approveKey(first, reason: "").publicKey, first.pushPublicKey,
            try ring.sessionKey(second).publicKey, try ring.approveKey(second, reason: "").publicKey, second.pushPublicKey,
        ]
        #expect(Set(publicKeys).count == 6)
        try ring.save(first, linkSecret: [1], of: "a")
        try ring.save(second, linkSecret: [2], of: "b")
        try ring.save(.init(reference: "ref", sendKey: [3]), of: "a")
        #expect(try ring.registration(of: "a") == .init(reference: "ref", sendKey: [3]))

        let session = try #require(try ring.sessionKey(of: "a"))
        #expect(try await isValid(session.sign([7]), [7], publicKeys[0]))
        #expect(asked.withLock { $0 }.isEmpty)
        let approve = try ring.approveKey(of: "a", reason: "Approve the plan")
        #expect(try await isValid(approve.sign([8]), [8], publicKeys[1]))
        #expect(asked.withLock { $0 } == ["Approve the plan"])

        try ring.forget("a")
        #expect(try ring.sessionKey(of: "a") == nil && ring.linkSecret(of: "a") == nil && ring.registration(of: "a") == nil)
        #expect(throws: ApprovalError.keyIsGone) { try ring.approveKey(of: "a", reason: "") }
        #expect(try ring.linkSecret(of: "b") == [2])
        try ring.forget("b")
        #expect(secrets.isEmpty)
    }

    @Test func aPairingThatCannotBeSavedLeavesNothing() throws {
        let secrets = Faulty(bad: .link)
        let ring = Keyring(secrets: secrets, maker: SoftwareKeys { _ in })
        #expect(throws: Refused.self) { try ring.save(try ring.newKeys(), linkSecret: [1], of: "a") }
        #expect(secrets.inner.isEmpty)
    }

    @Test func aRefusedFaceIDSignsNothing() async throws {
        let ring = Keyring(secrets: MemorySecrets(), maker: SoftwareKeys { _ in throw ApprovalError.cancelled })
        let key = try ring.approveKey(try ring.newKeys(), reason: "Pair")
        await #expect(throws: ApprovalError.cancelled) { try await key.sign([1]) }
    }
}
