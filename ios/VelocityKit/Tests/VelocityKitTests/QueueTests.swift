import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing
@testable import VelocityKit

@Suite struct UploadFolderTests {
    private func record(_ name: String = "a.bin", size: Int64 = 3, staged: String = "file-x") -> UploadRecord {
        UploadRecord(relativePath: name, folder: FolderRef(), size: size, stagedName: staged)
    }

    @Test func survivesARestart() throws {
        let root = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: root) }
        var uploading = record()
        uploading.state = .uploading
        uploading.sent = 2
        var failed = record("b")
        failed.state = .failed
        failed.message = "Full."
        try UploadFolder(root: root).save([uploading, failed])
        let loaded = try UploadFolder(root: root).load()
        #expect(loaded.map(\.state) == [.waiting, .failed])
        #expect(loaded[0].sent == 2 && loaded[1].message == "Full.")
    }

    @Test func handsRecordsFromTheExtensionToTheAppOnce() throws {
        let root = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: root) }
        let fromExtension = try UploadFolder(root: root), app = try UploadFolder(root: root)
        let shared = record()
        try fromExtension.handOver([shared])
        #expect(app.takeInbox() == [shared])
        #expect(app.takeInbox().isEmpty)
    }

    @Test func stagesFoldersWithTheirStructure() throws {
        let root = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: root) }
        let trip = root.appendingPathComponent("Trip")
        try FileManager.default.createDirectory(at: trip.appendingPathComponent("Day 1"), withIntermediateDirectories: true)
        try Data("1".utf8).write(to: trip.appendingPathComponent("Day 1/a.jpg"))
        try Data("22".utf8).write(to: trip.appendingPathComponent("b.jpg"))
        try Data("h".utf8).write(to: trip.appendingPathComponent(".hidden"))
        let folder = try UploadFolder(root: root.appendingPathComponent("uploads"))
        let sources = try folder.stageTree(trip)
        #expect(Set(sources.map(\.relativePath)) == ["Trip/Day 1/a.jpg", "Trip/b.jpg"])
        folder.discard(sources)
        #expect(!FileManager.default.fileExists(atPath: sources[0].file.path))
    }

    @Test func removesOnlyOldStrays() throws {
        let root = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: root) }
        let folder = try UploadFolder(root: root)
        for name in ["file-kept", "file-stray"] { try Data("x".utf8).write(to: root.appendingPathComponent(name)) }
        folder.removeStrays(keeping: [record(staged: "file-kept")])
        #expect(FileManager.default.fileExists(atPath: root.appendingPathComponent("file-stray").path))
        folder.removeStrays(keeping: [record(staged: "file-kept")], olderThan: -1)
        #expect(FileManager.default.fileExists(atPath: root.appendingPathComponent("file-kept").path))
        #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("file-stray").path))
    }

    @Test func cutsChunksForTheBackgroundSession() throws {
        let root = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: root) }
        let folder = try UploadFolder(root: root)
        let size = ChunkPlan.chunkSize + 5
        let data = Data((0..<Int(size)).map { UInt8(truncatingIfNeeded: $0 >> 3) })
        try data.write(to: root.appendingPathComponent("file-x"))
        let upload = record(size: size)
        let pieces = try (0..<2).map { try Data(contentsOf: folder.writeChunk($0, of: upload)) }
        #expect(pieces[0] + pieces[1] == data)
        folder.removeChunks()
        #expect(!FileManager.default.fileExists(atPath: folder.chunkURL(0, of: upload.id).path))
    }

    @Test func backgroundPlanKeepsOrderWithinItsLimit() {
        let big = record(size: 25 * 1024 * 1024), small = record("b", size: 1)
        let all = BackgroundPlan.steps(for: [(big, ChunkPlan.chunkSize), (small, 0)], limit: 10)
        #expect(all.map(\.index) == [1, 2, 0])
        #expect(all.map(\.record) == [big.id, big.id, small.id])
        #expect(BackgroundPlan.steps(for: [(big, 0), (small, 0)], limit: 2).map(\.index) == [0, 1])
    }
}

