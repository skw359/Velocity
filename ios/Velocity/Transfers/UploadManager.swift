import SwiftUI
import VelocityKit

/// The upload queue. With the app open, files go up directly, a few at a time. When it leaves the
/// screen, the next stretch of chunks is handed to iOS, and whatever iOS gets done is picked up
/// from the server's own count when the app returns.
@MainActor @Observable
final class UploadManager {
    static let sessionIdentifier = "velocity.uploads"
    private static let maxParallel = 3
    /// 120 MB of chunk files on disk at most.
    private static let backgroundWindow = 12

    private(set) var records: [UploadRecord] = []
    private(set) var isPreparing = false

    @ObservationIgnored weak var workspace: Workspace?
    @ObservationIgnored let folder: UploadFolder
    @ObservationIgnored private var tasks: [UUID: Task<Void, Never>] = [:]
    @ObservationIgnored private var background: BackgroundUploadSession?
    @ObservationIgnored private var isInBackground = false
    @ObservationIgnored private var eventsCompletion: (() -> Void)?
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var retryTask: Task<Void, Never>?
    @ObservationIgnored private var problems = 0

    var unfinished: [UploadRecord] { records.filter(\.state.isUnfinished) }
    var isActive: Bool { records.contains { $0.state == .uploading || $0.state == .waiting } }

    init(folder url: URL) {
        do {
            folder = try UploadFolder(root: url)
        } catch {
            folder = try! UploadFolder(root: FileManager.default.temporaryDirectory.appendingPathComponent("Uploads"))
        }
    }

    // MARK: Adding

    /// Copies the chosen files in, so they outlive the picker's permission to read them.
    func stage(_ urls: [URL]) async throws -> [UploadSource] {
        isPreparing = true
        defer { isPreparing = false }
        let folder = folder
        return try await Task.detached(priority: .userInitiated) {
            var sources: [UploadSource] = []
            do {
                for url in urls {
                    let scoped = url.startAccessingSecurityScopedResource()
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    var coordinationError: NSError?
                    var result: Result<[UploadSource], Error> = .success([])
                    // A file provider may have to download the file before it can be read.
                    NSFileCoordinator().coordinate(readingItemAt: url, error: &coordinationError) { readable in
                        result = Result { try folder.stageTree(readable) }
                    }
                    if let coordinationError { throw coordinationError }
                    sources += try result.get()
                }
            } catch {
                folder.discard(sources)
                throw error
            }
            return UploadBatch.makingNamesUnique(sources)
        }.value
    }

    func add(_ batch: UploadBatch) {
        records.append(contentsOf: batch.records)
        saveNow()
        pump()
    }

    // MARK: Controls

    func pause(_ record: UploadRecord) {
        set(record.id) { $0.state = .paused }
        tasks.removeValue(forKey: record.id)?.cancel()
        saveNow()
        pump()
    }

    func resume(_ record: UploadRecord) {
        set(record.id) { $0.state = .waiting; $0.message = nil }
        saveNow()
        retryNow()
    }

    func pauseAll() { for record in records where record.state == .waiting || record.state == .uploading { pause(record) } }
    func resumeAll() { for record in records where record.state == .paused || record.state == .failed { resume(record) } }

    func cancel(_ shown: UploadRecord) {
        // The row may be older than the queue, and lack the server's record id.
        let record = records.first { $0.id == shown.id } ?? shown
        let task = tasks.removeValue(forKey: record.id)
        task?.cancel()
        records.removeAll { $0.id == record.id }
        folder.discardFile(of: record)
        saveNow()
        pump()
        guard let workspace else { return }
        Task {
            await task?.value
            // Deleting the server's record also deletes what it has of the file.
            if let id = record.operationID ?? operationIDs.removeValue(forKey: record.id) { try? await workspace.client.cancelOperation(id) }
        }
    }

    func clearFinished() {
        records.removeAll { $0.state == .done }
        saveNow()
    }

    /// Server record ids for uploads cancelled while theirs was still being created.
    @ObservationIgnored private var operationIDs: [UUID: String] = [:]

    // MARK: Sending

    func start() {
        isInBackground = UIApplication.shared.applicationState == .background
        records = folder.load() + folder.takeInbox()
        folder.removeStrays(keeping: records)
        saveNow()
        // Created right away so iOS can deliver what finished while the app wasn't running.
        _ = backgroundSession()
        Task {
            if !isInBackground { await enterForeground() }
        }
    }

