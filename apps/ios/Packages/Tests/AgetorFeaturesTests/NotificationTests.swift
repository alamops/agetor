import AgetorCrypto
import AgetorModels
import AgetorStore
import CryptoKit
import Foundation
import Synchronization
import Testing

@testable import AgetorFeatures
@testable import AgetorSession

/// The notifications of iOS, as a test wants them.
private final class StubSystem: NotificationSystem {
    struct State {
        var permission = Notifications.Permission.allowed
        var answer = Notifications.Permission.allowed
        var delivered: [String: String] = [:]
        var tokenRequests = 0
    }
    let state: Mutex<State>

    init(_ permission: Notifications.Permission) { state = Mutex(State(permission: permission)) }

    func permission() -> Notifications.Permission { state.withLock { $0.permission } }
    func ask() { state.withLock { $0.permission = $0.answer } }
    func requestToken() { state.withLock { $0.tokenRequests += 1 } }
    func delivered() -> [String: String] { state.withLock { $0.delivered } }
    func remove(_ ids: [String]) { state.withLock { state in ids.forEach { state.delivered[$0] = nil } } }
}

/// The gateway's side: which registrations there are, and what was asked of it.
private final class StubGateway: Sendable {
    struct State {
        var tokens: [String: String] = [:]
        var calls: [String] = []
        var isDown = false
    }
    let state = Mutex(State())
    var calls: [String] { state.withLock { $0.calls } }
    var tokens: [String: String] { state.withLock { $0.tokens } }

    func answer(_ request: URLRequest) throws -> (Data, Int) {
        let body = try JSONValue(content: String(decoding: request.httpBody ?? Data(), as: UTF8.self))
        return state.withLock { state in
            if state.isDown { return (Data(), 503) }
            state.calls.append(request.httpMethod ?? "")
            if request.httpMethod == "POST" {
                let reference = Bytes.random(16).hex
                state.tokens[reference] = body["token"]?.stringValue
                return (Data(#"{"push_ref":"\#(reference)","send_key":"\#(Bytes.random(32).hex)"}"#.utf8), 201)
            }
            let reference = body["push_ref"]?.stringValue ?? ""
            guard state.tokens[reference] != nil else { return (Data(), 410) }
            state.tokens[reference] = request.httpMethod == "PUT" ? body["token"]?.stringValue : nil
            return (Data(), 204)
        }
    }
}

@MainActor private struct Phone {
    let app: AppModel
    let system: StubSystem
    let gateway = StubGateway()
    let macs: [String: StubMac]
    let store: Store
    let keyring: Keyring

    init(_ permission: Notifications.Permission, macs count: Int = 1, push: String? = "https://push.test") async throws {
        let secrets = MemorySecrets()
        store = try Store(folder: .temporaryDirectory.appending(path: UUID().uuidString), secrets: secrets)
        keyring = Keyring(secrets: secrets, maker: SoftwareKeys { _ in })
        system = StubSystem(permission)
        var macs: [String: StubMac] = [:]
        for index in 1...count {
            let record = MacRecord(
                deviceId: Bytes(repeating: UInt8(index), count: 16), name: "Mac \(index)", corePublicKey: Bytes(repeating: 0, count: 32), level: .operate,
                pairedAt: Date(timeIntervalSince1970: Double(index)), enrollment: nil)
            try await store.save(record)
            try keyring.save(try keyring.newKeys(), linkSecret: Bytes(repeating: 0, count: 32), of: record.id)
            macs[record.id] = StubMac()
        }
        self.macs = macs
        var services = AppServices(
            store: store, keyring: keyring, addresses: Addresses(relay: "ws://none", push: push),
            biometrics: AppServices.Biometrics(isReady: { true }, enrollment: { nil }, confirm: { _ in }), version: "1", notifications: system)
        services.client = { [macs] in macs[$0.id]! }
        services.gateway = { [gateway] in PushGateway(address: $0) { try gateway.answer($0) } }
        app = AppModel(services: services)
        await app.load()
        await app.becameActive()
    }

    static let token = PushToken(bytes: [0xaa, 0xbb], environment: .development)

    var stub: StubMac { macs[app.mac!.id]! }

    func connect() async throws {
        stub.arrive()
        try await eventually("the computer") { app.mac?.isCurrent == true }
        await app.notifications?.settled()
    }

    func send(_ token: PushToken = token) async {
        app.received(token)
        await app.notifications?.settled()
    }

    func push(_ task: String, _ kind: String = "waiting", from mac: String? = nil) throws -> String {
        let mac = mac ?? app.mac!.id
        let secret = try #require(keyring.pushKeys(of: [mac])[mac])
        let json: JSONValue = ["v": 1, "taskId": .string(task), "kind": .string(kind), "title": "Fix the login", "subtitle": .null, "ts": 5]
        var padded = try json.canonicalBytes() + [0x80]
        padded += Bytes(repeating: 0, count: 1024 - padded.count)
        var sender = try HPKE.Sender(
            recipientKey: try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: secret).publicKey, ciphersuite: .Curve25519_SHA256_ChachaPoly,
            info: Data("agetor-push/1".utf8))
        let sealed = try sender.seal(Data(padded))
        return (sender.encapsulatedKey + sealed).base64EncodedString()
    }
}

@MainActor @Suite struct NotificationTests {
    @Test func registersOnceForEachMacWhenItIsThere() async throws {
        let phone = try await Phone(.allowed, macs: 2)
        await phone.app.notifications?.settled()
        #expect(phone.system.state.withLock { $0.tokenRequests } > 0)
        await phone.send()
        #expect(phone.gateway.calls == [])
        try await phone.connect()
        #expect(phone.gateway.calls == ["POST"])
        let first = try #require(phone.app.mac)
        let registration = try #require(try phone.keyring.registration(of: first.id))
        #expect(phone.stub.state.withLock { $0.registered } == [registration.reference])
        // Nothing new to say.
        await phone.send()
        #expect(phone.gateway.calls == ["POST"])

        let other = try #require(phone.app.macs.first { $0.id != first.id })
        await phone.app.select(other.id)
        try await phone.connect()
        #expect(phone.gateway.calls == ["POST", "POST"])

        // A new token goes to both, also for the Mac that isn't on screen.
        await phone.send(PushToken(bytes: [0xcc], environment: .development))
        #expect(phone.gateway.calls == ["POST", "POST", "PUT", "PUT"])
        #expect(Array(phone.gateway.tokens.values) == ["cc", "cc"])
    }

