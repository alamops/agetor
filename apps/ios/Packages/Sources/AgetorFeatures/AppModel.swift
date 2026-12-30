import AgetorCrypto
import AgetorModels
import AgetorSession
import AgetorStore
import Foundation
import Observation
import Synchronization

/// What the app is built on. Tests and the demo bring their own.
public struct AppServices: Sendable {
    public struct Biometrics: Sendable {
        var isReady: @Sendable () -> Bool
        /// Changes when a face or finger is added or removed.
        var enrollment: @Sendable () -> Bytes?
        /// Asks for one, with the reason to show.
        var confirm: @Sendable (String) async throws -> Void

        public init(
            isReady: @escaping @Sendable () -> Bool, enrollment: @escaping @Sendable () -> Bytes?, confirm: @escaping @Sendable (String) async throws -> Void
        ) {
            self.isReady = isReady
            self.enrollment = enrollment
            self.confirm = confirm
        }
    }

    public let store: Store
    public let keyring: Keyring
    public let addresses: Addresses
    public let biometrics: Biometrics
    /// Of the app, such as "1.0.3".
    public let version: String
    /// nil where there are no notifications.
    var notifications: (any NotificationSystem)?
    /// nil where the phone can't write down what is said.
    var speech: (any SpeechSystem)?
    var gateway: @Sendable (String) -> PushGateway = { PushGateway(address: $0) }
    /// For a test that has the Mac at hand.
    var client: (@Sendable (MacRecord) -> any MacClient)?
    var dialer: any RelayDialer = WebSocketDialer()
    var timing = Timing()

    public init(
        store: Store, keyring: Keyring, addresses: Addresses, biometrics: Biometrics, version: String, notifications: (any NotificationSystem)? = nil,
        speech: (any SpeechSystem)? = nil
    ) {
        self.store = store
        self.keyring = keyring
        self.addresses = addresses
        self.biometrics = biometrics
        self.version = version
        self.notifications = notifications
        self.speech = speech
    }
}

/// The app: its paired Macs, the one on screen, and the lock in front of them.
@MainActor @Observable public final class AppModel {
    public private(set) var macs: [MacRecord] = []
    /// The Mac on screen, the only one with a connection.
    public private(set) var mac: MacModel?
    /// Until it is false nothing is shown, not even which Macs there are.
    public private(set) var isLoading = true
    public private(set) var isLocked = false
    public private(set) var locksItself = false
    /// Whether the chat of an orchestrator shows its tool calls.
    public private(set) var showsToolCalls = false
    /// Something to tell once, such as that a Mac removed this phone.
    public var notice: String?
    public private(set) var notifications: Notifications?
    public let dictation: Dictation?
    /// Where a tapped notification leads. The screen of its Mac goes there and sets it to nil.
    public var destination: Destination?

    public struct Destination: Equatable, Sendable {
        public let mac: String
        /// nil for the list of Macs.
        public let task: String?
    }

    @ObservationIgnored public let services: AppServices
    @ObservationIgnored private var isActive = false
    @ObservationIgnored private var leftAt: Date?

    private enum Setting { static let mac = "mac", lock = "lock", toolCalls = "tool-calls" }
    static let lockAfter: TimeInterval = 60

    public init(services: AppServices) {
        self.services = services
        dictation = services.speech.map { Dictation(system: $0, store: services.store) }
        notifications = services.notifications.map { Notifications(system: $0, services: services, gateway: services.gateway, app: self) }
    }

    /// Reads what the phone kept. The lock comes before everything else.
    public func load() async {
        guard isLoading else { return }
        let store = services.store
        locksItself = (try? await store.setting(Setting.lock)) == "on"
        isLocked = locksItself
        showsToolCalls = (try? await store.setting(Setting.toolCalls)) == "shown"
        Task { [dictation] in await dictation?.load() }
        macs = (try? await store.macs()) ?? []
        let last = try? await store.setting(Setting.mac)
        if let record = macs.first(where: { $0.id == last }) ?? macs.first { await show(record) }
        isLoading = false
        // The app can have come on screen while this was read.
        await connect()
    }

