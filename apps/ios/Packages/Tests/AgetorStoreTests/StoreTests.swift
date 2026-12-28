import AgetorCrypto
import AgetorModels
import Foundation
import Testing

@testable import AgetorStore

@Suite struct StoreTests {
    private func inFolder(_ test: (URL) async throws -> Void) async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("agetor-store-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        try await test(folder)
    }

    private func record(_ byte: UInt8 = 1, name: String = "Studio") -> MacRecord {
        MacRecord(
            deviceId: Bytes(repeating: byte, count: 16), name: name, corePublicKey: Bytes(repeating: 7, count: 32), level: .respond,
            pairedAt: Date(timeIntervalSince1970: 1_800_000_000 + Double(byte)), enrollment: [1, 2])
    }

    private func tasks(_ store: Store, _ mac: MacRecord, _ names: [String]) async throws -> [String] {
        var held: [String] = []
        for name in names where try await !store.events(of: name, of: mac.id).isEmpty { held.append(name) }
        return held
    }

    @Test func keepsMacsAcrossLaunches() async throws {
        try await inFolder { folder in
            var mac = record()
            var store: Store? = try Store(folder: folder, secrets: MemorySecrets())
            try await store?.save(mac)
            try await store?.save(record(2, name: "Laptop"))
            mac.name = "Büro"
            mac.level = .operate
            mac.auditHead = AuditHead(seq: 4, hash: Bytes(repeating: 9, count: 32))
            mac.pushToken = [5]
            mac.pushTokenAt = Date(timeIntervalSince1970: 1_800_000_100)
            try await store?.save(mac)
            store = nil
            let again = try Store(folder: folder, secrets: MemorySecrets())
            #expect(try await again.macs() == [mac, record(2, name: "Laptop")])
        }
    }

    @Test func aNewInstallationForgetsWhatAnEarlierOneLeft() async throws {
        try await inFolder { folder in
            let secrets = MemorySecrets()
            secrets.write([1], as: .link, of: "old")
            let store = try Store(folder: folder, secrets: secrets)
            #expect(secrets.isEmpty)
            try await store.save(record())
            secrets.write([1], as: .link, of: "new")
            _ = try Store(folder: folder, secrets: secrets)
            #expect(secrets.read(.link, of: "new") == [1])
        }
    }

    @Test(arguments: [0, 3]) func aDamagedDatabaseStartsOver(fromPage first: Int) async throws {
        try await inFolder { folder in
            let secrets = MemorySecrets()
            try await Store(folder: folder, secrets: secrets).save(record())
            secrets.write([1], as: .link, of: "a")
            let file = folder.appendingPathComponent("agetor.sqlite")
            var bytes = try Data(contentsOf: file)
            bytes.replaceSubrange((first * 4096)..., with: Data(repeating: 0x41, count: bytes.count - first * 4096))
            try bytes.write(to: file)
            let store = try Store(folder: folder, secrets: secrets)
            #expect(try await store.macs().isEmpty)
            #expect(secrets.isEmpty)
        }
    }

    @Test func aPageThatCannotBeReadIsNoDamage() {
        #expect(!DatabaseError(check: "Tree 5 page 3: unable to get the page. error code=6410").isDamaged)
        #expect(DatabaseError(check: "Tree 5 page 3: unable to get the page. error code=11").isDamaged)
        #expect(DatabaseError(check: "Tree 5 page 3 cell 0: Rowid 9 out of order").isDamaged)
    }

    @Test func forgettingAMacLeavesNothingOfItInTheFile() async throws {
        try await inFolder { folder in
            let store = try Store(folder: folder, secrets: MemorySecrets())
            let (gone, kept) = (record(1, name: "gone-mac"), record(2))
            for (mac, word) in [(gone, "FORGOTTEN"), (kept, "KEPT")] {
                try await store.save(mac)
                try await store.save(Bytes("\(word)-inbox".utf8), as: .inbox, of: mac.id)
                try await store.open("t1", of: mac.id)
                try await store.save(events: [(1, Bytes("\(word)-event".utf8))], of: "t1", of: mac.id)
                try await store.save(Bytes("\(word)-part".utf8), as: "facts", of: "t1", of: mac.id)
                try await store.save(draft: "\(word)-draft", for: "t1", of: mac.id)
            }
            try await store.forget(gone.id)
            #expect(try await store.macs() == [kept])
            #expect(try await store.events(of: "t1", of: gone.id).isEmpty)
            #expect(try await store.draft(for: "t1", of: gone.id) == nil)
            #expect(try await store.events(of: "t1", of: kept.id).map(\.body) == [Bytes("KEPT-event".utf8)])
            #expect(try await store.part("facts", of: "t1", of: kept.id) == Bytes("KEPT-part".utf8))
            #expect(try await store.snapshot(.inbox, of: kept.id) == Bytes("KEPT-inbox".utf8))
            for name in try FileManager.default.contentsOfDirectory(atPath: folder.path) {
                let file = try Data(contentsOf: folder.appendingPathComponent(name))
                #expect(file.range(of: Data("FORGOTTEN".utf8)) == nil && file.range(of: Data("gone-mac".utf8)) == nil, "\(name)")
            }
        }
    }