    @Test func registersAgainAfterTheGatewayForgotIt() async throws {
        let phone = try await Phone(.allowed)
        await phone.send()
        try await phone.connect()
        phone.gateway.state.withLock { $0.tokens = [:] }
        await phone.send(PushToken(bytes: [0xcc], environment: .development))
        #expect(phone.gateway.calls == ["POST", "PUT", "POST"])
        #expect(phone.stub.state.withLock { $0.registered }.count == 2)
    }

    @Test func keepsNoRegistrationThatTheMacDoesNotKnow() async throws {
        let phone = try await Phone(.allowed)
        phone.stub.state.withLock { $0.refusesRegistration = true }
        await phone.send()
        try await phone.connect()
        #expect(phone.gateway.calls == ["POST", "DELETE"])
        #expect(try phone.keyring.registration(of: phone.app.macs[0].id) == nil)
        phone.stub.state.withLock { $0.refusesRegistration = false }
        phone.stub.arrive()
        try await eventually("another try") { phone.gateway.calls == ["POST", "DELETE", "POST"] }
    }

    @Test func explainsBeforeIOSAsks() async throws {
        let phone = try await Phone(.notAsked)
        let notifications = try #require(phone.app.notifications)
        await notifications.settled()
        #expect(notifications.shouldExplain && !notifications.areOff)
        await notifications.allow()
        #expect(!notifications.shouldExplain && notifications.permission == .allowed)

        let refusing = try await Phone(.notAsked)
        let off = try #require(refusing.app.notifications)
        await off.settled()
        await off.notNow()
        off.settle()
        await off.settled()
        #expect(!off.shouldExplain && off.areOff)
        #expect(refusing.gateway.calls == [])
    }