    // MARK: On and off screen

    /// Before anything is on screen again: the lock can't wait for the calls that are still being ended.
    public func returned() {
        if locksItself, let leftAt, Date.now.timeIntervalSince(leftAt) > Self.lockAfter { isLocked = true }
        leftAt = nil
    }

    /// At once, for iOS can stop the app before `enteredBackground()` gets its turn.
    public func left() { left(at: .now) }

    func left(at now: Date) { leftAt = leftAt ?? now }

    public func becameActive() async {
        isActive = true
        returned()
        Task { [addresses = services.addresses] in await addresses.refreshDaily() }
        notifications?.settle()
        await connect()
    }

    /// Returns when the calls on their way are done, for iOS to give the app that long.
    public func enteredBackground() async {
        isActive = false
        left()
        async let words = dictation?.finish()
        await mac?.close()
        _ = await words
    }

    /// No session while the app is locked or off screen.
    private func connect() async {
        guard isActive, !isLocked, let mac else { return }
        await mac.open()
        // It went off screen in the meantime.
        if !isActive || isLocked || self.mac !== mac { await mac.close(finishing: .zero) }
    }

    // MARK: The lock

    public func unlock() async {
        guard isLocked else { return }
        do {
            try await services.biometrics.confirm("Open Agetor")
            isLocked = false
            await connect()
        } catch {
            notice = Problem(error).text
        }
    }

    public var canLock: Bool { services.biometrics.isReady() }

    public func setLock(_ on: Bool) async {
        guard on != locksItself, !on || canLock else { return }
        do {
            // Whoever turns it off must be the one it keeps out others for.
            try await services.biometrics.confirm(on ? "Lock Agetor" : "Turn off the app lock")
            try await services.store.set(Setting.lock, to: on ? "on" : nil)
            locksItself = on
        } catch {
            notice = Problem(error).text
        }
    }

    // MARK: The orchestrator's chat

    public func setShowsToolCalls(_ on: Bool) async {
        showsToolCalls = on
        mac?.showsToolCalls = on
        do { try await services.store.set(Setting.toolCalls, to: on ? "shown" : nil) } catch { notice = Problem(error).text }
    }

    // MARK: The demo

    /// Whether the Mac on screen is the one that isn't there.
    public var isDemo: Bool { mac?.client is DemoMac }

    /// `isFull`: with one of everything that the app can show.
    public func showDemo(isFull: Bool = false) async {
        guard !isDemo else { return }
        await mac?.close(finishing: .zero)
        let folder = URL.temporaryDirectory.appending(path: "demo-\(UUID().uuidString)")
        guard let store = try? Store(folder: folder, secrets: NoSecrets()), (try? await store.save(DemoMac.record)) != nil else { return }
        // Nothing is signed for real, so nothing asks for Face ID.
        mac = MacModel(record: DemoMac.record, client: DemoMac(isFull: isFull), store: store) { _ in MemoryKey() }
        mac?.showsToolCalls = showsToolCalls
        await connect()
    }

    public func leaveDemo() async {
        guard isDemo else { return }
        await mac?.close(finishing: .zero)
        mac = nil
        if let record = macs.first { await show(record) }
        await connect()
    }

    // MARK: Notifications

    /// Apple's address for this app, which it gives at every start.
    public func received(_ token: PushToken) { notifications?.received(token) }

    /// The user tapped a notification.
    public func open(push sealed: String) async {
        guard let push = notifications?.open(sealed) else { return }
        await select(push.mac)
        if mac?.id == push.mac { destination = Destination(mac: push.mac, task: push.task) }
    }

