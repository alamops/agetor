#if canImport(Security)
import AgetorCrypto
import Foundation
import Security

public struct KeychainError: Error, Equatable {
    public let status: OSStatus
}

/// The phone's keychain. Nothing in it leaves this phone: no item is backed up, moved to another phone or synced.
///
/// Every item names its access group. Without one, a new item would go into the first group of the entitlements, and a mistake there
/// would hand the notification extension the link secret.
public struct Keychain: SecretStore {
    private static let service = "dev.agetor.companion"
    private let privateGroup: String
    private let pushGroup: String

    public init(privateGroup: String, pushGroup: String) {
        self.privateGroup = privateGroup
        self.pushGroup = pushGroup
    }

    public func read(_ secret: Secret, of mac: String) throws -> Bytes? {
        var query = item(secret, mac)
        query[kSecReturnData] = true
        var found: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &found)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = found as? Data else { throw KeychainError(status: status) }
        return Bytes(data)
    }

    public func write(_ value: Bytes, as secret: Secret, of mac: String) throws {
        try delete(secret, of: mac)
        var attributes = item(secret, mac)
        attributes[kSecValueData] = Data(value)
        // A notification has to be read while the phone is locked, so the push key opens after the first unlock since the phone started.
        attributes[kSecAttrAccessible] =
            secret == .push ? kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly : kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        let status = SecItemAdd(attributes as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    public func delete(_ secret: Secret, of mac: String) throws { try delete(item(secret, mac)) }

    public func deleteEverything() throws {
        for group in [privateGroup, pushGroup] {
            try delete([
                kSecClass: kSecClassGenericPassword, kSecAttrService: Self.service, kSecAttrAccessGroup: group,
                kSecUseDataProtectionKeychain: true,
            ])
        }
    }

    /// The push key of every paired Mac, by the Mac's id. All that the notification extension asks for.
    public static func pushKeys(group: String) throws -> [String: Bytes] {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccessGroup: group, kSecUseDataProtectionKeychain: true,
            kSecMatchLimit: kSecMatchLimitAll, kSecReturnAttributes: true, kSecReturnData: true,
        ]
        var found: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &found)
        if status == errSecItemNotFound { return [:] }
        guard status == errSecSuccess, let items = found as? [[CFString: Any]] else { throw KeychainError(status: status) }
        var keys: [String: Bytes] = [:]
        for item in items {
            guard let account = item[kSecAttrAccount] as? String, let data = item[kSecValueData] as? Data else { continue }
            let parts = account.split(separator: "/")
            if parts.count == 2, parts[1] == Secret.push.rawValue { keys[String(parts[0])] = Bytes(data) }
        }
        return keys
    }

    private func item(_ secret: Secret, _ mac: String) -> [CFString: Any] {
        [
            kSecClass: kSecClassGenericPassword, kSecAttrService: Self.service, kSecAttrAccount: "\(mac)/\(secret.rawValue)",
            kSecAttrAccessGroup: secret == .push ? pushGroup : privateGroup, kSecUseDataProtectionKeychain: true,
        ]
    }

    private func delete(_ query: [CFString: Any]) throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainError(status: status) }
    }
}
#endif