    @Test func asksNothingWhereThereIsNoGateway() async throws {
        let phone = try await Phone(.notAsked, push: nil)
        await phone.app.notifications?.settled()
        #expect(phone.app.notifications?.shouldExplain == false && phone.app.notifications?.areOff == false)
    }

    @Test func turningThemOffInSettingsDeletesTheRegistration() async throws {
        let phone = try await Phone(.allowed)
        await phone.send()
        try await phone.connect()
        phone.system.state.withLock { $0.permission = .denied }
        await phone.app.enteredBackground()
        await phone.app.becameActive()
        await phone.app.notifications?.settled()
        #expect(phone.gateway.tokens.isEmpty)
        #expect(phone.app.notifications?.areOff == true)
    }

    @Test func aForgottenMacIsUnregisteredAlsoLater() async throws {
        let phone = try await Phone(.allowed)
        await phone.send()
        try await phone.connect()
        let id = try #require(phone.app.mac?.id)
        let mine = try phone.push("t1")
        phone.system.state.withLock { $0.delivered = ["a": mine, "b": "not for us"] }
        phone.gateway.state.withLock { $0.isDown = true }
        await phone.app.forget(id)
        await phone.app.notifications?.settled()
        #expect(phone.gateway.tokens.count == 1)
        #expect(phone.keyring.pushKeys(of: [id]).isEmpty)
        #expect(phone.system.state.withLock { $0.delivered.keys.sorted() } == ["b"])
        phone.gateway.state.withLock { $0.isDown = false }
        await phone.send()
        #expect(phone.gateway.tokens.isEmpty)
        #expect(try phone.keyring.registration(of: id) == nil)
        #expect(try await phone.store.setting("unregister") == nil)
    }

    @Test func aTapOpensTheTaskOnItsMac() async throws {
        let phone = try await Phone(.allowed, macs: 2)
        let other = try #require(phone.app.macs.last)
        #expect(phone.app.mac?.id != other.id)
        await phone.app.open(push: try phone.push("t9", from: other.id))
        #expect(phone.app.mac?.id == other.id)
        #expect(phone.app.destination == AppModel.Destination(mac: other.id, task: "t9"))
        await phone.app.open(push: try phone.push("agetor", "device-paired"))
        #expect(phone.app.destination == AppModel.Destination(mac: other.id, task: nil))
        phone.app.destination = nil
        await phone.app.open(push: "AAAA")
        #expect(phone.app.destination == nil)
    }

    @Test func theMacOnScreenShowsNoBanners() async throws {
        let phone = try await Phone(.allowed, macs: 2)
        let sealed = try phone.push("t1")
        #expect(phone.app.shows(push: sealed))
        try await phone.connect()
        #expect(!phone.app.shows(push: sealed))
        #expect(phone.app.shows(push: try phone.push("agetor", "device-revoked")))
        #expect(phone.app.shows(push: try phone.push("t1", from: phone.app.macs.last!.id)))
        #expect(phone.app.shows(push: "not for us"))
    }

    @Test func removesTheOnesThatAreOver() async throws {
        let phone = try await Phone(.allowed, macs: 2)
        phone.stub.answer("GET /tasks", board(row("failed", ["unread": true]), row("read", ["unread": false]), row("t1", ["unread": true])))
        let pushes = [
            "answered": try phone.push("t1"), "failed": try phone.push("failed", "failed"), "read": try phone.push("read", "failed"),
            "gone": try phone.push("deleted", "session-ended"), "phones": try phone.push("agetor", "device-paired"),
            "elsewhere": try phone.push("t1", from: phone.app.macs.last!.id),
        ]
        phone.system.state.withLock { $0.delivered = pushes }
        try await phone.connect()
        try await eventually("a clean list") { phone.system.state.withLock { $0.delivered.keys.sorted() } == ["elsewhere", "failed", "phones"] }
    }
}