    /// Whether a notification that arrives now gets a banner. The inbox shows what the Mac on screen says.
    public func shows(push sealed: String) -> Bool {
        guard let mac, mac.isCurrent, mac.isConnected, !isLocked, let push = notifications?.open(sealed) else { return true }
        return push.mac != mac.id || push.task == nil
    }

    // MARK: Macs

    public func select(_ id: String) async {
        guard mac?.id != id, let record = macs.first(where: { $0.id == id }) else { return }
        await mac?.close(finishing: .zero)
        await show(record)
        await connect()
    }

    public func paired(_ record: MacRecord) async {
        guard !macs.contains(where: { $0.id == record.id }) else { return }
        macs.append(record)
        await select(record.id)
    }

    private func show(_ record: MacRecord) async {
        let keyring = services.keyring
        guard let session = try? keyring.sessionKey(of: record.id), let secret = try? keyring.linkSecret(of: record.id),
            let deviceId = try? Bytes(hex: record.id)
        else {
            // iOS gives no secrets while the phone is locked. The Mac stays in the list, and is tried again when it is chosen.
            mac = nil
            notice = "The keys for \(record.name) can't be read. Unlock your phone and try again, or forget this computer and pair it again."
            return
        }
        let reach = Reach()
        let link = MacLink(
            mac: PairedMac(deviceId: deviceId, corePublicKey: record.corePublicKey, linkSecret: secret, sessionKey: session),
            relays: { [addresses = services.addresses] in
                if reach.isLost { await addresses.refreshSometimes() }
                return await addresses.relays()
            }, dialer: services.dialer, timing: services.timing, lastSeen: record.lastSeen)
        let model = MacModel(record: record, client: services.client?(record) ?? link, store: services.store) { reason in
            try keyring.approveKey(of: record.id, reason: reason)
        }
        model.showsToolCalls = showsToolCalls
        model.onSession = { [weak self, weak model] in
            reach.reached()
            if let self, let model, let index = macs.firstIndex(where: { $0.id == model.id }) { macs[index] = model.record }
            self?.notifications?.settle()
        }
        model.onLists = { [weak self, weak model] in
            if let self, let model { Task { await self.notifications?.clean(for: model) } }
        }
        model.onRemoval = { [weak self] in
            Task {
                await self?.wipe(record.id)
                self?.notice = "\(record.name) removed this phone. Everything from it was deleted here."
            }
        }
        mac = model
        try? await services.store.set(Setting.mac, to: record.id)
    }

    /// Whether the approve key still signs. After a change of faces or fingers only a new pairing helps.
    public func canApprove(with record: MacRecord) -> Bool { record.canApprove(enrollment: services.biometrics.enrollment()) }

    /// Tells the Mac if it is there, then deletes everything of it.
    public func forget(_ id: String) async {
        if let mac, mac.id == id, mac.isConnected { try? await mac.client.revokeSelf() }
        await wipe(id)
    }

    private func wipe(_ id: String) async {
        guard let record = macs.first(where: { $0.id == id }) else { return }
        macs.removeAll { $0.id == id }
        let wasShown = mac?.id == id
        if wasShown {
            let old = mac
            mac = nil
            await old?.client.stop(finishing: .zero)
        }
        await notifications?.forget(id)
        do {
            try services.keyring.forget(id, keepingRegistration: notifications != nil)
            try await services.store.forget(id)
        } catch {
            notice = "Not everything of \(record.name) could be deleted. Delete the app to be sure."
        }
        if wasShown, let next = macs.first {
            await show(next)
            await connect()
        }
    }
}

/// Since when the app has been trying without a session. After two minutes the addresses may have changed.
private final class Reach: Sendable {
    private let since = Mutex<Date?>(nil)

    var isLost: Bool {
        since.withLock { since in
            let start = since ?? .now
            since = start
            return Date.now.timeIntervalSince(start) > 120
        }
    }

    func reached() { since.withLock { $0 = nil } }
}
