import Foundation

public struct Drive: Decodable, Hashable, Identifiable, Sendable {
    public let id: String
    public let label: String
    public let type: String
    public let letter: String?
    public let size: Int64?
    public let freeSpace: Int64?

    public init(id: String, label: String, type: String, letter: String? = nil, size: Int64? = nil, freeSpace: Int64? = nil) {
        self.id = id
        self.label = label
        self.type = type
        self.letter = letter
        self.size = size
        self.freeSpace = freeSpace
    }

    public static let internalStorage = Drive(id: FolderRef.internalDrive, label: "Internal Storage", type: "internal")

    public var isInternal: Bool { id == FolderRef.internalDrive }

    /// With its letter where it has one: two drives can share a label.
    public var title: String {
        guard let letter, !label.contains(letter) else { return label }
        return "\(label) (\(letter))"
    }
}

public struct StorageUsage: Decodable, Hashable, Sendable {
    public let used: Int64
    public let total: Int64

    public init(used: Int64, total: Int64) {
        self.used = used
        self.total = total
    }

    public var free: Int64 { max(0, total - used) }
    public var fraction: Double { total > 0 ? min(1, max(0, Double(used) / Double(total))) : 0 }
}

public enum ItemType: String, TolerantEnum {
    case file, folder
    public static let fallback = ItemType.file
}

struct ListedEntry: Decodable {
    let name: String
    let type: ItemType
    let mtime: Date?
    let size: Int64?
}

/// One file or folder together with where it is, so an action never depends on which screen the
/// item was shown on.
public struct RemoteItem: Hashable, Codable, Identifiable, Sendable {
    public let name: String
    public let type: ItemType
    public let folder: FolderRef
    public let size: Int64?
    public let modified: Date?

    public init(name: String, type: ItemType, folder: FolderRef, size: Int64? = nil, modified: Date? = nil) {
        self.name = name
        self.type = type
        self.folder = folder
        self.size = size
        self.modified = modified
    }

    public var id: String { "\(folder.drive)\u{0}\(path)" }
    public var path: String { RemotePath.join(folder.path, name) }
    public var drive: String { folder.drive }
    public var isFolder: Bool { type == .folder }
    public var kind: FileKind { isFolder ? .folder : FileKind.of(name) }
    public var asFolder: FolderRef { folder.appending(name) }

    /// Changes whenever the file's content may have: the key for anything cached from it.
    public var versionKey: String {
        "\(id)\u{0}\(size ?? -1)\u{0}\(modified.map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) } ?? -1)"
    }
}

public struct ItemInfo: Decodable, Hashable, Sendable {
    public let name: String
    public let type: ItemType
    public let created: Date?
    public let modified: Date?
    public let size: Int64
    public let count: Int
}

public struct SelectionInfo: Decodable, Hashable, Sendable {
    public let files: Int
    public let folders: Int
    public let size: Int64
    public let count: Int
    public let modified: Date?
}

public struct NameConflicts: Decodable, Sendable {
    public struct Conflict: Decodable, Hashable, Identifiable, Sendable {
        public let name: String
        public let type: ItemType
        public var id: String { name }

        public init(name: String, type: ItemType) {
            self.name = name
            self.type = type
        }
    }

    public let conflicts: [Conflict]
    public let existingNames: [String]

    public init(conflicts: [Conflict] = [], existingNames: [String] = []) {
        self.conflicts = conflicts
        self.existingNames = existingNames
    }
}

public enum SortKey: String, CaseIterable, Codable, Sendable {
    case name, modified, size, kind
}

public struct ItemSort: Hashable, Codable, Sendable {
    public var key: SortKey
    public var ascending: Bool

    public init(key: SortKey = .name, ascending: Bool = true) {
        self.key = key
        self.ascending = ascending
    }

    /// Folders first, then the chosen key; ties always fall back to the name, so the order is
    /// stable between refreshes.
    public func sorted(_ items: [RemoteItem]) -> [RemoteItem] {
        items.sorted { a, b in
            if a.isFolder != b.isFolder { return a.isFolder }
            let result = compare(a, b)
            if result == .orderedSame { return Self.byName(a, b) == .orderedAscending }
            return ascending ? result == .orderedAscending : result == .orderedDescending
        }
    }

    private func compare(_ a: RemoteItem, _ b: RemoteItem) -> ComparisonResult {
        switch key {
        case .name: return Self.byName(a, b)
        case .modified: return Self.order(a.modified ?? .distantPast, b.modified ?? .distantPast)
        case .size: return Self.order(a.size ?? -1, b.size ?? -1)
        case .kind: return Self.order(FileKind.fileExtension(a.name), FileKind.fileExtension(b.name))
        }
    }

    private static func byName(_ a: RemoteItem, _ b: RemoteItem) -> ComparisonResult {
        let result = a.name.compare(b.name, options: [.caseInsensitive, .numeric])
        return result == .orderedSame ? order(a.id, b.id) : result
    }

    private static func order<T: Comparable>(_ a: T, _ b: T) -> ComparisonResult {
        a < b ? .orderedAscending : (a > b ? .orderedDescending : .orderedSame)
    }
}
