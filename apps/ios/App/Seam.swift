#if DEBUG
    import AgetorCrypto
    import AgetorFeatures
    import AgetorModels
    import AgetorSession
    import AgetorStore
    import Foundation
    import Synchronization

    /// What a test asks for with the arguments of the app: `-relay ws://127.0.0.1:4330` for a relay on this computer, and `-demo` to start
    /// in the demo, or `-demo-full` with one of everything. Only a debug build has it. The keys are in memory, because a simulator has no Secure Enclave and no face.
    struct Seam {
        private let relay: String

        /// `-pairing-code …`: what the camera would read.
        static var pairingCode: String? { argument("-pairing-code") }

        private static let secrets = Memory()

        /// `-locked`: an app that starts locked, and a face that doesn't open it. `-ask-notifications`: a phone that was not asked for them yet.
        private static func has(_ name: String) -> Bool { ProcessInfo.processInfo.arguments.contains(name) }
        static var isOldChat: Bool { has("-old-chat") }
        static var isDemoFull: Bool { has("-demo-full") }
        /// `-still`: nothing moves without end, which would keep a test waiting for the app to rest.
        static var isStill: Bool { has("-still") }

        /// `-device {…}`: a Mac that this phone is paired with already, with the keys that `companion-host.ts` made for it.
        @MainActor static func pair(_ app: AppModel) async throws {
            guard app.macs.isEmpty, let device = try argument("-device").map({ try JSONValue(content: $0) }) else { return }
            func bytes(_ key: String) throws -> Bytes { try Bytes(hex: device[key]?.stringValue ?? "") }
            let record = MacRecord(
                deviceId: try bytes("id"), name: "Mac", corePublicKey: try bytes("corePub"),
                level: device["level"]?.stringValue.flatMap(RemoteLevel.init) ?? .observe, enrollment: nil)
            secrets.write(try bytes("sessionSecret"), as: .session, of: record.id)
            secrets.write(try bytes("approveSecret"), as: .approve, of: record.id)
            secrets.write(try bytes("linkSecret"), as: .link, of: record.id)
            try await app.services.store.save(record)
            await app.paired(record)
        }

        /// Before the app reads what the phone kept.
        @MainActor static func lock(_ app: AppModel) async {
            if app.isLoading, has("-locked") { try? await app.services.store.set("lock", to: "on") }
        }

        private static func argument(_ name: String) -> String? {
            let arguments = ProcessInfo.processInfo.arguments
            return arguments.firstIndex(of: name).flatMap { arguments.indices.contains($0 + 1) ? arguments[$0 + 1] : nil }
        }

        init?() {
            let arguments = ProcessInfo.processInfo.arguments
            if let relay = Self.argument("-relay") {
                self.relay = relay
            } else if arguments.contains("-demo") || arguments.contains("-demo-full") || arguments.contains("-clean") {
                relay = "ws://127.0.0.1:1"
            } else {
                return nil
            }
        }

        func services(folder: URL, version: String) throws -> AppServices {
            let secrets = Self.secrets
            // The keys of the last start are gone, so its Macs go too.
            let folder = folder.appending(path: "test-\(UUID().uuidString)")
            return AppServices(
                store: try Store(folder: folder, secrets: secrets), keyring: Keyring(secrets: secrets, maker: SoftwareKeys { _ in }),
                addresses: Addresses(relay: relay, push: Self.has("-ask-notifications") ? "http://127.0.0.1:1" : nil),
                biometrics: AppServices.Biometrics(
                    isReady: { true }, enrollment: { nil }, confirm: { if Self.has("-locked"), $0 == "Open Agetor" { throw ApprovalError.cancelled } }),
                version: version, notifications: Self.has("-ask-notifications") ? NotAsked() : nil, speech: Spoken())
        }

        /// Somebody who says the same thing every time: a simulator can't listen.
        private struct Spoken: SpeechSystem {
            func languages() async -> [String] { ["en-US", "pt-BR"] }

            func listen(in language: String) -> Recording {
                let (updates, sender) = AsyncThrowingStream.makeStream(of: Recording.Update.self)
                sender.yield(.listening)
                let first = Task {
                    try await Task.sleep(for: .milliseconds(300))
                    sender.yield(.heard("Use the short"))
                }
                sender.onTermination = { _ in first.cancel() }
                return Recording(updates: updates) {
                    sender.yield(.heard("Use the short month."))
                    sender.finish()
                }
            }
        }

        private struct NotAsked: NotificationSystem {
            func permission() async -> Notifications.Permission { .notAsked }
            func ask() async {}
            func requestToken() async {}
            func delivered() async -> [String: String] { [:] }
            func remove(_ ids: [String]) {}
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
