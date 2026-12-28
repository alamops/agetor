public struct PaddingError: Error, Equatable {
    public let reason: String
}

/// Padding inside the encryption: the payload, `0x80`, then zeros up to the smallest bucket that fits.
public enum Padding {
    public static func bucket(for count: Int) -> Int? {
        ProtocolConstants.paddingBuckets.first { count + 1 <= $0 }
    }

    public static func pad(_ payload: Bytes) throws -> Bytes {
        guard let bucket = bucket(for: payload.count) else { throw PaddingError(reason: "payload too large") }
        return pad(payload, to: bucket)
    }

    static func pad(_ payload: Bytes, to size: Int) -> Bytes {
        payload + [0x80] + Bytes(repeating: 0, count: size - payload.count - 1)
    }

    public static func unpad(_ padded: Bytes) throws -> Bytes {
        guard ProtocolConstants.paddingBuckets.contains(padded.count) else { throw PaddingError(reason: "not a bucket size") }
        return try strip(padded)
    }

    static func strip(_ padded: Bytes) throws -> Bytes {
        guard let last = padded.lastIndex(where: { $0 != 0 }), padded[last] == 0x80 else { throw PaddingError(reason: "bad padding") }
        return Bytes(padded[..<last])
    }
}
