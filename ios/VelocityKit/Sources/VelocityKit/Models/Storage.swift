import Foundation

public struct TrashItem: Decodable, Identifiable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let originalPath: String
    public let drive: String
    public let driveName: String?
    public let itemType: ItemType
    public let size: Int64?
    public let reason: String?
    public let deletedAt: Date
    public let expiresAt: Date?
    /// False while the item's drive isn't connected.
    public let available: Bool

    public var wasReplaced: Bool { reason == "replaced" }
}

public struct TrashList: Decodable, Sendable {
    public let items: [TrashItem]
    public let retentionDays: Int
}

public struct RestoredItem: Decodable, Sendable {
    public let name: String
    public let path: String
    public let drive: String
}

/// One line of the `/disk-usage` stream.
public enum DiskUsageEvent: Decodable, Sendable, Equatable {
    public struct Entry: Decodable, Sendable, Equatable {
        public let name: String
        public let type: ItemType
        public let size: Int64?
    }

    public struct Totals: Decodable, Sendable, Equatable {
        public struct Disk: Decodable, Sendable, Equatable {
            public let used: Int64
            public let total: Int64
        }
        public let hiddenSize: Int64
        public let trashSize: Int64
        public let disk: Disk?
    }

    case entries([Entry])
    case size(name: String, bytes: Int64)
    case done(Totals)
    case unknown

    private enum CodingKeys: String, CodingKey { case type, entries, name, size }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(String.self, forKey: .type) {
        case "entries": self = .entries(try container.decode([Entry].self, forKey: .entries))
        case "size":
            self = .size(name: try container.decode(String.self, forKey: .name),
                         bytes: try container.decode(Int64.self, forKey: .size))
        case "done": self = .done(try Totals(from: decoder))
        default: self = .unknown
        }
    }
}

public struct DuplicateScan: Decodable, Identifiable, Hashable, Sendable {
    public enum Status: String, TolerantEnum {
        case queued, running, done, failed, canceled
        public static let fallback = Status.failed
        public var isActive: Bool { self == .queued || self == .running }
    }

    public struct File: Decodable, Identifiable, Hashable, Sendable {
        public let id: Int
        public let name: String
        public let path: String
        public let mtime: Date?
        public let removing: Bool
    }

    public struct Group: Decodable, Identifiable, Hashable, Sendable {
        public let id: Int
        public let size: Int64
        public let copies: Int
        public let files: [File]
    }

    public struct Result: Decodable, Hashable, Sendable {
        public let totalGroups: Int
        public let totalWasted: Int64
        public let filesScanned: Int
        public let groups: [Group]
    }

    public struct Progress: Decodable, Hashable, Sendable {
        public let phase: String
        public let files: Int
        public let bytesDone: Int64
        public let bytesTotal: Int64
    }

    public let id: String
    public let drive: String
    public let driveName: String?
    public let status: Status
    public let progress: Progress?
    public let error: String?
    public let finishedAt: Date?
    public let result: Result?
}

public struct DuplicateCleanup: Decodable, Sendable {
    public let operation: ServerOperation
    public let skipped: Int
}

public struct QuickAccess: Decodable, Hashable, Sendable {
    public struct Pin: Decodable, Hashable, Identifiable, Sendable {
        public let drive: String
        public let path: String
        public let name: String
        public let missing: Bool

        public var folder: FolderRef { FolderRef(drive: drive, path: path) }
        public var id: FolderRef { folder }
    }

    public struct Recent: Decodable, Hashable, Identifiable, Sendable {
        public let drive: String
        public let dir: String
        public let name: String
        public let openedAt: Date
        public let size: Int64?
        public let mtime: Date?

        public var item: RemoteItem {
            RemoteItem(name: name, type: .file, folder: FolderRef(drive: drive, path: dir), size: size, modified: mtime)
        }
        public var id: String { item.id }
    }

    public let pinned: [Pin]
    public let recent: [Recent]
    public let maxPins: Int?
}

public struct BandwidthTotals: Decodable, Sendable {
    public let uploaded: Int64
    public let downloaded: Int64
}

public struct CPUUsage: Decodable, Sendable {
    public let utilization: Double
}
