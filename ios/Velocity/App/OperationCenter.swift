import SwiftUI
import VelocityKit

/// Work the server does on its own disk: copies, moves, archives, deletions. It carries on there
/// whether or not the app is open.
@MainActor @Observable
final class OperationCenter {
    private(set) var recent: [ServerOperation] = []
    private(set) var error: Error?
    private(set) var hasLoaded = false
    /// Requests that failed, kept so they can be tried again.
    private(set) var failed: [Failed] = []

    struct Failed: Identifiable {
        let id = UUID()
        let title: String
        let message: String
        let request: OperationRequest
    }

    @ObservationIgnored weak var workspace: Workspace?
    @ObservationIgnored private var refresh: Task<Void, Never>?
    @ObservationIgnored private var finished: Set<String> = []

    // Uploads from this phone show as transfers instead.
    var active: [ServerOperation] { recent.filter { !$0.status.isFinal && $0.type != .upload } }
    var past: [ServerOperation] { recent.filter { $0.status.isFinal } }

    /// Runs one to the end and refreshes the folders it touched. False when it didn't succeed.
    @discardableResult
    func run(_ request: OperationRequest, title: String, success: String? = nil, folders: Set<FolderRef>) async -> Bool {
        guard let workspace else { return false }
        do {
            let result = try await workspace.client.run(request) { [weak self] operation in
                Task { @MainActor in self?.update(operation) }
            }
            finished.insert(result.id)
            workspace.changed(folders.union(result.affectedFolders))
            guard result.status == .completed else {
                if result.status == .interrupted { workspace.show("\(title) was interrupted.", .failure) }
                return false
            }
            if let success { workspace.show(success) }
            return true
        } catch {
            // Part of it may have been done before it failed.
            workspace.changed(folders)
            workspace.report(error)
            if !error.isCancellation, error as? VelocityError != .sessionExpired {
                failed.insert(Failed(title: title, message: error.localizedDescription, request: request), at: 0)
            }
            return false
        }
    }

    func retry(_ item: Failed) async {
        failed.removeAll { $0.id == item.id }
        await run(item.request, title: item.title, success: "\(item.title) finished", folders: [])
    }

    func dismiss(_ item: Failed) { failed.removeAll { $0.id == item.id } }

    func cancel(_ operation: ServerOperation) async {
        do {
            try await workspace?.client.cancelOperation(operation.id)
            await load()
        } catch { workspace?.report(error) }
    }

    private func update(_ operation: ServerOperation) {
        if let index = recent.firstIndex(where: { $0.id == operation.id }) { recent[index] = operation } else { recent.insert(operation, at: 0) }
    }

    func load() async {
        guard let workspace else { return }
        do {
            let operations = try await workspace.client.recentOperations(limit: 100)
            let running = Set(recent.filter { !$0.status.isFinal }.map(\.id))
            recent = operations
            error = nil
            hasLoaded = true
            for operation in operations where operation.status.isFinal && running.contains(operation.id) && finished.insert(operation.id).inserted {
                workspace.changed(operation.affectedFolders)
            }
        } catch where !error.isCancellation {
            self.error = error
            workspace.note(error)
        } catch {}
    }

    /// Follows operations while any are running, then stops asking.
    func refreshSoon() {
        refresh?.cancel()
        refresh = Task {
            repeat {
                await load()
                guard !active.isEmpty else { return }
                try? await Task.sleep(for: .seconds(2))
            } while !Task.isCancelled
        }
    }
}
