#if canImport(LocalAuthentication)
import AgetorCrypto
import CryptoKit
import Foundation
import LocalAuthentication
import Security
import Synchronization

/// Signing keys that are made in the Secure Enclave and never leave it.
public struct EnclaveKeys: KeyMaker {
    public static var isAvailable: Bool { SecureEnclave.isAvailable }

    public init() {}

    public func newSessionKey() throws -> Bytes {
        Bytes(try SecureEnclave.P256.Signing.PrivateKey(accessControl: Self.control(.privateKeyUsage)).dataRepresentation)
    }

    public func newApproveKey() throws -> Bytes {
        Bytes(try SecureEnclave.P256.Signing.PrivateKey(accessControl: Self.approving()).dataRepresentation)
    }

    public func sessionKey(_ stored: Bytes) throws -> any SigningKey {
        SessionKey(key: try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: Data(stored)))
    }

    public func approveKey(_ stored: Bytes, reason: String) throws -> any SigningKey {
        do {
            let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: Data(stored))
            return ApproveKey(stored: Data(stored), publicKey: Bytes(key.publicKey.x963Representation), reason: reason)
        } catch {
            throw ApprovalError.failed
        }
    }

    private static func control(_ flags: SecAccessControlCreateFlags) throws -> SecAccessControl {
        var error: Unmanaged<CFError>?
        guard let control = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, flags, &error) else {
            throw error?.takeRetainedValue() ?? CocoaError(.featureUnsupported)
        }
        return control
    }

    /// The faces or fingers that are set up now, and no passcode instead: someone who knows the passcode can still approve nothing.
    private static func approving() throws -> SecAccessControl { try control([.privateKeyUsage, .biometryCurrentSet]) }

    private struct SessionKey: SigningKey {
        let key: SecureEnclave.P256.Signing.PrivateKey
        var publicKey: Bytes { Bytes(key.publicKey.x963Representation) }
        func sign(_ message: Bytes) throws -> Bytes { Bytes(try key.signature(for: message).rawRepresentation) }
    }

    private struct ApproveKey: SigningKey {
        let stored: Data
        let publicKey: Bytes
        let reason: String

        /// One prompt: the context that Face ID approved is the one that the key signs with, once.
        func sign(_ message: Bytes) async throws -> Bytes {
            let context = LAContext()
            context.localizedFallbackTitle = ""
            defer { context.invalidate() }
            do {
                try await Biometry.confirm(with: context, control: try EnclaveKeys.approving(), reason: reason)
                let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: stored, authenticationContext: context)
                return Bytes(try key.signature(for: message).rawRepresentation)
            } catch let error as LAError {
                throw ApprovalError(error)
            } catch {
                throw ApprovalError.failed
            }
        }
    }
}

extension ApprovalError {
    public init(_ error: LAError) {
        self =
            switch error.code {
            case .userCancel, .systemCancel, .appCancel, .userFallback: .cancelled
            case .authenticationFailed, .biometryLockout: .notRecognized
            default: .unavailable
            }
    }
}

public enum Biometry {
    private static let prompts = Mutex(0)

    /// Whether a prompt is on screen now. The app isn't in front then, though the user is looking at it.
    public static var isAsking: Bool { prompts.withLock { $0 > 0 } }

    public enum Kind: Sendable { case faceID, touchID, none }

    /// What this device has, set up or not.
    public static var kind: Kind {
        let context = LAContext()
        _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
        return switch context.biometryType {
        case .faceID: .faceID
        case .touchID: .touchID
        default: .none
        }
    }

    public static var isReady: Bool { LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) }

    /// Changes when a face or finger is added or removed. It says nothing about them.
    public static var enrollment: Bytes? {
        let context = LAContext()
        _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
        return context.domainState.biometry.stateHash.map { Bytes($0) }
    }

    /// Asks for Face ID or Touch ID, never for the passcode. For the app lock.
    public static func confirm(reason: String) async throws(ApprovalError) {
        let context = LAContext()
        context.localizedFallbackTitle = ""
        prompts.withLock { $0 += 1 }
        defer { prompts.withLock { $0 -= 1 } }
        do {
            try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, any Error>) in
                context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason) { yes, error in
                    if yes { done.resume() } else { done.resume(throwing: error ?? LAError(.authenticationFailed)) }
                }
            }
        } catch {
            throw (error as? LAError).map { ApprovalError($0) } ?? .unavailable
        }
    }

    fileprivate static func confirm(with context: LAContext, control: SecAccessControl, reason: String) async throws {
        // The system calls back on a thread of its own, and a context may be ended from any.
        nonisolated(unsafe) let (context, control) = (context, control)
        prompts.withLock { $0 += 1 }
        defer { prompts.withLock { $0 -= 1 } }
        // Closes the prompt when what it was for is over, such as a pairing whose time is up.
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, any Error>) in
                context.evaluateAccessControl(control, operation: .useKeySign, localizedReason: reason) { yes, error in
                    if yes { done.resume() } else { done.resume(throwing: error ?? LAError(.authenticationFailed)) }
                }
            }
        } onCancel: {
            context.invalidate()
        }
    }
}
#endif
