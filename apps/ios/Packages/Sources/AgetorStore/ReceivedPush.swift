import AgetorCrypto

/// A push that one of the paired Macs sealed for this phone, opened.
public struct ReceivedPush: Sendable, Equatable {
    /// The Mac whose key opened it.
    public let mac: String
    public let payload: PushPayload

    /// Where a notification has it.
    public static let field = "sealed"

    /// nil when no key opens it: a Mac that was forgotten, or something that no Mac sent. `keys` are by the id of the Mac.
    public init?(sealed: String, keys: [String: Bytes]) {
        guard let bytes = try? Bytes(base64: sealed) else { return nil }
        for (mac, key) in keys {
            guard let payload = try? PushPayload(opening: bytes, pushSecret: key) else { continue }
            self.mac = mac
            self.payload = payload
            return
        }
        return nil
    }

    /// The task it is about, unless it is about the phones of the Mac.
    public var task: String? { payload.kind == "device-paired" || payload.kind == "device-revoked" ? nil : payload.taskId }
}
