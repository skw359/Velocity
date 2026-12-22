import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing
@testable import VelocityKit

private let MB: Int64 = 1024 * 1024

@Suite struct ChunkPlanTests {
    @Test func matchesTheServersArithmetic() {
        #expect(ChunkPlan.count(size: 0) == 1)
        #expect(ChunkPlan.length(of: 0, size: 0) == 0)
        #expect(ChunkPlan.count(size: 10 * MB) == 1)
        #expect(ChunkPlan.count(size: 10 * MB + 1) == 2)
        #expect(ChunkPlan.length(of: 1, size: 10 * MB + 1) == 1)
        #expect(ChunkPlan.index(forOffset: 0, size: 25 * MB) == 0)
        #expect(ChunkPlan.index(forOffset: 10 * MB, size: 25 * MB) == 1)
        #expect(ChunkPlan.index(forOffset: 25 * MB, size: 25 * MB) == 2)
        #expect(ChunkPlan.index(forOffset: 20 * MB, size: 20 * MB) == 1)
    }

    @Test func outcomes() {
        let target = UploadTarget(operationID: "o", relativePath: "a", folder: FolderRef(), size: 40 * MB)
        func outcome(_ status: Int, _ body: String = "", index: Int = 3) -> ChunkOutcome {
            .of(status: status, body: Data(body.utf8), index: index, target: target)
        }
        #expect(outcome(200, "Chunk received.") == .accepted)
        #expect(outcome(409, #"{"error":"upload_out_of_order","offset":10485760}"#) == .rewind(to: 1))
        #expect(outcome(409, #"{"error":"upload_out_of_order","offset":999999999}"#, index: 1) == .rewind(to: 1))
        #expect(outcome(403, "Forbidden") == .failed(.sessionExpired))
        #expect(outcome(507, #"{"error":"insufficient_storage","message":"Insufficient storage space","detail":"Needs 5 GB."}"#)
            == .failed(.insufficientStorage(message: "Needs 5 GB.")))
        guard case .retry = outcome(502) else { Issue.record("a proxy hiccup should be retried"); return }
    }
}

/// Keeps what the server would: whole chunks in order, and the offset it reports.
private final class FakeUploadServer: @unchecked Sendable {
    private let lock = NSLock()
    private(set) var received = Data()
    private(set) var indexes: [Int] = []
    private var failures: [Int: [Reply?]]

    /// `failures[n]` are answers given to chunk `n` instead of accepting it; nil drops the connection.
    init(holding: Data = Data(), failures: [Int: [Reply?]] = [:]) {
        received = holding
        self.failures = failures
    }

    func forget(to size: Int) { lock.withLock { received = received.prefix(size) } }

