import SwiftUI
import VelocityKit

/// Downloads run in an iOS background session, so they continue while the app is suspended.
/// Several items as one zip are the exception: that needs the app open.
@MainActor @Observable
final class DownloadManager {
    static let sessionIdentifier = "velocity.downloads"

    private(set) var records: [DownloadRecord] = []

    @ObservationIgnored weak var workspace: Workspace?
    @ObservationIgnored private let root: URL
    @ObservationIgnored private let store: JSONFileStore<[DownloadRecord]>
    @ObservationIgnored private var session: BackgroundDownloadSession?
    @ObservationIgnored private var starting: Set<UUID> = []
    @ObservationIgnored private var zips: [UUID: Task<Void, Never>] = [:]
    @ObservationIgnored private var eventsCompletion: (() -> Void)?

    /// Shown in the Files app under On My iPhone › Velocity.
    static var filesFolder: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("Downloads", isDirectory: true)
    }

    var isActive: Bool { records.contains { $0.state == .downloading || $0.state == .waiting } }

    init(root: URL) {
        self.root = root
        store = JSONFileStore(url: root.appendingPathComponent("queue.json"))
    }

    func start() {
        records = store.load() ?? []
        let session = backgroundSession()
        Task {
            // Anything iOS no longer knows about has to be started again.
            let known = await session.recordIDs()
            for record in records where record.state == .downloading && !known.contains(record.id) { set(record.id) { $0.state = .waiting } }
            pump()
        }
    }

    // MARK: Controls

    func add(_ items: [RemoteItem], purpose: DownloadRecord.Purpose, asOneZip: Bool = false) {
        let wanted = asOneZip ? [DownloadRecord(items: items, purpose: purpose)] : items.map { DownloadRecord(items: [$0], purpose: purpose) }
        let busy = Set(records.filter { $0.state == .waiting || $0.state == .downloading }.map { [$0.purpose.rawValue] + $0.items.map(\.id) })
        records.append(contentsOf: wanted.filter { !busy.contains([$0.purpose.rawValue] + $0.items.map(\.id)) })
        save()
        pump()
    }

    func cancel(_ record: DownloadRecord) {
        zips.removeValue(forKey: record.id)?.cancel()
        records.removeAll { $0.id == record.id }
        try? FileManager.default.removeItem(at: resumeURL(record.id))
        save()
        Task { await session?.cancel(record.id) }
    }

    func retry(_ record: DownloadRecord) {
        set(record.id) { $0.state = .waiting; $0.message = nil }
        save()
        pump()
    }

    func clearFinished() {
        records.removeAll { $0.state == .done }
        save()
    }

    func connectionReturned() { pump() }

    /// Resume data repeats the old request, old cookie included.
    func sessionRenewed() {
        for record in records { try? FileManager.default.removeItem(at: resumeURL(record.id)) }
    }

    /// The saved file, while it is still where it was put.
    func location(of record: DownloadRecord) -> URL? {
        guard record.state == .done else { return nil }
        if record.purpose == .offline { return workspace?.offline.entry(for: record.items[0]).flatMap { workspace?.offline.url(for: $0) } }
        guard let name = record.savedName else { return nil }
        let url = Self.filesFolder.appendingPathComponent(name)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    // MARK: Running

    private func pump() {
        guard let workspace, workspace.isOnline, !workspace.needsSignIn else { return }
        for record in records where record.state == .waiting && !starting.contains(record.id) {
            guard starting.count + zips.count < 4 else { return }
            starting.insert(record.id)
            Task {
                await begin(record, workspace)
                starting.remove(record.id)
                pump()
            }
        }
    }

    private func begin(_ record: DownloadRecord, _ workspace: Workspace) async {
        do {
            // Checked here, where redirects are refused, before iOS carries on by itself.
            guard try await workspace.client.currentAccount() != nil else { throw VelocityError.sessionExpired }
            guard records.contains(where: { $0.id == record.id && $0.state == .waiting }) else { return }
            set(record.id) { $0.state = .downloading; $0.received = 0 }
            save()
            if record.items.count > 1 {
                zips[record.id] = Task { await self.downloadZip(record, workspace.client) }
            } else {
                let item = record.items[0]
                let request = item.isFolder ? workspace.client.folderZipRequest(item) : workspace.client.contentRequest(item)
                let resumeData = try? Data(contentsOf: resumeURL(record.id))
                try? FileManager.default.removeItem(at: resumeURL(record.id))
                backgroundSession().start(record.id, request, resumeData: resumeData,
                                          allowsCellular: AppGroup.defaults.bool(forKey: Preference.downloadsOverCellular))
            }
        } catch { failed(record.id, error) }
    }

    private func downloadZip(_ record: DownloadRecord, _ client: VelocityClient) async {
        let file = root.appendingPathComponent("zip-\(record.id.uuidString)")
        let throttle = Throttle()
        do {
            try await client.download(try client.zipRequest(record.items), to: file) { [weak self] received in
                guard throttle.allows() else { return }
                Task { @MainActor in self?.set(record.id) { $0.received = received } }
            }
            guard !Task.isCancelled else { return }
            finished(record.id, file)
        } catch {
            guard !Task.isCancelled else { return }
            failed(record.id, error)
        }
        zips[record.id] = nil
        pump()
    }

    private func finished(_ id: UUID, _ file: URL) {
        defer { try? FileManager.default.removeItem(at: file) }
        guard let record = records.first(where: { $0.id == id }), let workspace else { return }
        do {
            let size = (try FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.int64Value ?? 0
            var savedName: String?
            switch record.purpose {
            case .offline:
                try workspace.offline.add(record.items[0], from: file)
                workspace.offlineChanged()
            case .files:
                savedName = try Self.saveToFiles(file, as: record.name)
            }
            set(id) { $0.state = .done; $0.received = size; $0.savedName = savedName; $0.finishedAt = Date(); $0.message = nil }
            if UIApplication.shared.applicationState == .active, !isActive {
                workspace.show(record.purpose == .offline ? "Available offline" : "Saved to Files › On My iPhone › Velocity")
            }
        } catch {
            set(id) { $0.state = .failed; $0.message = error.localizedDescription }
        }
        save()
    }

    private static func saveToFiles(_ file: URL, as name: String) throws -> String {
        try FileManager.default.createDirectory(at: filesFolder, withIntermediateDirectories: true)
        // The server's filesystem may allow a colon; iOS shows it as a slash.
        let safe = name.replacingOccurrences(of: "/", with: "-").replacingOccurrences(of: ":", with: "-")
        let taken = Set(try FileManager.default.contentsOfDirectory(atPath: filesFolder.path).map { $0.lowercased() })
        let free = taken.contains(safe.lowercased()) ? UploadBatch.freeName(safe, isFolder: false, taken: taken) : safe
        try FileManager.default.moveItem(at: file, to: filesFolder.appendingPathComponent(free))
        return free
    }

    private func failed(_ id: UUID, _ error: Error) {
        workspace?.note(error)
        let known = error as? VelocityError
        if known == .sessionExpired || known == .offline {
            set(id) { $0.state = .waiting; $0.message = known == .offline ? "Waiting for a connection" : "Waiting for you to sign in" }
        } else {
            set(id) { $0.state = .failed; $0.message = error.localizedDescription }
        }
        save()
    }

    // MARK: Session

    private func backgroundSession() -> BackgroundDownloadSession {
        if let session { return session }
        let created = BackgroundDownloadSession(identifier: Self.sessionIdentifier, inbox: root) { [weak self] event in
            Task { @MainActor in self?.handle(event) }
        }
        session = created
        return created
    }

    private func handle(_ event: BackgroundDownloadSession.Event) {
        switch event {
        case .progress(let id, let received):
            set(id) { if $0.state == .downloading { $0.received = received } }
        case .finished(let id, let file):
            finished(id, file)
        case .failed(let id, let error, let resumeData):
            if let resumeData, error as? VelocityError != .sessionExpired { try? resumeData.write(to: resumeURL(id)) }
            if records.contains(where: { $0.id == id }) { failed(id, error) }
        case .allDelivered:
            eventsCompletion?()
            eventsCompletion = nil
        }
    }

    func finishBackgroundEvents(_ completion: @escaping () -> Void) {
        eventsCompletion = completion
        _ = backgroundSession()
    }

    /// Files already saved to the Files app stay; they are the user's.
    func close() async {
        for task in zips.values { task.cancel() }
        await session?.cancelAll()
        session = nil
        records = []
        try? FileManager.default.removeItem(at: root)
    }

    private func resumeURL(_ id: UUID) -> URL { root.appendingPathComponent("resume-\(id.uuidString)") }

    private func set(_ id: UUID, _ change: (inout DownloadRecord) -> Void) {
        guard let index = records.firstIndex(where: { $0.id == id }) else { return }
        change(&records[index])
    }

    private func save() {
        do { try store.save(records) } catch { workspace?.report(error) }
    }
}

final class BackgroundDownloadSession: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    enum Event: @unchecked Sendable {
        case progress(UUID, Int64)
        case finished(UUID, URL)
        case failed(UUID, Error, resumeData: Data?)
        case allDelivered
    }

    private let inbox: URL
    private let onEvent: @Sendable (Event) -> Void
    private let lock = NSLock()
    private var throttles: [Int: Throttle] = [:]
    private var problems: [Int: Error] = [:]
    private var session: URLSession!

    init(identifier: String, inbox: URL, onEvent: @escaping @Sendable (Event) -> Void) {
        self.inbox = inbox
        self.onEvent = onEvent
        super.init()
        let configuration = URLSessionConfiguration.background(withIdentifier: identifier)
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.isDiscretionary = false
        configuration.sessionSendsLaunchEvents = true
        configuration.httpMaximumConnectionsPerHost = 3
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    }

    func start(_ id: UUID, _ request: URLRequest, resumeData: Data?, allowsCellular: Bool) {
        var request = request
        request.allowsCellularAccess = allowsCellular
        let task = resumeData.map { session.downloadTask(withResumeData: $0) } ?? session.downloadTask(with: request)
        task.taskDescription = id.uuidString
        task.resume()
    }

    func recordIDs() async -> Set<UUID> { Set(await session.allTasks.compactMap(Self.id)) }

    func cancel(_ id: UUID) async {
        for task in await session.allTasks where Self.id(task) == id { task.cancel() }
    }

    func cancelAll() async {
        for task in await session.allTasks { task.cancel() }
        session.invalidateAndCancel()
    }

    private static func id(_ task: URLSessionTask) -> UUID? { task.taskDescription.flatMap(UUID.init) }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData written: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        guard let id = Self.id(downloadTask) else { return }
        let throttle = lock.withLock { () -> Throttle in
            let throttle = throttles[downloadTask.taskIdentifier] ?? Throttle()
            throttles[downloadTask.taskIdentifier] = throttle
            return throttle
        }
        if throttle.allows() { onEvent(.progress(id, totalBytesWritten)) }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard let id = Self.id(downloadTask), let response = downloadTask.response as? HTTPURLResponse,
              let request = downloadTask.originalRequest else { return }
        func smallBody() -> Data {
            guard let handle = try? FileHandle(forReadingFrom: location) else { return Data() }
            defer { try? handle.close() }
            return (try? handle.read(upToCount: 64 * 1024)) ?? Data()
        }
        if let problem = DownloadCheck.problem(with: response, for: request, body: smallBody) {
            lock.withLock { problems[downloadTask.taskIdentifier] = problem }
            return
        }
        // The file is deleted as soon as this returns.
        let kept = inbox.appendingPathComponent("done-\(id.uuidString)")
        do {
            try? FileManager.default.removeItem(at: kept)
            try FileManager.default.moveItem(at: location, to: kept)
            onEvent(.finished(id, kept))
        } catch {
            lock.withLock { problems[downloadTask.taskIdentifier] = error }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let problem = lock.withLock { () -> Error? in
            throttles[task.taskIdentifier] = nil
            return problems.removeValue(forKey: task.taskIdentifier)
        }
        guard let id = Self.id(task), let failure = problem ?? error else { return }
        if (failure as? URLError)?.code == .cancelled { return }
        onEvent(.failed(id, VelocityError.from(failure), resumeData: (failure as? URLError)?.downloadTaskResumeData))
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) { onEvent(.allDelivered) }
}
