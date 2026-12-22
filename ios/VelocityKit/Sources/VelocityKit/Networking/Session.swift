import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// A signed-in session: everything needed to act as the account until the server ends it. The
/// cookie value is a credential and belongs in the Keychain.
public struct Session: Codable, Hashable, Sendable {
    public static let cookieName = "velocity.sid"

    public let server: ServerAddress
    public let username: String
    public let accountID: String
    public var cookie: String

    public init(server: ServerAddress, username: String, accountID: String, cookie: String) {
        self.server = server
        self.username = username
        self.accountID = accountID
        self.cookie = cookie
    }

    /// Separates one account's local files and queues from another's.
    public var storageKey: String {
        let host = server.displayName.map { $0.isLetter || $0.isNumber || $0 == "." || $0 == "-" ? $0 : "_" }
        return String(host) + "-" + accountID.filter { $0.isLetter || $0.isNumber || $0 == "-" }
    }
}

extension Session: CustomStringConvertible, CustomDebugStringConvertible {
    // Never the cookie, wherever a session might end up being printed.
    public var description: String { "Session(\(username) @ \(server.displayName))" }
    public var debugDescription: String { description }
}

enum SessionCookie {
    /// The session cookie in a response, or nil when it sets none. A proxy may add cookies of its
    /// own, which arrive joined into the same header.
    static func value(in response: HTTPURLResponse) -> String? {
        guard let header = response.value(forHTTPHeaderField: "Set-Cookie") else { return nil }
        return value(inHeader: header)
    }

    static func value(inHeader header: String) -> String? {
        for part in header.components(separatedBy: CharacterSet(charactersIn: ",;")) {
            let trimmed = part.trimmingCharacters(in: .whitespaces)
            let prefix = Session.cookieName + "="
            if trimmed.hasPrefix(prefix) {
                let value = String(trimmed.dropFirst(prefix.count))
                return value.isEmpty ? nil : value
            }
        }
        return nil
    }
}

public protocol SessionStore: Sendable {
    func load() throws -> Session?
    func save(_ session: Session) throws
    func clear() throws
}

public final class InMemorySessionStore: SessionStore, @unchecked Sendable {
    private let lock = NSLock()
    private var session: Session?

    public init(_ session: Session? = nil) { self.session = session }
    public func load() -> Session? { lock.withLock { session } }
    public func save(_ session: Session) { lock.withLock { self.session = session } }
    public func clear() { lock.withLock { session = nil } }
}
