#if DEBUG
    import AgetorFeatures
    import AgetorSession
    import AgetorStore
    import AgetorCrypto
    import Foundation
    import Synchronization

    /// What a test asks for with the arguments of the app: `-relay ws://127.0.0.1:4330` for a relay on this computer, and `-demo` to start
    /// in the demo. Only a debug build has it. The keys are in memory, because a simulator has no Secure Enclave and no face.
    struct Seam {
        private let relay: String

        /// `-pairing-code …`: what the camera would read.
        static var pairingCode: String? { argument("-pairing-code") }

        private static func argument(_ name: String) -> String? {
            let arguments = ProcessInfo.processInfo.arguments
            return arguments.firstIndex(of: name).flatMap { arguments.indices.contains($0 + 1) ? arguments[$0 + 1] : nil }
        }

        init?() {
            let arguments = ProcessInfo.processInfo.arguments
            if let relay = Self.argument("-relay") {
                self.relay = relay
            } else if arguments.contains("-demo") || arguments.contains("-clean") {
                relay = "ws://127.0.0.1:1"
            } else {
                return nil
            }
        }

        func services(folder: URL, version: String) throws -> AppServices {
            let secrets = Memory()
            // The keys of the last start are gone, so its Macs go too.
            let folder = folder.appending(path: "test-\(UUID().uuidString)")
            return AppServices(
                store: try Store(folder: folder, secrets: secrets), keyring: Keyring(secrets: secrets, maker: SoftwareKeys { _ in }),
                addresses: Addresses(relay: relay, push: nil),
                biometrics: AppServices.Biometrics(isReady: { true }, enrollment: { nil }, confirm: { _ in }), version: version)
        }

        private final class Memory: SecretStore {
            private let values = Mutex<[String: Bytes]>([:])

            func read(_ secret: Secret, of mac: String) -> Bytes? { values.withLock { $0["\(secret) \(mac)"] } }
            func write(_ value: Bytes, as secret: Secret, of mac: String) { values.withLock { $0["\(secret) \(mac)"] = value } }
            func delete(_ secret: Secret, of mac: String) { values.withLock { $0["\(secret) \(mac)"] = nil } }
            func deleteEverything() { values.withLock { $0 = [:] } }
        }
    }
#endif