    @Test func keepsTheTasksThatWereOpenedLast() async throws {
        try await inFolder { folder in
            var limits = Store.Limits()
            limits.tasks = 3
            limits.bytes = 1000
            let store = try Store(folder: folder, secrets: MemorySecrets(), limits: limits)
            let mac = record()
            try await store.save(mac)
            let names = ["a", "b", "c", "d"]
            for (index, name) in names.enumerated() {
                try await store.open(name, of: mac.id, at: Date(timeIntervalSince1970: Double(index)))
                try await store.save(events: [(1, Bytes(repeating: 1, count: 100))], of: name, of: mac.id)
            }
            #expect(try await tasks(store, mac, names) == ["b", "c", "d"])
            try await store.open("b", of: mac.id, at: Date(timeIntervalSince1970: 10))
            try await store.save(events: [(2, Bytes(repeating: 1, count: 750))], of: "b", of: mac.id)
            #expect(try await tasks(store, mac, names) == ["b", "d"])
            // The one on screen stays, however long it is.
            try await store.save(events: [(3, Bytes(repeating: 1, count: 5000))], of: "b", of: mac.id)
            #expect(try await tasks(store, mac, names) == ["b"])
            // One that was dropped doesn't come back by itself.
            try await store.save(events: [(1, [1])], of: "a", of: mac.id)
            try await store.save([1], as: "facts", of: "a", of: mac.id)
            #expect(try await store.part("facts", of: "a", of: mac.id) == nil)
            #expect(try await tasks(store, mac, names) == ["b"])
        }
    }

    @Test func replacesOrAddsEvents() async throws {
        try await inFolder { folder in
            let store = try Store(folder: folder, secrets: MemorySecrets())
            let mac = record()
            try await store.save(mac)
            try await store.open("t", of: mac.id)
            try await store.save(events: [(2, [2]), (1, [1])], of: "t", of: mac.id)
            try await store.save(events: [(2, [9]), (3, [])], of: "t", of: mac.id)
            #expect(try await store.events(of: "t", of: mac.id).map(\.id) == [1, 2, 3])
            #expect(try await store.events(of: "t", of: mac.id).map(\.body) == [[1], [9], []])
            try await store.save(events: [(8, [8])], replacing: true, of: "t", of: mac.id)
            #expect(try await store.events(of: "t", of: mac.id).map(\.id) == [8])
        }
    }

    @Test func keepsDraftsAndSettings() async throws {
        try await inFolder { folder in
            let store = try Store(folder: folder, secrets: MemorySecrets())
            let mac = record()
            try await store.save(mac)
            try await store.save(draft: "half a sent\0ence 🙂", for: "t", of: mac.id)
            #expect(try await store.draft(for: "t", of: mac.id) == "half a sent\0ence 🙂")
            try await store.save(draft: "", for: "t", of: mac.id)
            #expect(try await store.draft(for: "t", of: mac.id) == nil)
            try await store.set("appLock", to: "on")
            #expect(try await store.setting("appLock") == "on")
            try await store.set("appLock", to: nil)
            #expect(try await store.setting("appLock") == nil)
        }
    }

    @Test func otherFacesEndTheApproveKey() {
        let mac = record()
        #expect(mac.canApprove(enrollment: [1, 2]) && !mac.canApprove(enrollment: [3]) && !mac.canApprove(enrollment: nil))
    }

    @Test func aPrivateFileTellsMissingFromUnreadable() async throws {
        try await inFolder { folder in
            _ = try Store(folder: folder, secrets: MemorySecrets())
            let file = PrivateFile("addresses.json", in: folder)
            #expect(try file.read() == nil)
            try file.write([1, 2])
            #expect(try file.read() == [1, 2])
            try FileManager.default.createDirectory(at: folder.appendingPathComponent("folder"), withIntermediateDirectories: false)
            #expect(throws: (any Error).self) { try PrivateFile("folder", in: folder).read() }
        }
    }

    @Test func noticesAnotherHistory() {
        var mac = record()
        let head = { (seq: Int64, byte: UInt8) in AuditHead(seq: seq, hash: Bytes(repeating: byte, count: 32)) }
        #expect(mac.continues(with: nil) && mac.continues(with: head(1, 1)))
        mac.auditHead = head(5, 1)
        #expect(mac.continues(with: head(5, 1)) && mac.continues(with: head(6, 2)))
        #expect(!mac.continues(with: head(5, 2)) && !mac.continues(with: head(4, 1)) && !mac.continues(with: nil))
    }
}
