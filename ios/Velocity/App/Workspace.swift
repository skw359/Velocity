import Network
import SwiftUI
import UIKit
import VelocityKit

/// Everything about being signed in to one account: the connection, the transfers, the files kept
/// on this phone, and which folders have changed.
@MainActor @Observable
final class Workspace {
    private(set) var session: Session
    private(set) var client: VelocityClient
    /// Nil until the server has confirmed the session, which can't happen while offline.
    private(set) var account: Account?
    private(set) var drives: [Drive] = []
    private(set) var needsSignIn = false
    /// Why the account couldn't be loaded, while there's nothing else to show.
    private(set) var connectionError: Error?
    private(set) var isOnline = true
    private(set) var isExpensive = false
    var notice: Notice?

    let uploads: UploadManager
    let downloads: DownloadManager
    let previews: PreviewStore
    let thumbnails: ThumbnailStore
    let operations: OperationCenter
    let offline: OfflineLibrary
    /// Counts up as copies come and go, so views showing their state know to look again.
    private(set) var offlineRevision = 0

    private(set) var quickAccess: QuickAccess?
    private(set) var folderRevisions: [FolderRef: Int] = [:]
    private(set) var changeCount = 0

    @ObservationIgnored let app: AppModel
    @ObservationIgnored private let monitor = NWPathMonitor()

    struct Notice: Identifiable, Equatable {
        enum Tone { case success, failure }
        let id = UUID()
        let text: String
        let tone: Tone
    }

    init(session: Session, account: Account?, transport: HTTPTransport, app: AppModel) {
        self.session = session
        self.account = account
        self.app = app
        client = VelocityClient(session: session, transport: transport)
        let key = session.storageKey
        uploads = UploadManager(folder: AppGroup.uploads(for: key))
        downloads = DownloadManager(root: AppGroup.folder("Downloads/\(key)"))
        previews = PreviewStore(accountKey: key)
        thumbnails = ThumbnailStore(accountKey: key)
        operations = OperationCenter()
        do {
            offline = try OfflineLibrary(root: AppGroup.folder("Offline/\(key)"))
        } catch {
            // The disk is full or damaged; a temporary library keeps the rest of the app usable.
            offline = try! OfflineLibrary(root: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString))
        }
        uploads.workspace = self
        downloads.workspace = self
        operations.workspace = self
        watchNetwork()
        uploads.start()
        downloads.start()
        Task { await refreshAccount() }
    }

    // MARK: Session

    func renew(_ session: Session, _ account: Account) {
        self.session = session
        self.account = account
        client = VelocityClient(session: session, transport: app.transport)
        needsSignIn = false
        downloads.sessionRenewed()
        connectionReturned()
    }

    func refreshAccount() async {
        do {
            guard let account = try await client.currentAccount() else { needsSignIn = true; return }
            self.account = account
            drives = try await client.drives()
            connectionError = nil
            quickAccess = try? await client.quickAccess()
        } catch where !error.isCancellation {
            connectionError = error
            note(error)
        } catch {}
    }

    func setAccount(_ account: Account) { self.account = account }

    /// Looks at every failure once: an ended session needs the user wherever it was noticed.
    func note(_ error: Error) {
        if error as? VelocityError == .sessionExpired { needsSignIn = true }
    }

    /// Reports a failed action, unless it is one the sign-in sheet already speaks for.
    func report(_ error: Error) {
        note(error)
        guard !error.isCancellation, error as? VelocityError != .sessionExpired else { return }
        show(error.localizedDescription, .failure)
    }

    func show(_ text: String, _ tone: Notice.Tone = .success) {
        notice = Notice(text: text, tone: tone)
        UINotificationFeedbackGenerator().notificationOccurred(tone == .success ? .success : .error)
        UIAccessibility.post(notification: .announcement, argument: text)
    }

    func close(keepOfflineFiles: Bool) async {
        monitor.cancel()
        await uploads.close()
        await downloads.close()
        previews.clear()
        thumbnails.clear()
        if !keepOfflineFiles { try? offline.removeAll() }
    }

    // MARK: Permissions

    // The server decides; these only keep the app from offering what it would refuse.
    func canWrite(_ drive: String) -> Bool { account?.canWrite(drive: drive) ?? false }
    func canWrite(_ items: [RemoteItem]) -> Bool { items.allSatisfy { canWrite($0.drive) } }

    func driveTitle(_ id: String) -> String {
        drives.first { $0.id == id }?.title ?? (id == FolderRef.internalDrive ? Drive.internalStorage.title : "External Drive")
    }

    func title(of folder: FolderRef) -> String { folder.isRoot ? driveTitle(folder.drive) : folder.name }

    // MARK: Changes

    func revision(of folder: FolderRef) -> Int { folderRevisions[folder] ?? 0 }

    func changed(_ folders: Set<FolderRef>) {
        for folder in folders { folderRevisions[folder, default: 0] += 1 }
        changeCount += 1
    }

    func offlineChanged() { offlineRevision += 1 }

    /// `offlineRevision` is read so that views asking this are redrawn when it changes.
    func offlineState(of item: RemoteItem) -> OfflineState {
        _ = offlineRevision
        return offline.state(of: item)
    }

    func removeOffline(_ items: [RemoteItem]) {
        do {
            for item in items { try offline.remove(item) }
        } catch { report(error) }
        offlineChanged()
    }

    func refreshQuickAccess() async {
        do { quickAccess = try await client.quickAccess() } catch { note(error) }
    }

    func setQuickAccess(_ value: QuickAccess) { quickAccess = value }

    func isPinned(_ folder: FolderRef) -> Bool { quickAccess?.pinned.contains { $0.folder == folder } ?? false }

    func togglePin(_ folder: FolderRef) async {
        do {
            quickAccess = isPinned(folder) ? try await client.unpin(folder) : try await client.pin(folder)
        } catch { report(error) }
    }

    func opened(_ item: RemoteItem) {
        Task { if let updated = try? await client.noteOpened(item) { quickAccess = updated } }
    }

    // MARK: Lifecycle

    private func watchNetwork() {
        monitor.pathUpdateHandler = { [weak self] path in
            let online = path.status == .satisfied, expensive = path.isExpensive
            Task { @MainActor in
                guard let self else { return }
                let returned = online && !self.isOnline
                let costChanged = expensive != self.isExpensive
                self.isOnline = online
                self.isExpensive = expensive
                if returned { self.connectionReturned() } else if costChanged { self.uploads.connectionChanged() }
            }
        }
        monitor.start(queue: DispatchQueue(label: "velocity.network"))
    }

    private func connectionReturned() {
        Task {
            await refreshAccount()
            uploads.connectionChanged()
            downloads.connectionReturned()
        }
    }

    func didBecomeActive() {
        Task {
            await uploads.enterForeground()
            await refreshAccount()
            operations.refreshSoon()
        }
    }

    func didEnterBackground() async { await uploads.enterBackground() }

    func finishBackgroundEvents(for identifier: String, completion: @escaping () -> Void) {
        switch identifier {
        case UploadManager.sessionIdentifier: uploads.finishBackgroundEvents(completion)
        case DownloadManager.sessionIdentifier: downloads.finishBackgroundEvents(completion)
        default: completion()
        }
    }
}
