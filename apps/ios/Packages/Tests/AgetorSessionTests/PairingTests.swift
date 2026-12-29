import AgetorCrypto
import Foundation
import Synchronization
import Testing

@testable import AgetorModels
@testable import AgetorSession

@Suite struct PairingTests {
    private let session = MemoryKey()
    private let approve = MemoryKey()

    private func pairing(_ mac: FakeMac, core: Bytes? = nil, secondsLeft: Double = 60, known: String = "wss://relay.example.test",
        timing: Timing = .quick
    ) async throws -> Pairing {
        let secret = Bytes.random(32)
        await mac.waitForPairing(secret)
        let code: JSONValue = [
            "fmt": 2, "corePub": .string((core ?? mac.publicKey).hex), "relayUrl": "wss://relay.example.test",
            "mailbox": .string(Derive.mailboxId(key: Derive.pairingMailboxKey(pairingSecret: secret)).hex), "pairingSecret": .string(secret.hex),
            "expiresAt": JSONValue(Int64((Date().timeIntervalSince1970 + secondsLeft) * 1000)), "macName": "Studio",
        ]
        return Pairing(
            invitation: try PairingInvitation(scanned: try code.canonicalBytes().base64url), name: "iPhone", appVersion: "1.0",
            keys: PairingKeys(session: session, approve: approve, pushPublicKey: .random(32)), addresses: Addresses(relay: known, push: nil),
            dialer: mac.dialer(), timing: timing)
    }

    @Test func pairs() async throws {
        let mac = FakeMac()
        let shown = Mutex<String?>(nil)
        let result = try await pairing(mac).run { code in shown.withLock { $0 = code } }
        #expect(result == PairingResult(deviceId: mac.deviceId, linkSecret: mac.linkSecret, level: .respond))
        let code = try #require(shown.withLock { $0 })
        #expect(code.count == 6)
        #expect(await mac.pairingCode == code)
    }

    @Test func saysWhenTheMacRefuses() async throws {
        var settings = FakeMac.Settings()
        settings.refusesPairing = true
        let pairing = try await pairing(FakeMac(settings: settings))
        await #expect(throws: PairingError.refused) { try await pairing.run { _ in } }
    }

    @Test func aMacWithAnotherKeyThanTheCodeSaysNeverPairs() async throws {
        let other = FakeMac()
        let pairing = try await pairing(FakeMac(), core: other.publicKey, timing: .impatient)
        await #expect(throws: PairingError.macNotWaiting) { try await pairing.run { _ in Issue.record("showed a code") } }
    }

    @Test func sendsNothingToAMacThatIsNotThere() async throws {
        var settings = FakeMac.Settings()
        settings.present = false
        let mac = FakeMac(settings: settings)
        let pairing = try await pairing(mac, timing: .impatient)
        await #expect(throws: PairingError.macNotWaiting) { try await pairing.run { _ in } }
        #expect(await mac.handshakes == 0)
    }

    @Test func aCodeThatNamesAnotherRelayIsRefusedBeforeAnythingIsSent() async throws {
        let mac = FakeMac()
        let pairing = try await pairing(mac, known: "wss://other.example.test")
        await #expect(throws: PairingError.unknownRelay) { try await pairing.run { _ in } }
        #expect(await mac.dials == 0)
    }

    @Test func anOldCodeIsRefusedBeforeAnythingIsSent() async throws {
        let mac = FakeMac()
        let pairing = try await pairing(mac, secondsLeft: -1)
        await #expect(throws: PairingError.expired) { try await pairing.run { _ in } }
        #expect(await mac.dials == 0)
    }

    @Test func aFaceIDThatFailsEndsThePairing() async throws {
        struct Refused: Error {}
        struct NoFace: SigningKey {
            let publicKey = MemoryKey().publicKey
            func sign(_ message: Bytes) async throws -> Bytes { throw Refused() }
        }
        let mac = FakeMac()
        let good = try await pairing(mac)
        let pairing = Pairing(
            invitation: good.invitation, name: "iPhone", appVersion: "1.0",
            keys: PairingKeys(session: session, approve: NoFace(), pushPublicKey: .random(32)), addresses: good.addresses,
            dialer: mac.dialer(), timing: .quick)
        await #expect(throws: Refused.self) { try await pairing.run { _ in Issue.record("showed a code") } }
    }
}
