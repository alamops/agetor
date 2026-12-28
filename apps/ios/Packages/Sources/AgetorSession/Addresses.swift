import AgetorCrypto
import AgetorModels
import Foundation

/// Where the last good address file is kept.
public protocol AddressStorage: Sendable {
    /// nil when there is none. Throws when there may be one that can't be read now.
    func load() throws -> Bytes?
    func save(_ file: Bytes) throws
}

/// Which relay and push gateway the app uses: what the signed file on agetor.dev says, and until the app holds one, what the build has
/// built in.
public actor Addresses {
    public struct Source: Sendable {
        let file: URL
        let publicKeys: [Bytes]
        let builtInRelay: String?
        let builtInPush: String?

        public init(file: URL, publicKeys: [Bytes], builtInRelay: String?, builtInPush: String?) {
            self.file = file
            self.publicKeys = publicKeys
            self.builtInRelay = builtInRelay
            self.builtInPush = builtInPush
        }
    }

    private enum Origin {
        case signed(Source, any AddressStorage, @Sendable (URL) async throws -> Bytes)
        case fixed(relay: String, push: String?)
    }

    private let origin: Origin
    private var config: RemoteConfig?
    private var fetchedAt: Date?
    private var triedAt: Date?
    private var fetching: Task<Void, Never>?
    /// Until the stored file was read, the app doesn't know which version it had, and takes no other.
    private var isLoaded = false

    public init(source: Source, storage: any AddressStorage) {
        self.init(source: source, storage: storage, fetch: Self.fetch)
    }

    init(source: Source, storage: any AddressStorage, fetch: @escaping @Sendable (URL) async throws -> Bytes) {
        origin = .signed(source, storage, fetch)
        (isLoaded, config) = Self.stored(source, storage)
    }

    /// Checked again: the copy on the phone counts for no more than the one on the web.
    private static func stored(_ source: Source, _ storage: any AddressStorage) -> (Bool, RemoteConfig?) {
        do {
            guard let file = try storage.load() else { return (true, nil) }
            return (true, try? RemoteConfig(signed: file, publicKeys: source.publicKeys))
        } catch {
            return (false, nil)
        }
    }

    /// The file that the app has. One that couldn't be read before, because the phone was locked, is read now.
    public var signed: RemoteConfig? {
        if !isLoaded, case .signed(let source, let storage, _) = origin { (isLoaded, config) = Self.stored(source, storage) }
        return config
    }

    /// The local test relay of a debug build.
    public init(relay: String, push: String?) { origin = .fixed(relay: relay, push: push) }

    public var relay: String? {
        switch origin {
        case .signed(let source, _, _): signed?.relayURL ?? source.builtInRelay
        case .fixed(let relay, _): relay
        }
    }

    /// `relay`, then the ones from before that Agetor still runs.
    public func relays(now: Date = .now) -> [String] {
        let milliseconds = Int64(now.timeIntervalSince1970 * 1000)
        return [relay].compactMap(\.self) + (signed?.previous.filter { $0.until > milliseconds }.map(\.relayURL) ?? [])
    }

    public var push: String? {
        switch origin {
        case .signed(let source, _, _): signed?.pushURL ?? source.builtInPush
        case .fixed(_, let push): push
        }
    }

    /// Reads the file again when the last reading is more than a day old.
    public func refreshDaily(now: Date = .now) async {
        if let fetchedAt, now.timeIntervalSince(fetchedAt) < 86_400 { return }
        await refreshSometimes(now: now)
    }

    /// For when the relay can't be reached. At most every ten minutes.
    public func refreshSometimes(now: Date = .now) async {
        if let triedAt, now.timeIntervalSince(triedAt) < 600 { return }
        await refresh(now: now)
    }

    /// Whether a pairing code may name this relay. A relay the app doesn't know yet gets one fresh look at the file.
    public func allows(relay address: String, now: Date = .now) async -> Bool {
        if isKnown(address, now) { return true }
        await refresh(now: now)
        return isKnown(address, now)
    }

    private func isKnown(_ address: String, _ now: Date) -> Bool {
        relays(now: now).contains(address)
    }

    /// Whoever asks while the file is being read waits for that reading, until what it says counts.
    private func refresh(now: Date) async {
        guard case .signed(let source, let storage, let fetch) = origin else { return }
        triedAt = now
        if fetching == nil {
            fetching = Task {
                if let file = try? await fetch(source.file) { adopt(file, source, storage, now) }
                fetching = nil
            }
        }
        await fetching?.value
    }

    private func adopt(_ file: Bytes, _ source: Source, _ storage: any AddressStorage, _ now: Date) {
        let known = signed
        guard isLoaded else { return }
        do {
            config = try RemoteConfig(signed: file, publicKeys: source.publicKeys, newerThan: known?.version)
            fetchedAt = now
            try? storage.save(file)
        } catch RemoteConfig.Refusal.version {
            // The one the app has is still the newest.
            fetchedAt = now
        } catch {}
    }

    private static func fetch(_ url: URL) async throws -> Bytes {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 15)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let session = URLSession.plain()
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200, data.count <= RemoteConfig.maximumBytes else { throw RelayError.badAddress }
        return Bytes(data)
    }
}
