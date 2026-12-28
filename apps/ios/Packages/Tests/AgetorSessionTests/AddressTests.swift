import AgetorCrypto
import Foundation
import Synchronization
import Testing

@testable import AgetorModels
@testable import AgetorSession

@Suite struct AddressTests {
    private final class Shelf: AddressStorage {
        private let file: Mutex<Bytes?>
        private let locked = Mutex(false)
        init(_ file: Bytes? = nil) { self.file = Mutex(file) }
        func lock(_ isLocked: Bool) { locked.withLock { $0 = isLocked } }
        func load() throws -> Bytes? {
            if locked.withLock({ $0 }) { throw CocoaError(.fileReadNoPermission) }
            return file.withLock { $0 }
        }
        func save(_ new: Bytes) { file.withLock { $0 = new } }
    }

    private final class Web: Sendable {
        private let state: Mutex<(file: Bytes?, reads: Int)>
        init(_ file: Bytes?) { state = Mutex((file, 0)) }
        var reads: Int { state.withLock { $0.reads } }
        func put(_ file: Bytes?) { state.withLock { $0.file = file } }
        func read() throws -> Bytes {
            try state.withLock {
                $0.reads += 1
                guard let file = $0.file else { throw URLError(.notConnectedToInternet) }
                return file
            }
        }
    }

    private let key = MemoryKey()
    private let start = Date(timeIntervalSince1970: 1_800_000_000)

    private func file(_ version: Int64, relay: String = "wss://new.example.test", key other: MemoryKey? = nil) throws -> Bytes {
        let config: JSONValue = [
            "kind": "agetor-remote-config", "v": 1, "version": JSONValue(version), "issuedAt": 1, "relayUrl": .string(relay),
            "pushUrl": "https://push.example.test", "previous": [["relayUrl": "wss://old.example.test", "until": 1_800_000_100_000]],
        ]
        return try (["config": config, "sig": .string(try (other ?? key).sign(try config.canonicalBytes()).hex)] as JSONValue).canonicalBytes()
    }

    private func addresses(_ web: Web, _ shelf: Shelf = Shelf()) -> Addresses {
        Addresses(
            source: .init(
                file: URL(string: "https://www.example.test/file.json")!, publicKeys: [MemoryKey().publicKey, key.publicKey],
                builtInRelay: "wss://built-in.example.test", builtInPush: nil),
            storage: shelf, fetch: { _ in try web.read() })
    }

    @Test func usesTheBuiltInAddressUntilThereIsAFile() async throws {
        let web = Web(nil)
        let shelf = Shelf()
        let addresses = addresses(web, shelf)
        await addresses.refreshDaily(now: start)
        #expect(await addresses.relay == "wss://built-in.example.test")
        web.put(try file(3))
        await addresses.refreshSometimes(now: start + 60)
        #expect(web.reads == 1, "at most every ten minutes")
        await addresses.refreshSometimes(now: start + 601)
        #expect(await addresses.relay == "wss://new.example.test")
        #expect(await addresses.push == "https://push.example.test")
        await addresses.refreshDaily(now: start + 80_000)
        #expect(web.reads == 2, "once a day")
        await addresses.refreshDaily(now: start + 88_000)
        #expect(web.reads == 3)
        // The next start of the app has it from the first moment on.
        #expect(await self.addresses(Web(nil), shelf).relay == "wss://new.example.test")
    }

    @Test func keepsWhatItHasWhenTheFileIsOlderOrNotSigned() async throws {
        let web = Web(try file(5))
        let shelf = Shelf()
        let addresses = addresses(web, shelf)
        await addresses.refreshDaily(now: start)
        for bad in [try file(5, relay: "wss://a.example.test"), try file(4, relay: "wss://a.example.test"), try file(9, relay: "wss://a.example.test", key: MemoryKey()), [1, 2]] {
            web.put(bad)
            #expect(await !addresses.allows(relay: "wss://a.example.test", now: start))
            #expect(await addresses.relay == "wss://new.example.test")
        }
        #expect(await addresses.signed?.version == 5)
    }

    @Test func aStoredCopyThatWasChangedDoesNotCount() async throws {
        let forged = try file(9, key: MemoryKey())
        #expect(await addresses(Web(nil), Shelf(forged)).relay == "wss://built-in.example.test")
    }

    @Test func aStoredCopyThatCannotBeReadNowIsNotReplacedByAnOlderOne() async throws {
        let shelf = Shelf(try file(7, relay: "wss://seven.example.test"))
        shelf.lock(true)
        let web = Web(try file(6))
        let addresses = addresses(web, shelf)
        await addresses.refreshDaily(now: start)
        #expect(await addresses.relay == "wss://built-in.example.test")
        shelf.lock(false)
        await addresses.refreshSometimes(now: start + 700)
        #expect(await addresses.relay == "wss://seven.example.test")
        #expect(await addresses.signed?.version == 7)
    }

