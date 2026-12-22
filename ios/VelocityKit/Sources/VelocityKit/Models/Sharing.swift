import Foundation

public struct Share: Decodable, Identifiable, Hashable, Sendable {
    public enum Kind: String, TolerantEnum {
        case file, folder, selection, request
        public static let fallback = Kind.file
    }

    public enum Access: String, TolerantEnum {
        case `public`, restricted
        public static let fallback = Access.restricted
    }

    public struct Received: Decodable, Hashable, Sendable {
        public let files: Int
        public let bytes: Int64
        public let lastAt: Date?
    }

    public let token: String
    public let name: String
    public let type: Kind
    public let access: Access
    public let createdAt: Date?
    public let expiresAt: Date?
    public let expired: Bool?
    public let hasPassword: Bool?
    public let url: String
    public let message: String?
    public let received: Received?

    // Only in the list of every link.
    public let drive: String?
    public let driveName: String?
    public let path: String?
    public let itemNames: [String]?
    public let available: Bool?
    public let unavailableReason: String?

    public var id: String { token }
    public var isRequest: Bool { type == .request }
    public var isExpired: Bool { expired ?? false }

    /// Whether someone without an account can open the link right now.
    public var isOpenToOthers: Bool { access == .public && !isExpired && available != false }

    public func link(on server: ServerAddress) -> URL {
        server.url("/share/" + RemotePath.percentEncode(token))
    }
}

/// Only the fields that were changed are sent.
public struct ShareChanges: Encodable, Equatable, Sendable {
    public enum Change<Value: Equatable & Sendable>: Equatable, Sendable {
        case set(Value)
        case remove
    }

    public var access: Share.Access?
    public var expiresAt: Change<Date>?
    public var password: Change<String>?
    public var message: Change<String>?

    public init(access: Share.Access? = nil, expiresAt: Change<Date>? = nil,
                password: Change<String>? = nil, message: Change<String>? = nil) {
        self.access = access
        self.expiresAt = expiresAt
        self.password = password
        self.message = message
    }

    public var isEmpty: Bool { self == ShareChanges() }

    private enum CodingKeys: String, CodingKey { case access, expiresAt, password, message }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(access?.rawValue, forKey: .access)
        try Self.encode(expiresAt, .expiresAt, &container)
        try Self.encode(password, .password, &container)
        try Self.encode(message, .message, &container)
    }

    private static func encode<Value: Encodable>(_ change: Change<Value>?, _ key: CodingKeys,
                                                 _ container: inout KeyedEncodingContainer<CodingKeys>) throws {
        switch change {
        case .set(let value): try container.encode(value, forKey: key)
        case .remove: try container.encodeNil(forKey: key)
        case nil: break
        }
    }
}
