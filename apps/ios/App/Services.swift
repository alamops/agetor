import AgetorCrypto
import AgetorFeatures
import AgetorSession
import AgetorStore
import Foundation

/// What the app is built on, on a phone.
enum Services {
    static func live() throws -> AppServices {
        let folder = URL.applicationSupportDirectory.appending(path: "Agetor", directoryHint: .isDirectory)
        let secrets = Keychain(privateGroup: try value("AgetorKeychainGroup"), pushGroup: try value("AgetorPushKeychainGroup"))
        let version = (try? value("CFBundleShortVersionString")) ?? ""
        #if DEBUG
            if let seam = Seam() { return try seam.services(folder: folder, version: version) }
        #endif
        return AppServices(
            store: try Store(folder: folder, secrets: secrets), keyring: Keyring(secrets: secrets, maker: EnclaveKeys()),
            addresses: Addresses(source: source, storage: AddressFile(folder: folder)),
            biometrics: AppServices.Biometrics(
                isReady: { Biometry.isReady }, enrollment: { Biometry.enrollment }, confirm: { try await Biometry.confirm(reason: $0) }), version: version,
            notifications: SystemNotifications(), speech: speech)
    }

    private static var speech: (any SpeechSystem)? {
        if #available(iOS 26, *) { PhoneSpeech() } else { nil }
    }

    /// The signed file that names the relay and the push gateway, and the keys that may sign it.
    private static var source: Addresses.Source {
        #if STAGING || DEBUG
            let name = "agetor-remote-staging.json"
        #else
            let name = "agetor-remote.json"
        #endif
        return Addresses.Source(
            file: URL(string: "https://www.agetor.dev/.well-known/\(name)")!, publicKeys: AddressKeys.publicKeys, builtInRelay: nil, builtInPush: nil)
    }

    private struct Missing: Error { let key: String }

    private static func value(_ key: String) throws -> String {
        guard let value = Bundle.main.object(forInfoDictionaryKey: key) as? String, !value.isEmpty else { throw Missing(key: key) }
        return value
    }

    /// What a test asked for with the start of the app.
    @MainActor static func finishStart(_ app: AppModel?) async {
        #if DEBUG
            guard let app else { return }
            do { try await Seam.pair(app) } catch { fatalError("-device: \(error)") }
            if Seam.isDemoFull || ProcessInfo.processInfo.arguments.contains("-demo"), app.mac == nil { await app.showDemo(isFull: Seam.isDemoFull) }
        #endif
    }
}

/// The public halves of the keys that sign the address file, the same as in `src/bun/remote/address-keys.ts`. The app accepts no other file.
enum AddressKeys {
    #if STAGING || DEBUG
        private static let hex = [
            "04ecf984c1abd0f024c036101d844c53b4fb855dd0a267fdb6ac45bd077af77aab36963415b32a10d8601709c61f396aba79f2ccac7d952bf5c5b9b8944f495e08"
        ]
    #else
        private static let hex = [
            "04de5733bdcd3fc0608d7587af744ed7ebd97e0cab1f77bf7ceb34f8a368e440caf6f3354baa2f3eeddf8085efd1664622ed79b6e61f621351b4e470dca855fe1a",
            "048a769604e6520610b312f97a0ca220f509d53d38d72afb365070dfeb2dc74e2d01ebc42d241efef30c2144622ea1fad177aa099924d0ac7b35f7e80b4d44b495",  // the backup
        ]
    #endif

    static let publicKeys = hex.map { try! Bytes(hex: $0) }
}

private struct AddressFile: AddressStorage {
    let folder: URL
    private var file: URL { folder.appending(path: "addresses.json") }

    func load() throws -> Bytes? {
        guard FileManager.default.fileExists(atPath: file.path) else { return nil }
        return Bytes(try Data(contentsOf: file))
    }

    func save(_ bytes: Bytes) throws { try Data(bytes).write(to: file, options: [.atomic, .completeFileProtection]) }
}