    @Test func everyoneWhoAsksWaitsForTheSameReading() async throws {
        let web = Web(try file(1))
        let addresses = addresses(web)
        let answers = await withTaskGroup(of: Bool.self) { group in
            for _ in 0..<20 { group.addTask { await addresses.allows(relay: "wss://new.example.test", now: start) } }
            return await group.reduce(into: [Bool]()) { $0.append($1) }
        }
        #expect(answers == Array(repeating: true, count: 20))
    }

    @Test func aPairingCodeMayNameOnlyRelaysOfTheFile() async throws {
        let addresses = addresses(Web(try file(1)))
        #expect(await addresses.allows(relay: "wss://new.example.test", now: start))
        #expect(await addresses.allows(relay: "wss://old.example.test", now: start))
        #expect(await addresses.relays(now: start) == ["wss://new.example.test", "wss://old.example.test"])
        #expect(await addresses.relays(now: start + 200) == ["wss://new.example.test"])
        #expect(await !addresses.allows(relay: "wss://old.example.test", now: start + 200))
        #expect(await !addresses.allows(relay: "wss://new.example.test/", now: start))
        #expect(await !addresses.allows(relay: "wss://evil.example.test", now: start))
    }

    @Test func readsTheSharedVectors() throws {
        var url = URL(filePath: #filePath)
        for _ in 0..<6 { url.deleteLastPathComponent() }
        url.append(path: "packages/remote-protocol/vectors/agetor-remote-config.json")
        let vectors = try JSONValue(content: String(contentsOf: url, encoding: .utf8))
        let keys = try #require(vectors["publicKeys"]?.arrayValue).map { try Bytes(hex: $0.stringValue ?? "") }
        func read(_ item: JSONValue) throws -> RemoteConfig {
            try RemoteConfig(
                signed: Bytes((item["file"]?.stringValue ?? "").utf8), publicKeys: keys, newerThan: item["newerThan"]?.intValue,
                loopback: item["loopback"]?.boolValue ?? false)
        }
        for item in try #require(vectors["accepted"]?.arrayValue) {
            let config = try read(item)
            let expected = try #require(item["config"])
            #expect(config.version == expected["version"]?.intValue)
            #expect(config.issuedAt == expected["issuedAt"]?.intValue)
            #expect(config.relayURL == expected["relayUrl"]?.stringValue)
            #expect(config.pushURL == expected["pushUrl"]?.stringValue)
            #expect(config.previous.map(\.relayURL) == expected["previous"]?.arrayValue?.map { $0["relayUrl"]?.stringValue })
            #expect(config.previous.map(\.until) == expected["previous"]?.arrayValue?.map { $0["until"]?.intValue })
        }
        let codes: [String: RemoteConfig.Refusal] = ["size": .size, "format": .format, "signature": .signature, "version": .version]
        let refused = try #require(vectors["refused"]?.arrayValue)
        #expect(refused.count > 20)
        for item in refused {
            let code = try #require(codes[item["code"]?.stringValue ?? ""])
            #expect(throws: code, "\(item["name"]?.stringValue ?? "")") { try read(item) }
        }
    }
}

@Suite struct RelayConnectionTests {
    @Test func keepsUnderTheRelaysPace() async throws {
        let mac = FakeMac()
        let relay = try RelayConnection(relay: "wss://relay.example.test", keys: [.random(32)], dialer: mac.dialer(), timing: Timing())
        defer { relay.close() }
        try await eventually("the welcome") { await mac.arrivals.count == 2 }
        for _ in 0..<20 { relay.send(.random(272), tag: .random(8), to: .random(16)) }
        try await eventually("all frames") { await mac.arrivals.count == 22 }
        let arrivals = await mac.arrivals
        #expect(arrivals[21] - arrivals[2] > .milliseconds(19 * 20))
    }

    @Test func buildsTheAddress() throws {
        let id = Bytes(repeating: 0xab, count: 16)
        let path = "/v1/" + String(repeating: "ab", count: 16)
        #expect(try RelayConnection.address(relay: "wss://relay.example.test//", firstMailbox: id).absoluteString == "wss://relay.example.test" + path)
        #expect(try RelayConnection.address(relay: "ws://127.0.0.1:87/x", firstMailbox: id).absoluteString == "ws://127.0.0.1:87/x" + path)
        for bad in ["https://relay.example.test", "relay", ""] {
            #expect(throws: RelayError.badAddress) { try RelayConnection.address(relay: bad, firstMailbox: id) }
        }
    }
}