    private func pump() {
        guard !isInBackground, retryTask == nil, !mustWaitForWiFi,
              let workspace, workspace.isOnline, !workspace.needsSignIn else { return }
        for record in records where record.state == .waiting && tasks[record.id] == nil {
            guard tasks.count < Self.maxParallel else { return }
            set(record.id) { $0.state = .uploading; $0.message = nil }
            tasks[record.id] = Task { await send(record.id) }
        }
    }

    private func send(_ id: UUID) async {
        guard let record = records.first(where: { $0.id == id }), let client = workspace?.client else { return }
        var failure: Error?
        do {
            let target = try await client.uploadTarget(for: record)
            if records.contains(where: { $0.id == id }) {
                set(id) { $0.operationID = target.operationID }
                saveSoon()
            } else {
                operationIDs[id] = target.operationID
            }
            try Task.checkCancellation()
            let throttle = Throttle()
            try await ChunkedUploader(client: client).upload(folder.url(for: record), to: target) { [weak self] sent in
                guard throttle.allows(sent == record.size) else { return }
                Task { @MainActor in self?.set(id) { if $0.state == .uploading { $0.sent = sent } } }
            }
        } catch { failure = error }

        // Paused, cancelled or handed to the background: whoever did that has set the state.
        guard !Task.isCancelled else { return }
        tasks[id] = nil
        if let failure { failed(id, failure) } else { finished(id) }
        pump()
    }

    private func finished(_ id: UUID) {
        guard let record = records.first(where: { $0.id == id }), record.state != .done else { return }
        set(id) { $0.state = .done; $0.sent = $0.size; $0.finishedAt = Date(); $0.message = nil }
        folder.discardFile(of: record)
        problems = 0
        trimFinished()
        saveNow()
        let place = record.folder
        // A file inside an uploaded folder changes both that folder and the one it went into.
        let parent = RemotePath.components(record.relativePath).dropLast().reduce(place) { $0.appending($1) }
        workspace?.changed([place, parent])
        if !isActive, !isInBackground { workspace?.show("Uploads finished") }
    }

    private func failed(_ id: UUID, _ error: Error) {
        workspace?.note(error)
        let known = error as? VelocityError
        if known == .sessionExpired || known?.isTransient == true {
            // Not this file's fault; it goes on when the connection or the session is back.
            set(id) { $0.state = .waiting; $0.message = known == .sessionExpired ? "Waiting for you to sign in" : "Waiting for the server" }
            if known?.isTransient == true { retryLater() }
        } else {
            set(id) { $0.state = .failed; $0.message = error.localizedDescription }
        }
        saveNow()
    }

    /// While this waits, `pump` starts nothing, so a server that is down isn't hammered.
    private func retryLater() {
        guard retryTask == nil else { return }
        problems += 1
        retryTask = Task {
            try? await Task.sleep(for: .seconds(min(60, 5 * problems)))
            guard !Task.isCancelled else { return }
            retryNow()
        }
    }

    private func retryNow() {
        retryTask?.cancel()
        retryTask = nil
        pump()
    }

    private var mustWaitForWiFi: Bool {
        workspace?.isExpensive == true && !AppGroup.defaults.bool(forKey: Preference.uploadsOverCellular)
    }

    func connectionChanged() {
        guard !isInBackground else { return }
        problems = 0
        if mustWaitForWiFi {
            for (id, task) in tasks {
                task.cancel()
                set(id) { $0.state = .waiting; $0.message = "Waiting for Wi-Fi" }
            }
            tasks = [:]
        }
        retryNow()
    }

    // MARK: Background

    private func backgroundSession() -> BackgroundUploadSession {
        if let background { return background }
        let session = BackgroundUploadSession(
            identifier: Self.sessionIdentifier,
            onFinish: { [weak self] finished in Task { @MainActor in self?.backgroundFinished(finished) } },
            onEventsDelivered: { [weak self] in Task { @MainActor in await self?.backgroundEventsDelivered() } })
        background = session
        return session
    }

    func enterBackground() async {
        guard !isInBackground else { return }
        isInBackground = true
        retryTask?.cancel()
        retryTask = nil
        let running = tasks
        tasks = [:]
        for task in running.values { task.cancel() }
        for task in running.values { await task.value }
        for id in running.keys { set(id) { if $0.state == .uploading { $0.state = .waiting } } }
        saveNow()
        await fillBackground()
    }

