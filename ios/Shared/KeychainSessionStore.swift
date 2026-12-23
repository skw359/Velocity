import Foundation
import Security
import VelocityKit

/// Keeps the session cookie in the Keychain, on this device only. It has to be readable while the
/// phone is locked for background transfers to continue, hence "after first unlock".
struct KeychainSessionStore: SessionStore {
    struct Failure: LocalizedError {
        let status: OSStatus
        var errorDescription: String? {
            "The Keychain couldn’t be used (\(SecCopyErrorMessageString(status, nil) as String? ?? String(status)))."
        }
    }

    private var query: [CFString: Any] {
        var query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: "velocity.session",
            kSecAttrAccount: "current",
            kSecUseDataProtectionKeychain: true,
        ]
        if AppGroup.isAvailable { query[kSecAttrAccessGroup] = AppGroup.identifier }
        return query
    }

    func load() throws -> Session? {
        var query = query
        query[kSecReturnData] = true
        query[kSecMatchLimit] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw Failure(status: status) }
        return try? JSONDecoder().decode(Session.self, from: data)
    }

    func save(_ session: Session) throws {
        let data = try JSONEncoder().encode(session)
        let values: [CFString: Any] = [kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        var status = SecItemUpdate(query as CFDictionary, values as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(query.merging(values) { $1 } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw Failure(status: status) }
    }

    func clear() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure(status: status) }
    }
}