@Suite struct UploadStartTests {
    private func operation(_ id: String, _ status: String) -> Reply {
        .json(#"{"id":"\#(id)","type":"upload","status":"\#(status)","itemCount":1,"completedCount":0,"progress":0}"#)
    }

    private func start(knowing id: String?, server: @escaping @Sendable (MockTransport.Sent) -> Reply) async throws -> (String, MockTransport) {
        let transport = MockTransport { sent, _ in server(sent) }
        let record = UploadRecord(relativePath: "Trip/a.jpg", folder: FolderRef(path: "/P"), size: 4, replaces: true, stagedName: "f", operationID: id)
        return (try await client(transport).uploadTarget(for: record).operationID, transport)
    }

    @Test func continuesTheServersRecordOrMakesANewOne() async throws {
        let (fresh, transport) = try await start(knowing: nil) { _ in self.operation("new", "running") }
        #expect(fresh == "new")
        let item = (transport.sent[0].json["items"] as? [[String: Any]])?.first
        #expect(item?["relPath"] as? String == "Trip/a.jpg" && item?["conflict"] as? String == "replace")

        for (status, expected) in [("running", "old"), ("interrupted", "old"), ("canceled", "new"), ("completed", "old")] {
            let (id, _) = try await start(knowing: "old") { $0.request.httpMethod == "POST" ? self.operation("new", "running") : self.operation("old", status) }
            #expect(id == expected)
        }
        let done = MockTransport { _, _ in self.operation("old", "completed") }
        let record = UploadRecord(relativePath: "a", folder: FolderRef(), size: 4, stagedName: "f", operationID: "old")
        let target = try await client(done).uploadTarget(for: record)
        try await ChunkedUploader(client: client(done)).upload(URL(fileURLWithPath: "/nowhere"), to: target) { _ in }
        #expect(target.isComplete && done.sent.count == 1)

        let (forgotten, _) = try await start(knowing: "old") {
            $0.request.httpMethod == "POST" ? self.operation("new", "running") : .text("Operation not found.", status: 404)
        }
        #expect(forgotten == "new")
    }
}

@Suite struct DownloadOutcomeTests {
    private let request = client(MockTransport(Reply())).contentRequest(RemoteItem(name: "a", type: .file, folder: FolderRef()))

    private func outcome(_ status: Int, at url: String, headers: [String: String] = [:]) -> VelocityError? {
        let response = HTTPURLResponse(url: URL(string: url)!, statusCode: status, httpVersion: nil, headerFields: headers)!
        return DownloadCheck.problem(with: response, for: request, body: { Data() })
    }

    @Test func noticesWhenABackgroundDownloadWasRedirected() {
        #expect(outcome(200, at: "https://velocity.example.com/content/a") == nil)
        #expect(outcome(206, at: "https://velocity.example.com/content/a") == nil)
        #expect(outcome(200, at: "https://velocity.example.com/") == .sessionExpired)
        #expect(outcome(200, at: "https://sso.example.com/login") == .redirected(to: "sso.example.com"))
        #expect(outcome(404, at: "https://velocity.example.com/content/a") != nil)
    }
}

@Suite struct SmallHelperTests {
    @Test func hashIsStableAndSpread() {
        #expect(StableHash.hex("a") == StableHash.hex("a"))
        #expect(StableHash.hex("a").count == 32)
        #expect(Set((0..<2000).map { StableHash.hex("/Photos/\($0).jpg") }).count == 2000)
    }

    @Test func limiterNeverRunsMoreThanItsLimit() async throws {
        let limiter = AsyncLimiter(3)
        let counts = Recorder<Int>()
        let running = Counter()
        try await withThrowingTaskGroup(of: Void.self) { group in
            for _ in 0..<20 {
                group.addTask {
                    try await limiter.run {
                        counts.add(await running.enter())
                        try await Task.sleep(for: .milliseconds(3))
                        await running.leave()
                    }
                }
            }
            try await group.waitForAll()
        }
        #expect(counts.values.count == 20 && counts.values.max()! <= 3)
    }

    private actor Counter {
        var now = 0
        func enter() -> Int { now += 1; return now }
        func leave() { now -= 1 }
    }

    @Test func highlightsCode() {
        let code = "let a = \"x // y\" // é 1\nreturn 42"
        let text = Array(code.utf16)
        let spans = SyntaxHighlighter.spans(in: code, fileExtension: "swift").map {
            String(decoding: text[$0.start..<$0.start + $0.length], as: UTF16.self)
        }
        #expect(spans == ["let", "\"x // y\"", "// é 1", "return", "42"])
        #expect(SyntaxHighlighter.spans(in: "\"open \\", fileExtension: "swift").map(\.length) == [7])
        #expect(SyntaxHighlighter.spans(in: "it's", fileExtension: "txt").isEmpty)
    }

    @Test func mediaCookieIsLimitedToTheServer() throws {
        let cookie = try #require(client(MockTransport(Reply())).mediaCookie())
        #expect(cookie.domain == "velocity.example.com" && cookie.isSecure && cookie.value == "s%3Aabc")
        #expect(client(MockTransport(Reply()), cookie: nil).mediaCookie() == nil)
    }
}
