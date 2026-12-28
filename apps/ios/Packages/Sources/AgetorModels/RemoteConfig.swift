import AgetorCrypto

/// The signed address file on agetor.dev: which relay and push gateway to use (`packages/remote-protocol/src/remote-config.ts`,
/// `vectors/agetor-remote-config.json`). No other address counts.
public struct RemoteConfig: Sendable, Equatable {
    public static let maximumBytes = 8 * 1024

    public enum Refusal: Error, Equatable {
        case size
        case format
        /// None of the keys built into the app signed it.
        case signature
        /// Not newer than the one the app has.
        case version
    }

    public struct Previous: Sendable, Equatable {
        public let relayURL: String
        public let until: Int64
    }

    public let version: Int64
    public let issuedAt: Int64
    public let relayURL: String
    public let pushURL: String
    /// Relays that are still in use, each until a time.
    public let previous: [Previous]

    /// `loopback` also takes `ws://` and `http://` on this machine, for tests.
    public init(signed file: Bytes, publicKeys: [Bytes], newerThan held: Int64? = nil, loopback: Bool = false) throws(Refusal) {
        guard file.count <= Self.maximumBytes else { throw .size }
        let signed: Bytes
        let signature: Bytes
        do {
            let object = try StrictObject(try JSONValue(strict: file), fields: ["config", "sig"], at: "file")
            let json = try object.required("config")
            let config = try StrictObject(
                json, fields: ["kind", "v", "version", "issuedAt", "relayUrl", "pushUrl", "previous"], at: "config")
            _ = try Strict.literal(try config.required("kind"), "agetor-remote-config", at: "config.kind")
            _ = try Strict.literal(try config.required("v"), Int64(1), at: "config.v")
            version = try Strict.integer(try config.required("version"), 1...9_007_199_254_740_991, at: "config.version")
            issuedAt = try Strict.integer(try config.required("issuedAt"), Self.times, at: "config.issuedAt")
            relayURL = try Self.address(try config.required("relayUrl"), "ws", loopback)
            pushURL = try Self.address(try config.required("pushUrl"), "http", loopback)
            previous = try Strict.array(try config.required("previous"), max: 4, at: "config.previous") {
                let entry = try StrictObject($0, fields: ["relayUrl", "until"], at: "config.previous")
                return Previous(
                    relayURL: try Self.address(try entry.required("relayUrl"), "ws", loopback),
                    until: try Strict.integer(try entry.required("until"), Self.times, at: "config.previous.until"))
            }
            signature = try Strict.hex(try object.required("sig"), bytes: 64, at: "sig")
            signed = try json.canonicalBytes()
        } catch {
            throw .format
        }
        guard publicKeys.contains(where: { ES256.verify(publicKey: $0, message: signed, signature: signature) }) else { throw .signature }
        if let held, version <= held { throw .version }
    }

    private static let times: ClosedRange<Int64> = 0...253_402_300_799_999

    /// One spelling per address, because the one in a pairing code is compared with these as text.
    private static func address(_ value: JSONValue, _ scheme: String, _ loopback: Bool) throws -> String {
        let text = try Strict.string(value, 8...512, .any, at: "address")
        guard isAddress(text, scheme: scheme, loopback: loopback) else { throw ParseError("address: not a plain \(scheme)s:// address") }
        return text
    }

    /// `scheme://host[:port][/path]`: a lower-case host, no user name, query or fragment, and no slash at the end.
    static func isAddress(_ text: String, scheme: String, loopback: Bool) -> Bool {
        let bytes = Bytes(text.utf8)
        let secure = Bytes("\(scheme)s://".utf8)
        let plain = Bytes("\(scheme)://".utf8)
        let isSecure = bytes.starts(with: secure)
        guard isSecure || (loopback && bytes.starts(with: plain)) else { return false }
        let parts = bytes.dropFirst(isSecure ? secure.count : plain.count).split(separator: UInt8(ascii: "/"), omittingEmptySubsequences: false)
        let authority = parts[0].split(separator: UInt8(ascii: ":"), omittingEmptySubsequences: false)
        func isLower(_ c: UInt8) -> Bool { (97...122).contains(c) }
        func isDigit(_ c: UInt8) -> Bool { (48...57).contains(c) }
        let hostIsPlain = authority[0].split(separator: UInt8(ascii: "."), omittingEmptySubsequences: false).allSatisfy { label in
            !label.isEmpty && label.allSatisfy { isLower($0) || isDigit($0) || $0 == UInt8(ascii: "-") }
        }
        let host = String(decoding: authority[0], as: UTF8.self)
        guard hostIsPlain, isSecure || host == "localhost" || host == "127.0.0.1" else { return false }
        guard authority.count == 1 || (authority.count == 2 && (1...5).contains(authority[1].count) && authority[1].allSatisfy(isDigit)) else {
            return false
        }
        return parts.dropFirst().allSatisfy { part in
            !part.isEmpty && part.allSatisfy { isLower($0) || isDigit($0) || (65...90).contains($0) || "._~-".utf8.contains($0) }
        }
    }
}
