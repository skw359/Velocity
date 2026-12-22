import Foundation

/// One file on its way to the server. Kept on disk, so it survives the app being closed: the
/// server remembers how much it has, and this remembers the rest.
public struct UploadRecord: Codable, Hashable, Identifiable, Sendable {
    public enum State: String, Codable, Sendable {
        case waiting, uploading, paused, failed, done
        public var isUnfinished: Bool { self != .done }
    }

    public let id: UUID
    /// Where the file goes below `folder`.
    public let relativePath: String
    public let folder: FolderRef
    public let size: Int64
    /// Moves a file already there to the trash once this one is complete.
    public let replaces: Bool
    /// Name of the staged copy in the upload folder.
    public let stagedName: String
    /// The server's record of this upload, made when it starts.
    public var operationID: String?
    public var state: State
    public var sent: Int64
    public var message: String?
    public var finishedAt: Date?

    public init(id: UUID = UUID(), relativePath: String, folder: FolderRef, size: Int64, replaces: Bool = false,
                stagedName: String, operationID: String? = nil, state: State = .waiting, sent: Int64 = 0) {
        self.id = id
        self.relativePath = relativePath
        self.folder = folder
        self.size = size
        self.replaces = replaces
        self.stagedName = stagedName
        self.operationID = operationID
        self.state = state
        self.sent = sent
    }

    public var name: String { RemotePath.name(relativePath) }
    public var fraction: Double { size > 0 ? min(1, Double(sent) / Double(size)) : (state == .done ? 1 : 0) }

    var request: OperationRequest {
        OperationRequest(type: .upload, destination: folder, items: [
            OperationRequest.Item(name: name, folder: folder, conflict: replaces ? .replace : nil, relPath: relativePath, size: size),
        ])
    }
}

extension VelocityClient {
    /// The server's record for this upload: the one it already has, or a new one if it was never
    /// started, was cancelled elsewhere, or is long forgotten.
    public func uploadTarget(for record: UploadRecord) async throws -> UploadTarget {
        var id = record.operationID
        var isComplete = false
        if let known = id {
            do {
                let status = try await operation(known).status
                if status == .canceled || status == .failed { id = nil }
                isComplete = status == .completed
            } catch VelocityError.notFound {
                id = nil
            }
        }
        let operationID: String
        if let id { operationID = id } else { operationID = try await start(record.request).id }
        return UploadTarget(operationID: operationID, relativePath: record.relativePath, folder: record.folder, size: record.size,
                            isComplete: isComplete)
    }
}

/// Where files wait to be uploaded. In the app group's container, because the Share extension
/// puts files here for the app to finish.
public struct UploadFolder: Sendable {
    public let root: URL
    private var inbox: URL { root.appendingPathComponent("inbox", isDirectory: true) }
    public var chunks: URL { root.appendingPathComponent("chunks", isDirectory: true) }
    private var queue: JSONFileStore<[UploadRecord]> { JSONFileStore(url: root.appendingPathComponent("queue.json")) }

    public init(root: URL) throws {
        self.root = root
        try FileManager.default.createDirectory(at: root.appendingPathComponent("inbox"), withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: root.appendingPathComponent("chunks"), withIntermediateDirectories: true)
    }

    public func url(for record: UploadRecord) -> URL { root.appendingPathComponent(record.stagedName) }

    /// Copies a file in. On the same volume APFS shares the blocks, so this is quick and takes no
    /// extra space.
    public func stage(_ file: URL, relativePath: String) throws -> UploadSource {
        let staged = root.appendingPathComponent("file-\(UUID().uuidString)")
        try FileManager.default.copyItem(at: file, to: staged)
        let size = (try FileManager.default.attributesOfItem(atPath: staged.path)[.size] as? NSNumber)?.int64Value ?? 0
        return UploadSource(file: staged, relativePath: relativePath.precomposedStringWithCanonicalMapping, size: size)
    }

