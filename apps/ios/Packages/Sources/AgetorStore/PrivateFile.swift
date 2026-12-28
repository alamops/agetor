import AgetorCrypto
import Foundation

/// One small file in the store's folder, which iOS protects like the database: the signed address file.
public struct PrivateFile: Sendable {
    private let url: URL

    public init(_ name: String, in folder: URL) { url = folder.appendingPathComponent(name) }

    /// nil when there is no such file. Throws when it can't be read now, as while the phone is locked.
    public func read() throws -> Bytes? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        return Bytes(try Data(contentsOf: url))
    }

    public func write(_ value: Bytes) throws {
        #if os(iOS)
        try Data(value).write(to: url, options: [.atomic, .completeFileProtection])
        #else
        try Data(value).write(to: url, options: .atomic)
        #endif
    }
}
