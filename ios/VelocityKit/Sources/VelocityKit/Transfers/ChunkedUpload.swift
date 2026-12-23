import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// The server's chunk arithmetic (server/files/chunked-upload.js). It refuses a chunk that
/// disagrees with these numbers by a single byte.
public enum ChunkPlan {
    public static let chunkSize: Int64 = 10 * 1024 * 1024

    public static func count(size: Int64) -> Int {
        max(1, Int((size + chunkSize - 1) / chunkSize))
    }

    public static func offset(of index: Int) -> Int64 { Int64(index) * chunkSize }

    public static func length(of index: Int, size: Int64) -> Int64 {
        min(chunkSize, max(0, size - offset(of: index)))
    }

    /// The chunk to send next when the server holds `offset` bytes. A complete file still needs
    /// its last chunk again: that is what makes the server file it under its real name.
    public static func index(forOffset offset: Int64, size: Int64) -> Int {
        min(Int(max(0, offset) / chunkSize), count(size: size) - 1)
    }
}

/// What the server must be told with every chunk of one file.
public struct UploadTarget: Codable, Hashable, Sendable {
    public let operationID: String
    public let relativePath: String
    public let folder: FolderRef
    public let size: Int64
    /// The server already has all of it: iOS finished it while the app wasn't running.
    public let isComplete: Bool

    public init(operationID: String, relativePath: String, folder: FolderRef, size: Int64, isComplete: Bool = false) {
        self.isComplete = isComplete
        self.operationID = operationID
        self.relativePath = relativePath
        self.folder = folder
        self.size = size
    }

    public var fileName: String { RemotePath.name(relativePath) }
}

/// What a chunk's response means for the rest of the file. The foreground uploader and the
/// background session both act on this, so they can't disagree.
public enum ChunkOutcome: Equatable, Sendable {
    case accepted
    /// The server is missing earlier bytes; continue from this chunk.
    case rewind(to: Int)
    case retry(VelocityError)
    case failed(VelocityError)

    public static func of(status: Int, headers: [String: String] = [:], body: Data, index: Int, target: UploadTarget) -> ChunkOutcome {
        if status == 200 { return .accepted }
        let error = VelocityError.from(status: status, headers: headers, body: body)
        if case .uploadOutOfOrder(let offset) = error {
            return .rewind(to: min(index, ChunkPlan.index(forOffset: offset, size: target.size)))
        }
        return error.isTransient ? .retry(error) : .failed(error)
    }
}

extension VelocityClient {
    public func chunkRequest(_ target: UploadTarget, index: Int) -> URLRequest {
        var request = request("POST", "/api/upload-chunk", timeout: 120)
        let headers: KeyValuePairs = [
            "Content-Type": "application/octet-stream",
            "x-file-name": RemotePath.percentEncode(target.fileName),
            "x-relative-path": RemotePath.percentEncode(target.relativePath),
            "x-current-path": RemotePath.percentEncode(target.folder.path),
            "x-drive-id": RemotePath.percentEncode(target.folder.drive),
            "x-chunk-index": String(index),
            "x-total-chunks": String(ChunkPlan.count(size: target.size)),
            "x-total-file-size": String(target.size),
            "x-op-id": target.operationID,
        ]
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        return request
    }

    /// How much of the file the server already has, by its own record of this upload.
    public func uploadOffset(_ target: UploadTarget) async throws -> Int64 {
        struct Reply: Decodable { let offset: Int64 }
        return try await fetch(as: Reply.self, "GET", "/api/upload-offset",
                               query: ["opId": target.operationID, "file": target.relativePath]).offset
    }

    func sendChunk(_ target: UploadTarget, index: Int, data: Data, onSent: ProgressHandler?) async throws -> ChunkOutcome {
        let receiver = DataReceiver()
        let response = try await transport.send(chunkRequest(target, index: index), body: data, onSent: onSent, receiver: receiver)
        return .of(status: response.statusCode, headers: ["location": response.value(forHTTPHeaderField: "Location") ?? ""],
                   body: receiver.data, index: index, target: target)
    }
}

/// Sends one file from wherever the server's copy ends, reading a chunk at a time. Cancelling
/// the surrounding task pauses it; calling `upload` again resumes.
public struct ChunkedUploader: Sendable {
    let client: VelocityClient
    let attempts: Int
    let retryDelay: @Sendable (Int) -> Duration
    static let maxRewinds = 5
    static let heartbeatInterval: Duration = .seconds(20)

    public init(client: VelocityClient, attempts: Int = 4,
                retryDelay: @escaping @Sendable (Int) -> Duration = { .seconds(1 << min($0, 4)) }) {
        self.client = client
        self.attempts = attempts
        self.retryDelay = retryDelay
    }

    public func upload(_ file: URL, to target: UploadTarget, progress: @escaping ProgressHandler) async throws {
        if target.isComplete { progress(target.size); return }
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        // The size was promised when the upload was created; a file that changed since can't keep it.
        guard try Int64(handle.seekToEnd()) == target.size else {
            throw VelocityError.operationFailed(message: "“\(target.fileName)” changed while it was waiting to upload. Add it again.")
        }

        // The server gives up on an upload it hasn't heard from for a minute, which one chunk can
        // take on a slow connection.
        let heartbeat = Task {
            while !Task.isCancelled {
                try await Task.sleep(for: Self.heartbeatInterval)
                try? await client.heartbeat(operation: target.operationID)
            }
        }
        defer { heartbeat.cancel() }

        let total = ChunkPlan.count(size: target.size)
        var index = ChunkPlan.index(forOffset: try await retrying { try await client.uploadOffset(target) }, size: target.size)
        var rewinds = 0
        var failures = 0
        while index < total {
            try Task.checkCancellation()
            let start = ChunkPlan.offset(of: index)
            let length = ChunkPlan.length(of: index, size: target.size)
            progress(start)
            try handle.seek(toOffset: UInt64(start))
            let data = length > 0 ? try handle.read(upToCount: Int(length)) ?? Data() : Data()
            guard Int64(data.count) == length else {
                throw VelocityError.operationFailed(message: "“\(target.fileName)” can no longer be read.")
            }

            let outcome: ChunkOutcome
            do {
                outcome = try await client.sendChunk(target, index: index, data: data) { progress(start + min($0, length)) }
            } catch let error as VelocityError where error.isTransient {
                outcome = .retry(error)
            }
            switch outcome {
            case .accepted:
                progress(start + length)
                failures = 0
                index += 1
            case .rewind(let earlier):
                rewinds += 1
                guard rewinds <= Self.maxRewinds else {
                    throw VelocityError.operationFailed(message: "The server keeps losing part of this file.")
                }
                index = earlier
            case .retry(let error):
                failures += 1
                guard failures < attempts else { throw error }
                try await Task.sleep(for: retryDelay(failures - 1))
                // The chunk may have arrived even though its answer didn't.
                if let offset = try? await client.uploadOffset(target) {
                    index = ChunkPlan.index(forOffset: offset, size: target.size)
                }
            case .failed(let error):
                throw error
            }
        }
    }

    private func retrying<T: Sendable>(_ body: () async throws -> T) async throws -> T {
        for attempt in 0..<(attempts - 1) {
            do { return try await body() } catch let error as VelocityError where error.isTransient {
                try await Task.sleep(for: retryDelay(attempt))
            }
        }
        return try await body()
    }
}