    /// A chosen file, or everything in a chosen folder under the folder's own name.
    public func stageTree(_ url: URL) throws -> [UploadSource] {
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory) else { throw CocoaError(.fileNoSuchFile) }
        let name = url.lastPathComponent
        guard isDirectory.boolValue else { return [try stage(url, relativePath: name)] }
        var sources: [UploadSource] = []
        for child in try FileManager.default.contentsOfDirectory(at: url, includingPropertiesForKeys: nil, options: .skipsHiddenFiles) {
            sources += try stageTree(child).map { source in
                var source = source
                source.relativePath = "\(name)/\(source.relativePath)"
                return source
            }
        }
        return sources
    }

    public func discard(_ sources: [UploadSource]) {
        for source in sources { try? FileManager.default.removeItem(at: source.file) }
    }

    public func discardFile(of record: UploadRecord) {
        try? FileManager.default.removeItem(at: url(for: record))
    }

    public func load() -> [UploadRecord] {
        (queue.load() ?? []).map { record in
            var record = record
            if record.state == .uploading { record.state = .waiting }
            return record
        }
    }

    public func save(_ records: [UploadRecord]) throws { try queue.save(records) }

    /// Called by the Share extension; only the app ever writes the queue itself.
    public func handOver(_ records: [UploadRecord]) throws {
        try JSONFileStore(url: inbox.appendingPathComponent("\(UUID().uuidString).json")).save(records)
    }

    public func takeInbox() -> [UploadRecord] {
        let files = (try? FileManager.default.contentsOfDirectory(at: inbox, includingPropertiesForKeys: nil)) ?? []
        return files.sorted { $0.path < $1.path }.flatMap { file in
            defer { try? FileManager.default.removeItem(at: file) }
            return JSONFileStore<[UploadRecord]>(url: file).load() ?? []
        }
    }

    /// Copies nothing refers to any more. A recent one may still belong to a batch being put together.
    public func removeStrays(keeping records: [UploadRecord], olderThan age: TimeInterval = 24 * 60 * 60) {
        let known = Set(records.map(\.stagedName))
        let cutoff = Date().addingTimeInterval(-age)
        for name in (try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? [] where name.hasPrefix("file-") && !known.contains(name) {
            let url = root.appendingPathComponent(name)
            let created = (try? FileManager.default.attributesOfItem(atPath: url.path)[.modificationDate]) as? Date
            if (created ?? .distantPast) < cutoff { try? FileManager.default.removeItem(at: url) }
        }
    }

    // MARK: Chunk files

    /// A background session only uploads whole files, so each chunk becomes one.
    public func writeChunk(_ index: Int, of record: UploadRecord) throws -> URL {
        let handle = try FileHandle(forReadingFrom: url(for: record))
        defer { try? handle.close() }
        try handle.seek(toOffset: UInt64(ChunkPlan.offset(of: index)))
        let length = Int(ChunkPlan.length(of: index, size: record.size))
        let data = length > 0 ? try handle.read(upToCount: length) ?? Data() : Data()
        guard data.count == length else { throw CocoaError(.fileReadCorruptFile) }
        let url = chunkURL(index, of: record.id)
        try data.write(to: url)
        return url
    }

    public func chunkURL(_ index: Int, of id: UUID) -> URL {
        chunks.appendingPathComponent("\(id.uuidString)-\(index)")
    }

    public func removeChunks() {
        for file in (try? FileManager.default.contentsOfDirectory(at: chunks, includingPropertiesForKeys: nil)) ?? [] {
            try? FileManager.default.removeItem(at: file)
        }
    }
}

/// Which chunks to hand to a background session: a limited run of them, in order, because the
/// server takes each file's chunks one after the other.
public enum BackgroundPlan {
    public struct Step: Hashable, Codable, Sendable {
        public let record: UUID
        public let index: Int

        public init(record: UUID, index: Int) {
            self.record = record
            self.index = index
        }
    }

    public static func steps(for records: [(record: UploadRecord, offset: Int64)], limit: Int) -> [Step] {
        var steps: [Step] = []
        for (record, offset) in records {
            let first = ChunkPlan.index(forOffset: offset, size: record.size)
            for index in first..<ChunkPlan.count(size: record.size) {
                guard steps.count < limit else { return steps }
                steps.append(Step(record: record.id, index: index))
            }
        }
        return steps
    }
}
