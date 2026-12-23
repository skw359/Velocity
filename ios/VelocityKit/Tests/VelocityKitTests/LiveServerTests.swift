import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing
@testable import VelocityKit

/// Runs against a real, disposable server: `node ios/scripts/test-server.js -- swift test`.
private let address = ProcessInfo.processInfo.environment["VELOCITY_TEST_SERVER"].flatMap { URL(string: $0) }

@Suite(.enabled(if: address != nil, "Set VELOCITY_TEST_SERVER"), .timeLimit(.minutes(1)))
struct LiveServerTests {
    private let transport = URLSessionTransport()

    private var server: ServerAddress { ServerAddress(scheme: address!.scheme!, host: address!.host!, port: address!.port) }

    private func signIn(_ name: String = "mira") async throws -> VelocityClient {
        let (session, _) = try await VelocityClient(server: server, transport: transport).signIn(username: name, password: "password123")
        return VelocityClient(session: session, transport: transport)
    }

    /// Every test works in a folder of its own, so they can run at the same time.
    private func workspace(_ api: VelocityClient) async throws -> FolderRef {
        let name = "test-\(UUID().uuidString.prefix(8))"
        _ = try await api.run(.createFolder(name, in: FolderRef()))
        return FolderRef().appending(name)
    }

    private func temporaryFile(_ data: Data) throws -> URL {
        let url = try temporaryFolder().appendingPathComponent("file")
        try data.write(to: url)
        return url
    }

    @discardableResult
    private func upload(_ data: Data, as path: String, to folder: FolderRef, _ api: VelocityClient,
                        choices: [String: ConflictChoice] = [:]) async throws -> UploadTarget {
        let file = try temporaryFile(data)
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let source = UploadSource(file: file, relativePath: path, size: Int64(data.count))
        let conflicts = try await api.conflicts(in: folder, names: [source.topLevelName])
        let batch = UploadBatch(sources: [source], destination: folder, choices: choices, conflicts: conflicts)
        let operation = try await api.start(batch.operation)
        let target = UploadTarget(operationID: operation.id, relativePath: batch.sources[0].relativePath, folder: folder, size: source.size)
        try await ChunkedUploader(client: api).upload(file, to: target) { _ in }
        return target
    }

    private func item(_ name: String, in folder: FolderRef, _ api: VelocityClient) async throws -> RemoteItem {
        try #require(try await api.list(folder).first { $0.name == name })
    }

    private func contents(_ item: RemoteItem, _ api: VelocityClient) async throws -> Data {
        let url = try temporaryFolder().appendingPathComponent("out")
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        try await api.download(api.contentRequest(item), to: url, expectedSize: item.size)
        return try Data(contentsOf: url)
    }

    @Test func signsInAndOut() async throws {
        let guest = VelocityClient(server: server, transport: transport)
        #expect(try await guest.serverStatus().hasUsers)
        await #expect(throws: VelocityError.sessionExpired) { try await guest.drives() }
        let api = try await signIn()
        #expect(try await api.currentAccount()?.username == "mira")
        try await api.signOut()
        #expect(try await api.currentAccount() == nil)
        await #expect(throws: VelocityError.sessionExpired) { try await api.list(FolderRef()) }
        let file = RemoteItem(name: "a", type: .file, folder: FolderRef())
        await #expect(throws: VelocityError.sessionExpired) { try await api.bytes(file, range: 0...1) }
    }