    /// Queues the next stretch of chunks with iOS. Called on leaving the app, and again when iOS
    /// wakes it because the last stretch is done.
    private func fillBackground() async {
        guard isInBackground, let workspace else { return }
        let session = backgroundSession()
        guard await !session.hasTasks() else { return }
        folder.removeChunks()
        var planned: [(record: UploadRecord, offset: Int64)] = []
        var targets: [UUID: UploadTarget] = [:]
        var chunks = 0
        do {
            for record in records where record.state == .waiting && chunks < Self.backgroundWindow {
                // Also proves the session still works before iOS sends anything by itself.
                let target = try await workspace.client.uploadTarget(for: record)
                set(record.id) { $0.operationID = target.operationID }
                if target.isComplete { finished(record.id); continue }
                let offset = try await workspace.client.uploadOffset(target)
                targets[record.id] = target
                planned.append((record, offset))
                chunks += ChunkPlan.count(size: record.size) - ChunkPlan.index(forOffset: offset, size: record.size)
            }
        } catch { workspace.note(error) }
        let folder = folder
        for step in BackgroundPlan.steps(for: planned, limit: Self.backgroundWindow) {
            guard isInBackground, let target = targets[step.record], let record = records.first(where: { $0.id == step.record }) else { break }
            guard let file = try? await Task.detached(operation: { try folder.writeChunk(step.index, of: record) }).value else { break }
            var request = workspace.client.chunkRequest(target, index: step.index)
            request.allowsCellularAccess = AppGroup.defaults.bool(forKey: Preference.uploadsOverCellular)
            session.enqueue(step, request, file: file)
        }
        saveNow()
    }

    private func backgroundFinished(_ finished: BackgroundUploadSession.Finished) {
        let step = finished.step
        try? FileManager.default.removeItem(at: folder.chunkURL(step.index, of: step.record))
        guard !finished.wasCancelled, let status = finished.status,
              let record = records.first(where: { $0.id == step.record }), record.state != .done else { return }
        let target = UploadTarget(operationID: record.operationID ?? "", relativePath: record.relativePath, folder: record.folder, size: record.size)
        switch ChunkOutcome.of(status: status, headers: ["location": finished.location], body: finished.body, index: step.index, target: target) {
        case .accepted:
            if step.index == ChunkPlan.count(size: record.size) - 1 {
                self.finished(record.id)
            } else {
                let reached = ChunkPlan.offset(of: step.index + 1)
                set(record.id) { $0.sent = max($0.sent, reached) }
                saveSoon()
            }
        case .rewind, .retry:
            break // the next plan starts from the server's own count
        case .failed(let error):
            if record.state == .waiting { failed(record.id, error) }
        }
    }

    private func backgroundEventsDelivered() async {
        if isInBackground || UIApplication.shared.applicationState == .background {
            isInBackground = true
            await fillBackground()
        }
        saveNow()
        eventsCompletion?()
        eventsCompletion = nil
    }

    func finishBackgroundEvents(_ completion: @escaping () -> Void) {
        eventsCompletion = completion
        _ = backgroundSession()
    }

    func enterForeground() async {
        await background?.cancelAll()
        folder.removeChunks()
        isInBackground = false
        let shared = folder.takeInbox()
        if !shared.isEmpty { records.append(contentsOf: shared); saveNow() }
        pump()
    }

    func close() async {
        isInBackground = true
        retryTask?.cancel()
        let running = tasks
        tasks = [:]
        for task in running.values { task.cancel() }
        for task in running.values { await task.value }
        await background?.cancelAll()
        background?.invalidate()
        background = nil
        for record in unfinished {
            if let id = record.operationID { try? await workspace?.client.cancelOperation(id) }
        }
        saveTask?.cancel()
        records = []
        try? FileManager.default.removeItem(at: folder.root)
    }

    // MARK: Bookkeeping

    private func set(_ id: UUID, _ change: (inout UploadRecord) -> Void) {
        guard let index = records.firstIndex(where: { $0.id == id }) else { return }
        change(&records[index])
    }

    private func trimFinished() {
        let done = records.filter { $0.state == .done }
        if done.count > 100 {
            let extra = Set(done.sorted { ($0.finishedAt ?? .distantPast) < ($1.finishedAt ?? .distantPast) }.prefix(done.count - 100).map(\.id))
            records.removeAll { extra.contains($0.id) }
        }
    }

    private func saveNow() {
        saveTask?.cancel()
        saveTask = nil
        do { try folder.save(records) } catch { workspace?.report(error) }
    }

    private func saveSoon() {
        guard saveTask == nil else { return }
        saveTask = Task {
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled else { return }
            saveNow()
        }
    }
}

/// Progress arrives far more often than a screen can show it.
final class Throttle: @unchecked Sendable {
    private let lock = NSLock()
    private var last = Date.distantPast

    func allows(_ always: Bool = false) -> Bool {
        lock.withLock {
            let now = Date()
            guard always || now.timeIntervalSince(last) > 0.15 else { return false }
            last = now
            return true
        }
    }
}
