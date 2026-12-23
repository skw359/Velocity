import Foundation

public struct OfflineEntry: Codable, Hashable, Identifiable, Sendable {
    /// The server's file as it was when this copy was made.
    public let item: RemoteItem
    public let savedAt: Date
    public let size: Int64
    let fileName: String

    public var id: String { item.id }
}

public enum OfflineState: Equatable, Sendable {
    case notSaved
    case saved
    /// The server's file has changed since the copy was made.
    case outdated
}

/// Files kept on the device, with a record of which version of the server's file each one is.
/// Removing a copy never touches the server.
public final class OfflineLibrary: @unchecked Sendable {
    private let root: URL
    private let lock = NSLock()
    private var entries: [String: OfflineEntry]

    private var indexURL: URL { root.appendingPathComponent("index.json") }

    public init(root: URL) throws {
        self.root = root
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let index = root.appendingPathComponent("index.json")
        let stored = (try? Data(contentsOf: index)).flatMap { try? JSONDecoder().decode([OfflineEntry].self, from: $0) } ?? []
        entries = Dictionary(stored.filter {
            FileManager.default.fileExists(atPath: root.appendingPathComponent($0.fileName).path)
        }.map { ($0.id, $0) }, uniquingKeysWith: { $1 })
        removeStrays()
    }

    public func all() -> [OfflineEntry] {
        lock.withLock { Array(entries.values) }.sorted { $0.item.name.localizedCaseInsensitiveCompare($1.item.name) == .orderedAscending }
    }

    public var totalSize: Int64 { lock.withLock { entries.values.reduce(0) { $0 + $1.size } } }

    public func entry(for item: RemoteItem) -> OfflineEntry? { lock.withLock { entries[item.id] } }

    public func url(for entry: OfflineEntry) -> URL { root.appendingPathComponent(entry.fileName) }

    /// For links that show a copy under its real name; emptied whenever the library is opened.
    public var linksFolder: URL { root.appendingPathComponent("links", isDirectory: true) }

    /// Search results come without a size, so only what is known about `item` is compared.
    public func state(of item: RemoteItem) -> OfflineState {
        guard let entry = entry(for: item) else { return .notSaved }
        if let size = item.size, size != entry.size { return .outdated }
        if let now = item.modified, let then = entry.item.modified, abs(now.timeIntervalSince(then)) > 0.5 { return .outdated }
        return .saved
    }

    /// Takes over a finished download, replacing an earlier copy.
    @discardableResult
    public func add(_ item: RemoteItem, from file: URL) throws -> OfflineEntry {
        let size = (try FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.int64Value ?? 0
        let suffix = FileKind.fileExtension(item.name)
        // The extension is kept because Quick Look and other apps go by it.
        let name = UUID().uuidString + (suffix.isEmpty ? "" : ".\(suffix)")
        try FileManager.default.moveItem(at: file, to: root.appendingPathComponent(name))
        let entry = OfflineEntry(item: item, savedAt: Date(), size: size, fileName: name)
        return try lock.withLock {
            let previous = entries.updateValue(entry, forKey: item.id)
            try save()
            if let previous { deleteFile(of: previous) }
            return entry
        }
    }

    public func remove(_ item: RemoteItem) throws {
        try lock.withLock {
            guard let entry = entries.removeValue(forKey: item.id) else { return }
            deleteFile(of: entry)
            try save()
        }
    }

    /// The link too: the space is only freed once neither is left.
    private func deleteFile(of entry: OfflineEntry) {
        let stored = url(for: entry)
        try? FileManager.default.removeItem(at: linksFolder.appendingPathComponent(stored.deletingPathExtension().lastPathComponent))
        try? FileManager.default.removeItem(at: stored)
    }

    public func removeAll() throws {
        try lock.withLock {
            for entry in entries.values { deleteFile(of: entry) }
            entries = [:]
            try save()
        }
    }

    private func save() throws {
        try JSONEncoder().encode(Array(entries.values)).write(to: indexURL, options: .atomic)
    }

    /// Files a crash left behind between the move and the index being written.
    private func removeStrays() {
        let known = Set(entries.values.map(\.fileName) + ["index.json"])
        for name in (try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? [] where !known.contains(name) {
            try? FileManager.default.removeItem(at: root.appendingPathComponent(name))
        }
    }
}