    @Test func refusesAWrongPassword() async {
        await #expect(throws: VelocityError.invalidCredentials) {
            try await VelocityClient(server: server, transport: transport).signIn(username: "mira", password: "wrong-password")
        }
    }

    @Test func roundTripsAwkwardNames() async throws {
        let api = try await signIn()
        let folder = try await workspace(api)
        for name in ["50% off + más & #1.txt", "日本語 ファイル.txt", "a;b=c,d.txt", "100%25.txt", "emoji 🎉.txt"] {
            let data = Data("contents of \(name)".utf8)
            try await upload(data, as: name, to: folder, api)
            let listed = try await item(name, in: folder, api)
            #expect(try await contents(listed, api) == data)
            _ = try await api.run(.rename(listed, to: "x " + name))
            _ = try await api.run(.delete([try await item("x " + name, in: folder, api)]))
        }
        #expect(try await api.list(folder).isEmpty)
    }

    @Test func resumesAnInterruptedUpload() async throws {
        let api = try await signIn()
        let folder = try await workspace(api)
        let data = Data((0..<(21 * 1024 * 1024)).map { UInt8(truncatingIfNeeded: $0 &* 31 >> 7) })
        let file = try temporaryFile(data)
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let batch = UploadBatch(sources: [UploadSource(file: file, relativePath: "Trip/big.bin", size: Int64(data.count))], destination: folder)
        let operation = try await api.start(batch.operation)
        let target = UploadTarget(operationID: operation.id, relativePath: "Trip/big.bin", folder: folder, size: Int64(data.count))

        #expect(try await api.uploadOffset(target) == 0)
        #expect(try await api.sendChunk(target, index: 0, data: data.prefix(Int(ChunkPlan.chunkSize)), onSent: nil) == .accepted)
        // A chunk ahead of its turn is sent back to where the server's copy ends.
        #expect(try await api.sendChunk(target, index: 2, data: data.suffix(1024 * 1024), onSent: nil) == .rewind(to: 1))
        #expect(try await api.uploadOffset(target) == ChunkPlan.chunkSize)
        #expect(try await api.list(folder.appending("Trip")).isEmpty)

        let progress = Recorder<Int64>()
        try await ChunkedUploader(client: api).upload(file, to: target) { progress.add($0) }
        #expect(progress.values.first == ChunkPlan.chunkSize)
        #expect(try await contents(try await item("big.bin", in: folder.appending("Trip"), api), api) == data)
        #expect(try await api.operation(operation.id).status == .completed)
        let record = UploadRecord(relativePath: "Trip/big.bin", folder: folder, size: Int64(data.count), stagedName: "", operationID: operation.id)
        #expect(try await api.uploadTarget(for: record).isComplete)
    }

    @Test func cancellingAnUploadStopsItAndItCanContinue() async throws {
        let api = try await signIn()
        let folder = try await workspace(api)
        let data = Data(repeating: 7, count: 32 * 1024 * 1024)
        let file = try temporaryFile(data)
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let batch = UploadBatch(sources: [UploadSource(file: file, relativePath: "p.bin", size: Int64(data.count))], destination: folder)
        let target = UploadTarget(operationID: try await api.start(batch.operation).id, relativePath: "p.bin", folder: folder, size: Int64(data.count))
        let progress = Recorder<Int64>()
        let task = Task { try await ChunkedUploader(client: api).upload(file, to: target) { progress.add($0) } }
        while !progress.values.contains(where: { $0 >= ChunkPlan.chunkSize }) { try await Task.sleep(for: .milliseconds(2)) }
        task.cancel()
        await #expect(throws: CancellationError.self) { try await task.value }
        #expect(try await api.list(folder).isEmpty)
        try await ChunkedUploader(client: api).upload(file, to: target) { _ in }
        #expect(try await item("p.bin", in: folder, api).size == Int64(data.count))
    }

    @Test func startsAgainAfterTheUploadWasCancelledElsewhere() async throws {
        let api = try await signIn()
        let folder = try await workspace(api)
        try await upload(Data("old".utf8), as: "a.txt", to: folder, api)
        let file = try temporaryFile(Data("new".utf8))
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let source = UploadSource(file: file, relativePath: "a.txt", size: 3)
        let batch = UploadBatch(sources: [source], destination: folder, choices: ["a.txt": .replace],
                                conflicts: try await api.conflicts(in: folder, names: ["a.txt"]))
        try await api.checkSpace(for: batch.operation)
        var record = try #require(batch.records.first)
        record.operationID = try await api.uploadTarget(for: record).operationID
        try await api.cancelOperation(record.operationID!)
        let target = try await api.uploadTarget(for: record)
        #expect(target.operationID != record.operationID)
        try await ChunkedUploader(client: api).upload(file, to: target) { _ in }
        #expect(try await api.list(folder).map(\.name) == ["a.txt"])
        #expect(try await contents(try await item("a.txt", in: folder, api), api) == Data("new".utf8))

        let huge = UploadBatch(sources: [UploadSource(file: file, relativePath: "h", size: 1 << 60)], destination: folder)
        await #expect(throws: VelocityError.self) { try await api.checkSpace(for: huge.operation) }
    }

    @Test func handlesNameConflictsAndTrash() async throws {
        let api = try await signIn()
        let folder = try await workspace(api)
        try await upload(Data("one".utf8), as: "a.txt", to: folder, api)
        try await upload(Data("two".utf8), as: "a.txt", to: folder, api, choices: ["a.txt": .replace])
        try await upload(Data("three".utf8), as: "a.txt", to: folder, api, choices: ["a.txt": .keepBoth])
        #expect(try await contents(try await item("a.txt", in: folder, api), api) == Data("two".utf8))
        #expect(try await contents(try await item("a-1.txt", in: folder, api), api) == Data("three".utf8))

        let replaced = try #require(try await api.trash().items.first { $0.originalPath == folder.path })
        #expect(replaced.wasReplaced)
        let restored = try await api.restore(replaced)
        #expect(restored.name != "a.txt")
        #expect(try await contents(try await item(restored.name, in: folder, api), api) == Data("one".utf8))

        _ = try await api.run(.delete([try await item("a-1.txt", in: folder, api)]))
        let deleted = try #require(try await api.trash().items.first { $0.originalPath == folder.path })
        try await api.deleteForever(deleted)
        #expect(try await !api.trash().items.contains { $0.id == deleted.id })
    }

    @Test func movesCopiesAndCompresses() async throws {
        let api = try await signIn()
        let folder = try await workspace(api)
        try await upload(Data("hi".utf8), as: "a.txt", to: folder, api)
        _ = try await api.run(.createFolder("Sub", in: folder))
        let sub = folder.appending("Sub")
        let file = try await item("a.txt", in: folder, api)
        _ = try await api.run(.transfer(.copy, [file], to: sub))
        #expect(try await api.conflicts(in: sub, names: ["a.txt"]).conflicts.map(\.name) == ["a.txt"])
        _ = try await api.run(.transfer(.move, [file], to: sub, choices: ["a.txt": .keepBoth]))
        #expect(Set(try await api.list(sub).map(\.name)) == ["a.txt", "a-1.txt"])
        await #expect(throws: VelocityError.self) {
            _ = try await api.run(.rename(try await item("a.txt", in: sub, api), to: "a-1.txt"))
        }
        _ = try await api.run(.duplicate([try await item("a.txt", in: sub, api)]))
        _ = try await api.run(.compress([try await item("Sub", in: folder, api)], into: folder))
        _ = try await api.run(.rename(try await item("Sub.tar.gz", in: folder, api), to: "Copy.tar.gz"))
        _ = try await api.run(.extract([try await item("Copy.tar.gz", in: folder, api)]))
        #expect(try await api.list(folder.appending("Copy")).count == 3)
        #expect(try await api.info(try await item("Copy", in: folder, api)).count == 3)
        #expect(try await api.info(try await api.list(folder)).folders == 2)
    }

    @Test func downloadsFoldersAsZipsItCanLookInto() async throws {
        let api = try await signIn()
        let folder = try await workspace(api)
        try await upload(Data("hello".utf8), as: "Pack/a.txt", to: folder, api)
        let out = try temporaryFolder().appendingPathComponent("p.zip")
        defer { try? FileManager.default.removeItem(at: out.deletingLastPathComponent()) }
        try await api.download(api.folderZipRequest(try await item("Pack", in: folder, api)), to: out)
        let zip = try Data(contentsOf: out)
        try await upload(zip, as: "p.zip", to: folder, api)
        let remote = try await item("p.zip", in: folder, api)
        let listing = try await ZipReader.list(size: remote.size!) { try await api.bytes(remote, range: $0) }
        #expect(listing.entries.map(\.path) == ["a.txt"])

        let several = try api.zipRequest(try await api.list(folder))
        try await api.transport.sendAndCheck(several)
    }

    @Test func respectsDrivePermissions() async throws {
        let usb = FolderRef(drive: "usb")
        let reader = try await signIn("reader")
        let file = try #require(try await reader.list(usb).first)
        #expect(try await contents(file, reader) == Data("external".utf8))
        await #expect(throws: VelocityError.refused(code: "read_only_drive", message: "This drive is read-only for your account.")) {
            _ = try await reader.run(.delete([file]))
        }
        let outsider = try await signIn("outsider")
        #expect(try await outsider.drives().map(\.id) == ["internal"])
        await #expect(throws: VelocityError.refused(code: "forbidden", message: "Drive not available for this account.")) {
            try await outsider.list(usb)
        }
        #expect(try await signIn().drives().map(\.title) == ["Internal Storage", "Backup"])
    }

    @Test func searchesNamesAndContents() async throws {
        let api = try await signIn()
        let folder = try await workspace(api)
        let word = "zebra\(UUID().uuidString.prefix(6).lowercased())"
        try await upload(Data("x".utf8), as: "\(word).bin", to: folder, api)
        try await upload(Data("the \(word) ran".utf8), as: "notes.txt", to: folder, api)
        var names = Set<String>()
        for _ in 0..<20 where names.count < 2 {
            for try await event in searchService(api).search(SearchQuery(text: word)) {
                if case .results(let hits) = event { names.formUnion(hits.map(\.item.name)) }
            }
        }
        #expect(names == ["\(word).bin", "notes.txt"])
    }

    @Test func sharesAndRequestsFiles() async throws {
        let api = try await signIn()
        let folder = try await workspace(api)
        try await upload(Data("shared".utf8), as: "s.txt", to: folder, api)
        let file = try await item("s.txt", in: folder, api)
        #expect(try await api.existingShare(for: file) == nil)
        var share = try await api.createShare(for: file)
        #expect(!share.isOpenToOthers)
        let expiry = Date().addingTimeInterval(86400)
        share = try await api.update(share, ShareChanges(access: .public, expiresAt: .set(expiry), password: .set("letmein")))
        #expect(share.hasPassword == true)
        #expect(abs(share.expiresAt!.timeIntervalSince(expiry)) < 1)
        share = try await api.update(share, ShareChanges(expiresAt: .remove, password: .remove))
        #expect(share.expiresAt == nil && share.hasPassword == false && share.isOpenToOthers)
        await #expect(throws: VelocityError.self) { try await api.update(share, ShareChanges(password: .set("abc"))) }

        let request = try await api.createShare(for: RemoteItem(name: folder.name, type: .folder, folder: folder.parent), request: true)
        #expect(request.isRequest && request.received?.files == 0)
        let paused = try await api.update(request, ShareChanges(access: .restricted, message: .set("Photos please")))
        #expect(!paused.isOpenToOthers && paused.message == "Photos please")

        let listed = try await api.shares().filter { [share.token, request.token].contains($0.token) }
        #expect(listed.count == 2 && listed.allSatisfy { $0.available == true })
        try await api.revoke(share)
        try await api.revoke(request)
        #expect(try await api.existingShare(for: file) == nil)
    }

    @Test func remembersPinnedFoldersAndRecentFiles() async throws {
        let api = try await signIn("reader")
        let folder = try await workspace(api)
        try await upload(Data("r".utf8), as: "r.txt", to: folder, api)
        #expect(try await api.pin(folder).pinned.contains { $0.folder == folder && !$0.missing })
        let file = try await item("r.txt", in: folder, api)
        #expect(try await api.noteOpened(file).recent.first?.item == file)
        #expect(try await api.forgetRecent(file).recent.isEmpty)
        #expect(try await !api.unpin(folder).pinned.contains { $0.folder == folder })
    }

    @Test func measuresStorageAndFindsDuplicates() async throws {
        let api = try await signIn("outsider")
        let folder = try await workspace(api)
        let data = Data(repeating: 3, count: 200_000)
        try await upload(data, as: "one.bin", to: folder, api)
        try await upload(data, as: "In/two.bin", to: folder, api)
        #expect(try await api.storage(drive: "internal").total > 0)
        let events = Recorder<DiskUsageEvent>()
        try await api.diskUsage(folder) { events.add($0) }
        #expect(events.values.contains(.size(name: "In", bytes: 200_000)))

        var scan = try await api.startDuplicateScan(drive: "internal", minimumSize: 1)
        while scan?.status.isActive == true {
            try await Task.sleep(for: .milliseconds(100))
            scan = try await api.duplicateScan()
        }
        let done = try #require(scan)
        let group = try #require(done.result?.groups.first { $0.size == 200_000 })
        await #expect(throws: VelocityError.self) { try await api.cleanDuplicates(scan: done, files: Set(group.files.map(\.id))) }
        #expect(try await api.cleanDuplicates(scan: done, files: [group.files[0].id]).skipped == 0)
    }

    @Test func editsTextAndMakesThumbnails() async throws {
        let api = try await signIn()
        let folder = try await workspace(api)
        _ = try await api.run(.createFile("n.md", in: folder))
        let note = try await item("n.md", in: folder, api)
        try await api.saveText("# Añadido", to: note)
        #expect(try await contents(try await item("n.md", in: folder, api), api) == Data("# Añadido".utf8))
        let pixel = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")!
        try await upload(pixel, as: "p.png", to: folder, api)
        #expect(try await api.thumbnail(try await item("p.png", in: folder, api)).starts(with: [0xFF, 0xD8]))
        let account = try await api.setAvatar(pixel, contentType: "image/png")
        #expect(try await !api.avatar(version: try #require(account.avatarAt)).isEmpty)
        #expect(try await api.removeAvatar().avatarAt == nil)
    }

    @Test func managesAccounts() async throws {
        let owner = try await signIn()
        let name = "temp\(UUID().uuidString.prefix(6).lowercased())"
        let account = try await owner.createAccount(username: name, password: "password123", access: .none)
        let api = try await signIn(name)
        try await api.changePassword(current: "password123", new: "password456")
        await #expect(throws: VelocityError.refused(code: "wrong_password", message: "Current password is incorrect.")) {
            try await api.changePassword(current: "nope", new: "password789")
        }
        let password = try await api.createAppPassword(name: "Finder", accountPassword: "password456")
        #expect(!password.secret.isEmpty)
        #expect(try await api.appPasswords().map(\.name) == ["Finder"])
        try await api.revokeAppPassword(password.password.id)
        await #expect(throws: VelocityError.notFound(message: "That app password was already revoked.")) {
            try await api.revokeAppPassword(password.password.id)
        }
        await #expect(throws: VelocityError.refused(code: "owner_only", message: "Your account can’t do that.")) { try await api.accounts() }
        #expect(try await owner.setDriveAccess(of: account, to: .rw).externalDrives == .rw)
        #expect(try await owner.setStatus(of: account, to: .suspended).status == .suspended)
        await #expect(throws: VelocityError.sessionExpired) { try await api.drives() }
        try await owner.deleteAccount(account, deleteFiles: true)
        #expect(try await !owner.accounts().accounts.contains { $0.id == account.id })
        #expect(try await owner.bandwidth().uploaded >= 0)
        #expect(try await owner.cpu().utilization >= 0)
    }
}