    func answer(_ sent: MockTransport.Sent) throws -> Reply {
        try lock.withLock {
            if sent.path == "/api/upload-offset" { return .json(#"{"offset":\#(received.count)}"#) }
            guard sent.path == "/api/upload-chunk", let index = sent.header("x-chunk-index").flatMap(Int.init) else { return .json("{}") }
            indexes.append(index)
            if var queued = failures[index], !queued.isEmpty {
                let next = queued.removeFirst()
                failures[index] = queued
                guard let next else { throw VelocityError.unreachable(message: "lost") }
                return next
            }
            let start = index * Int(ChunkPlan.chunkSize)
            guard start <= received.count else {
                return .json(#"{"error":"upload_out_of_order","offset":\#(received.count)}"#, status: 409)
            }
            received = received.prefix(start) + (sent.body ?? Data())
            return .text("Chunk received.", status: 200)
        }
    }
}

@Suite struct ChunkedUploaderTests {
    private func run(_ server: FakeUploadServer, bytes: Int64, progress: Recorder<Int64> = Recorder()) async throws -> Data {
        let folder = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appendingPathComponent("big.bin")
        let content = Data((0..<Int(bytes)).map { UInt8(truncatingIfNeeded: $0 &* 31 >> 7) })
        try content.write(to: file)
        let transport = MockTransport { sent, _ in try server.answer(sent) }
        let uploader = ChunkedUploader(client: client(transport), retryDelay: { _ in .zero })
        try await uploader.upload(file, to: UploadTarget(operationID: "op", relativePath: "big.bin", folder: FolderRef(), size: bytes)) { progress.add($0) }
        return content
    }

    @Test func sendsEveryChunkInOrder() async throws {
        let server = FakeUploadServer()
        let progress = Recorder<Int64>()
        let content = try await run(server, bytes: 21 * MB, progress: progress)
        #expect(server.indexes == [0, 1, 2])
        #expect(server.received == content)
        #expect(progress.values.last == 21 * MB)
    }

    @Test func sendsAnEmptyFileAsOneEmptyChunk() async throws {
        let server = FakeUploadServer()
        _ = try await run(server, bytes: 0)
        #expect(server.indexes == [0])
    }

    @Test func resumesFromWhatTheServerHolds() async throws {
        let whole = Data((0..<Int(21 * MB)).map { UInt8(truncatingIfNeeded: $0 &* 31 >> 7) })
        let server = FakeUploadServer(holding: whole.prefix(Int(10 * MB)))
        #expect(try await run(server, bytes: 21 * MB) == server.received)
        #expect(server.indexes == [1, 2])
    }

    @Test func retriesALostConnectionAndGoesBackWhenAsked() async throws {
        let rewind = Reply.json(#"{"error":"upload_out_of_order","offset":0}"#, status: 409)
        let server = FakeUploadServer(failures: [1: [nil, .text("", status: 502), rewind]])
        let content = try await run(server, bytes: 21 * MB)
        #expect(server.received == content)
        #expect(server.indexes == [0, 1, 1, 1, 0, 1, 2])
    }

    @Test func givesUpOnlyAfterRepeatedFailure() async {
        await #expect(throws: VelocityError.unreachable(message: "lost")) {
            _ = try await run(FakeUploadServer(failures: [0: [nil, nil, nil, nil]]), bytes: 5)
        }
        let full = Reply.json(#"{"error":"insufficient_storage","detail":"Full."}"#, status: 507)
        let server = FakeUploadServer(failures: [0: [full]])
        await #expect(throws: VelocityError.insufficientStorage(message: "Full.")) { _ = try await run(server, bytes: 5) }
        #expect(server.indexes == [0])
    }

    @Test func refusesAFileThatChanged() async throws {
        let folder = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appendingPathComponent("a")
        try Data("four".utf8).write(to: file)
        let transport = MockTransport(.json(#"{"offset":0}"#))
        await #expect(throws: VelocityError.self) {
            try await ChunkedUploader(client: client(transport)).upload(
                file, to: UploadTarget(operationID: "o", relativePath: "a", folder: FolderRef(), size: 9)) { _ in }
        }
        #expect(!transport.sent.contains { $0.path == "/api/upload-chunk" })
    }

    @Test func describesTheFileInHeaders() {
        let target = UploadTarget(operationID: "op1", relativePath: "Trip/día 1+2.jpg", folder: FolderRef(drive: "e", path: "/A b"), size: 11 * MB)
        let request = client(MockTransport(Reply())).chunkRequest(target, index: 1)
        #expect(request.value(forHTTPHeaderField: "x-file-name") == "d%C3%ADa%201%2B2.jpg")
        #expect(request.value(forHTTPHeaderField: "x-relative-path") == "Trip%2Fd%C3%ADa%201%2B2.jpg")
        #expect(request.value(forHTTPHeaderField: "x-current-path") == "%2FA%20b")
        #expect(request.value(forHTTPHeaderField: "x-total-chunks") == "2")
        #expect(request.value(forHTTPHeaderField: "x-op-id") == "op1")
    }
}

@Suite struct UploadBatchTests {
    private func source(_ path: String) -> UploadSource {
        UploadSource(file: URL(fileURLWithPath: "/tmp/x"), relativePath: path, size: 1)
    }

    @Test func appliesEachChoice() {
        let batch = UploadBatch(
            sources: [source("a.txt"), source("b.txt"), source("c.txt"), source("d.txt")], destination: FolderRef(path: "/Docs"),
            choices: ["a.txt": .replace, "b.txt": .keepBoth, "c.txt": .skip],
            conflicts: NameConflicts(conflicts: [.init(name: "a.txt", type: .file), .init(name: "b.txt", type: .file), .init(name: "c.txt", type: .file)],
                                     existingNames: ["a.txt", "b.txt", "B-1.txt", "c.txt"]))
        #expect(batch.sources.map(\.relativePath) == ["a.txt", "b-2.txt", "d.txt"])
        #expect(batch.operation.items.map(\.conflict) == ["replace", nil, nil])
        #expect(batch.foldersToReplace.isEmpty)
    }

    @Test func renamesOrReplacesWholeFolders() {
        let conflicts = NameConflicts(conflicts: [.init(name: "Trip", type: .folder)], existingNames: ["Trip"])
        let files = [source("Trip/1.jpg"), source("Trip/sub/2.jpg")]
        let kept = UploadBatch(sources: files, destination: FolderRef(), choices: ["Trip": .keepBoth], conflicts: conflicts)
        #expect(kept.sources.map(\.relativePath) == ["Trip-1/1.jpg", "Trip-1/sub/2.jpg"])
        let replaced = UploadBatch(sources: files, destination: FolderRef(), choices: ["Trip": .replace], conflicts: conflicts)
        #expect(replaced.foldersToReplace == ["Trip"])
    }

    @Test func keepsChosenFilesApart() {
        let unique = UploadBatch.makingNamesUnique([source("IMG_1.jpg"), source("img_1.jpg"), source("IMG_1.jpg")])
        #expect(unique.map(\.relativePath) == ["IMG_1.jpg", "img_1-1.jpg", "IMG_1-2.jpg"])
    }
}
