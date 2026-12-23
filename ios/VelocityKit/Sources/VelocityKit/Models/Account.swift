import Foundation

public struct Account: Codable, Hashable, Identifiable, Sendable {
    public enum Role: String, TolerantEnum {
        case owner, user
        public static let fallback = Role.user
    }

    public enum Status: String, TolerantEnum {
        case active, suspended
        public static let fallback = Status.suspended
    }

    public enum DriveAccess: String, TolerantEnum, CaseIterable {
        case none, ro, rw
        public static let fallback = DriveAccess.none
    }

    public let id: String
    public let username: String
    public let role: Role
    public let status: Status
    public let externalDrives: DriveAccess
    public let createdAt: Date?
    public let lastLoginAt: Date?
    public let avatarAt: String?

    public init(id: String, username: String, role: Role, status: Status = .active, externalDrives: DriveAccess,
                createdAt: Date? = nil, lastLoginAt: Date? = nil, avatarAt: String? = nil) {
        self.id = id
        self.username = username
        self.role = role
        self.status = status
        self.externalDrives = externalDrives
        self.createdAt = createdAt
        self.lastLoginAt = lastLoginAt
        self.avatarAt = avatarAt
    }

    public var isOwner: Bool { role == .owner }

    // The same rules as canReadDrive/canWriteDrive on the server, which still has the last word.
    public func canRead(drive: String) -> Bool {
        drive == FolderRef.internalDrive || externalDrives != .none
    }

    public func canWrite(drive: String) -> Bool {
        drive == FolderRef.internalDrive || externalDrives == .rw
    }
}

public struct ServerStatus: Decodable, Hashable, Sendable {
    public let hasUsers: Bool
    /// Missing on servers from before sign-up could be closed.
    public let signupOpen: Bool?

    public var canSignUp: Bool { !hasUsers || signupOpen == true }
}

public struct AppPassword: Decodable, Hashable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let createdAt: Date?
    public let lastUsedAt: Date?
}

public struct NewAppPassword: Decodable, Sendable {
    public let password: AppPassword
    public let secret: String
}

public struct AccountList: Decodable, Sendable {
    public let accounts: [Account]
    public let signupOpen: Bool?
}
