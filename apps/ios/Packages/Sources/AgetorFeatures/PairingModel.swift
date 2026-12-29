import AgetorCrypto
import AgetorModels
import AgetorSession
import AgetorStore
import Foundation
import Observation

/// The way from the camera to a paired Mac.
@MainActor @Observable public final class PairingModel {
    public enum Phase: Sendable, Equatable {
        case scanning
        /// The code was read; what this phone shall be called on the Mac.
        case naming
        /// On the way to the Mac, and the Face ID that proves the approve key.
        case connecting
        /// The six digits to type on the Mac.
        case code(String)
        case done(MacRecord)
        case failed(String)
    }

    public static let maximumName = 40

    public private(set) var phase = Phase.scanning
    /// About the last code that was held in front of the camera.
    public private(set) var hint: String?
    public var name: String
    public private(set) var expiresAt = Date.distantPast
    /// What the code calls the Mac.
    public private(set) var macName = ""

    @ObservationIgnored private let services: AppServices
    @ObservationIgnored private var invitation: PairingInvitation?
    @ObservationIgnored private var work: Task<Void, Never>?

    /// `name`: what this device is, such as "iPhone".
    public init(services: AppServices, name: String) {
        self.services = services
        self.name = name
    }

    public func scanned(_ text: String) {
        guard phase == .scanning else { return }
        guard let invitation = try? PairingInvitation(scanned: text) else {
            hint = "That isn't a pairing code. Open Agetor on your computer, then Remote Access, then Pair a Phone."
            return
        }
        let expiresAt = Date(milliseconds: invitation.expiresAt)
        guard expiresAt > .now else {
            hint = "That code has expired. Make a new one on your computer."
            return
        }
        guard services.biometrics.isReady() else {
            phase = .failed("Set up Face ID or Touch ID in Settings first. This phone approves with it.")
            return
        }
        self.invitation = invitation
        self.expiresAt = expiresAt
        macName = invitation.macName.oneLine
        hint = nil
        phase = .naming
    }

    /// The Mac counts UTF-16 units, of which an emoji takes several.
    var trimmedName: String {
        var trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.utf16.count > Self.maximumName { trimmed.removeLast() }
        return trimmed
    }
    public var canPair: Bool { phase == .naming && !trimmedName.isEmpty }

    public func pair() {
        guard canPair, let invitation else { return }
        phase = .connecting
        let (services, name) = (services, trimmedName)
        work = Task { [weak self] in
            do {
                let keyring = services.keyring
                let keys = try keyring.newKeys()
                // Before the approve key is used: a face that is added while the user pairs must count as a change.
                let enrollment = services.biometrics.enrollment()
                let pairing = Pairing(
                    invitation: invitation, name: name, appVersion: services.version,
                    keys: PairingKeys(
                        session: try keyring.sessionKey(keys), approve: try keyring.approveKey(keys, reason: "Pair this phone with your computer"),
                        pushPublicKey: keys.pushPublicKey), addresses: services.addresses, dialer: services.dialer, timing: services.timing)
                let result = try await pairing.run { [weak self] code in await self?.show(code) }
                let record = MacRecord(
                    deviceId: result.deviceId, name: invitation.macName, corePublicKey: invitation.corePublicKey, level: result.level, enrollment: enrollment)
                try keyring.save(keys, linkSecret: result.linkSecret, of: record.id)
                do { try await services.store.save(record) } catch {
                    try? keyring.forget(record.id)
                    throw error
                }
                self?.phase = .done(record)
            } catch {
                guard !Task.isCancelled else { return }
                self?.phase = .failed(Self.text(of: error))
            }
        }
    }

    private func show(_ code: String) { if phase == .connecting { phase = .code(code) } }

    public func cancel() { work?.cancel() }

    /// From the start, with a new code.
    public func again() {
        work?.cancel()
        invitation = nil
        hint = nil
        phase = .scanning
    }

    private static func text(of error: any Error) -> String {
        switch error {
        case PairingError.expired: "The time is up. Make a new code on your computer."
        case PairingError.unknownRelay: "This code names a server that isn't Agetor's. Don't use it."
        case PairingError.macNotWaiting: "Your computer isn't waiting any more. Open the pairing window again and scan the new code."
        case PairingError.refused: "Your computer ended the pairing. Make a new code to try again."
        case PairingError.broken: "The answer didn't come from the computer whose code you scanned. Make a new code to try again."
        case PairingError.connectionLost: "The connection was lost. Make a new code to try again."
        case ApprovalError.cancelled: "Pairing needs your approval with Face ID or Touch ID. Make a new code to try again."
        default: Problem(error).text ?? "Something went wrong. Make a new code to try again."
        }
    }
}