#if os(Linux)
/// Ubuntu's libcurl has no WebSockets, so there the messages go through the server's own `ws`
/// package. The request, ticket and protocol under test are the same.
private final class NodeSocket: TextSocket, @unchecked Sendable {
    private let process = Process()
    private let input = Pipe()
    private let lines: AsyncThrowingStream<Data, Error>

    init(request: URLRequest) {
        let script = """
        const ws = new (require('ws'))(process.argv[1], { headers: { cookie: process.argv[2] } });
        const rl = require('readline').createInterface({ input: process.stdin });
        ws.on('message', (m) => console.log(String(m)));
        ws.on('error', () => process.exit(1));
        ws.on('close', () => process.exit(0));
        const open = new Promise((resolve) => ws.on('open', resolve));
        rl.on('line', (l) => open.then(() => ws.send(l)));
        """
        let output = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["node", "-e", script, request.url!.absoluteString, request.value(forHTTPHeaderField: "Cookie") ?? ""]
        process.currentDirectoryURL = URL(fileURLWithPath: ProcessInfo.processInfo.environment["VELOCITY_REPO"]!)
        process.standardInput = input
        process.standardOutput = output
        lines = AsyncThrowingStream { continuation in
            let receiver = LineReceiver { continuation.yield($0) }
            receiver.begin(HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            output.fileHandleForReading.readabilityHandler = { handle in
                let data = handle.availableData
                if data.isEmpty { handle.readabilityHandler = nil; continuation.finish(throwing: URLError(.networkConnectionLost)) } else { try? receiver.receive(data) }
            }
        }
        try! process.run()
    }

    func send(_ text: String) async throws { input.fileHandleForWriting.write(Data((text + "\n").utf8)) }

    func receive() async throws -> Data {
        for try await line in lines { return line }
        throw CancellationError()
    }

    func close() { if process.isRunning { process.terminate() } }
}

private func searchService(_ client: VelocityClient) -> SearchService { SearchService(client: client) { NodeSocket(request: $0) } }
#else
private func searchService(_ client: VelocityClient) -> SearchService { SearchService(client: client) }
#endif

private extension HTTPTransport {
    func sendAndCheck(_ request: URLRequest) async throws {
        let receiver = DataReceiver()
        var bare = request
        bare.httpBody = nil
        let response = try await send(bare, body: request.httpBody, onSent: nil, receiver: receiver)
        #expect(response.statusCode == 200)
        #expect(receiver.data.starts(with: Data("PK".utf8)))
    }
}
