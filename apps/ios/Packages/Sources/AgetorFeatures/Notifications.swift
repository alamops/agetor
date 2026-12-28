import AgetorCrypto
import AgetorSession
import AgetorStore
import Foundation
import Observation

/// What the app needs of iOS for its notifications.
public protocol NotificationSystem: Sendable {
    func permission() async -> Notifications.Permission
    /// Shows the question of iOS, which it asks only once.
    func ask() async
    /// Asks Apple for the push token. It comes with `AppModel.received`.
    func requestToken() async
    /// The notifications that are still in the list of iOS, by their ids, with what the Mac sealed.
    func delivered() async -> [String: String]
    func remove(_ ids: [String])
}

/// Notifications from the paired Macs: the permission, and what the push gateway and each Mac have to know to reach this phone. There is
/// one registration for each Mac, so that forgetting one leaves the others' alone.
@MainActor @Observable public final class Notifications {
    public enum Permission: Sendable { case notAsked, denied, allowed }

    public private(set) var permission: Permission?
    /// Whether to say what notifications are for, before iOS asks.
    public private(set) var shouldExplain = false

    @ObservationIgnored private let system: any NotificationSystem
    @ObservationIgnored private let services: AppServices
    @ObservationIgnored private let gateway: @Sendable (String) -> PushGateway
    @ObservationIgnored private var token: PushToken?
    @ObservationIgnored private var settling: Task<Void, Never>?
    @ObservationIgnored private var again = false
    @ObservationIgnored private weak var app: AppModel?

    private enum Setting {
        static let explained = "notifications-explained"
        /// Macs that were forgotten while the gateway couldn't be told.
        static let leftovers = "unregister"
    }
    /// The gateway deletes a registration that was not used for 90 days, and a Mac that found one gone waits for a new one.
    private static let renewal: TimeInterval = 7 * 86_400

    init(system: any NotificationSystem, services: AppServices, gateway: @escaping @Sendable (String) -> PushGateway, app: AppModel) {
        self.system = system
        self.services = services
        self.gateway = gateway
        self.app = app
    }

    /// Whether the inbox says that nothing will arrive while the app is closed.
    public var areOff: Bool { permission == .denied || permission == .notAsked && !shouldExplain }

    // MARK: The permission

    public func allow() async {
        await explained()
        await system.ask()
        settle()
        await settled()
    }

    public func notNow() async { await explained() }

    private func explained() async {
        shouldExplain = false
        try? await services.store.set(Setting.explained, to: "yes")
    }

    // MARK: The registrations

    func received(_ token: PushToken) {
        self.token = token
        settle()
    }

    /// Brings the gateway and the Macs up to date. What fails is tried again the next time: when the app opens, or a Mac connects.
    func settle() {
        guard settling == nil else { return again = true }
        settling = Task {
            repeat {
                again = false
                await settleOnce()
            } while again
            settling = nil
        }
    }

    func settled() async { await settling?.value }

    private func settleOnce() async {
        // Without a gateway there is nothing to ask the user for.
        guard let app, let address = await services.addresses.push else { return permission = nil }
        let now = await system.permission()
        permission = now
        if now == .notAsked, !app.macs.isEmpty {
            shouldExplain = (try? await services.store.setting(Setting.explained)) == nil
        } else {
            shouldExplain = false
        }
        let gateway = gateway(address)
        await tidy(gateway)
        guard now == .allowed else {
            for mac in app.macs { _ = await unregister(mac.id, gateway) }
            return
        }
        guard let token else { return await system.requestToken() }
        for mac in app.macs { await renew(mac.id, token, gateway) }
        if let mac = app.mac, mac.isConnected, !app.isDemo { await register(mac, token, gateway) }
    }

    /// The Mac gets the registration before the phone keeps it: one that is kept is known to both.
    private func register(_ mac: MacModel, _ token: PushToken, _ gateway: PushGateway) async {
        do {
            guard try services.keyring.registration(of: mac.id) == nil else { return }
            let (reference, sendKey) = try await gateway.register(token)
            do {
                try await mac.client.registerPush(reference: reference, sendKey: sendKey)
                // It can have been forgotten in the meantime.
                guard app?.macs.contains(where: { $0.id == mac.id }) == true else { throw CancellationError() }
                try services.keyring.save(Keyring.Registration(reference: reference, sendKey: sendKey), of: mac.id)
            } catch {
                try? await gateway.unregister(reference, sendKey: sendKey)
                throw error
            }
            try await services.store.setPushed(token.bytes, of: mac.id)
        } catch {}
    }

    private func renew(_ mac: String, _ token: PushToken, _ gateway: PushGateway) async {
        do {
            guard let registration = try services.keyring.registration(of: mac) else { return }
            let pushed = try await services.store.pushed(of: mac)
            if let pushed, pushed.token == token.bytes, Date.now.timeIntervalSince(pushed.at) < Self.renewal { return }
            do {
                try await gateway.replace(registration.reference, sendKey: registration.sendKey, with: token)
                try await services.store.setPushed(token.bytes, of: mac)
            } catch PushGateway.Failure.gone {
                try services.keyring.save(nil, of: mac)
            }
        } catch {}
    }

    /// Whether the gateway has no registration of this Mac any more.
    private func unregister(_ mac: String, _ gateway: PushGateway) async -> Bool {
        do {
            guard let registration = try services.keyring.registration(of: mac) else { return true }
            do { try await gateway.unregister(registration.reference, sendKey: registration.sendKey) } catch PushGateway.Failure.gone {}
            try services.keyring.save(nil, of: mac)
            return true
        } catch {
            return false
        }
    }

    // MARK: Forgetting a Mac

    /// Call it before the keys of the Mac go, all but its registration.
    func forget(_ mac: String) async {
        await remove(of: mac) { _ in true }
        guard (try? services.keyring.registration(of: mac)) != nil else { return }
        await setLeftovers(await leftovers() + [mac])
        settle()
    }

    private func tidy(_ gateway: PushGateway) async {
        for mac in await leftovers() where await unregister(mac, gateway) { await setLeftovers(await leftovers().filter { $0 != mac }) }
    }

    private func leftovers() async -> [String] {
        ((try? await services.store.setting(Setting.leftovers)) ?? "").split(separator: " ").map(String.init)
    }

    private func setLeftovers(_ macs: [String]) async {
        try? await services.store.set(Setting.leftovers, to: macs.isEmpty ? nil : macs.joined(separator: " "))
    }

    // MARK: The ones that arrived

    func open(_ sealed: String) -> ReceivedPush? {
        ReceivedPush(sealed: sealed, keys: services.keyring.pushKeys(of: (app?.macs ?? []).map(\.id)))
    }

    /// Takes away the ones about tasks that don't wait for the user any more.
    func clean(for mac: MacModel) async {
        await remove(of: mac.id) { push in
            guard let task = push.task else { return false }
            return !mac.waits(task, after: push.payload.kind)
        }
    }

    private func remove(of mac: String, where isOver: (ReceivedPush) -> Bool) async {
        let keys = services.keyring.pushKeys(of: [mac])
        let over = await system.delivered().filter { ReceivedPush(sealed: $0.value, keys: keys).map(isOver) ?? false }
        if !over.isEmpty { system.remove(Array(over.keys)) }
    }
}
